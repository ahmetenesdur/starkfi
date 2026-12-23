import { Hono, type Context } from "hono";
import { z } from "zod";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { JSONValue } from "hono/utils/types";
import { contractAddress, feltSchema } from "../lib/account.js";
import { config } from "../lib/config.js";
import { log } from "../lib/logger.js";
import { isTimeoutError, withTimeout } from "../lib/timeout.js";
import { authMiddleware, type JwtPayload } from "../middleware/auth.js";
import { createRateLimiter, enforceRateLimit, rateLimit } from "../middleware/rate-limit.js";

type Variables = { jwtPayload: JwtPayload };

/**
 * The only paymaster JSON-RPC methods the CLI sends: it has a transaction built,
 * signs it and then has it executed. Nothing else is forwarded with the
 * operator's API key.
 */
export const ALLOWED_PAYMASTER_METHODS: ReadonlySet<string> = new Set([
	"paymaster_buildTransaction",
	"paymaster_executeTransaction",
]);

/**
 * In-memory, per-instance limits. They bound how much sponsored gas a single
 * account (or a single IP creating many accounts) can burn between restarts.
 */
export const PAYMASTER_LIMITS = {
	requestsPerMinutePerIp: 60,
	requestsPerMinutePerUser: 30,
	sponsoredPerDayPerUser: config.SPONSORED_TRANSACTIONS_PER_DAY,
} as const;

/** An execute call submits the transaction to Starknet, so it gets more time than the others. */
const EXECUTE_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 10_000;

const rpcRequestSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number(), z.null()]).optional(),
	method: z.string(),
	params: z.unknown().optional(),
});

const invokeSchema = z.strictObject({
	user_address: feltSchema,
	// To have a transaction built
	calls: z.unknown().optional(),
	// To have it executed
	typed_data: z.unknown().optional(),
	signature: z.unknown().optional(),
});

const deploymentSchema = z.strictObject({
	address: feltSchema,
	class_hash: feltSchema,
	salt: feltSchema,
	// As many as the constructor of a StarkFi account takes. It also bounds the work of hashing them.
	calldata: z.array(feltSchema).length(3),
	version: z.literal(1),
	// Only Braavos accounts have some. AVNU returns null for the others, and CLI 0.8 sends it back.
	sigdata: z.null().optional(),
});

/**
 * The requests the CLI sends (SNIP-29). AVNU accepts more, at the operator's expense: a tip of any
 * size, privacy pool fees, deployments of any contract. So these are complete, and a field that is
 * missing here is refused, not dropped. What costs the operator nothing is left to AVNU to check.
 */
const paramsSchema = z.strictObject({
	transaction: z.discriminatedUnion(
		"type",
		[
			z.strictObject({ type: z.literal("invoke"), invoke: invokeSchema }),
			z.strictObject({ type: z.literal("deploy"), deployment: deploymentSchema }),
			z.strictObject({
				type: z.literal("deploy_and_invoke"),
				invoke: invokeSchema,
				deployment: deploymentSchema,
			}),
		],
		'must be "invoke", "deploy" or "deploy_and_invoke"'
	),
	parameters: z.strictObject({
		version: z.literal("0x1"),
		fee_mode: z.discriminatedUnion(
			"mode",
			[
				z.strictObject({ mode: z.literal("sponsored") }),
				z.strictObject({ mode: z.literal("default"), gas_token: feltSchema }),
			],
			'must be "sponsored" or "default"'
		),
		time_bounds: z.unknown().optional(),
	}),
});

type Transaction = z.infer<typeof paramsSchema>["transaction"];

/**
 * Whether a transaction only concerns one account: it sends the account's own calls, creates the
 * account, or both. AVNU checks the signature of the calls, but it deploys what a deployment says,
 * whatever address comes with it. Therefore the address is computed here from what is deployed.
 */
function concernsOnly(account: bigint, transaction: Transaction): boolean {
	const addresses: bigint[] = [];
	if (transaction.type !== "deploy") addresses.push(BigInt(transaction.invoke.user_address));
	if (transaction.type !== "invoke") {
		const { deployment } = transaction;
		addresses.push(BigInt(deployment.address), contractAddress(deployment));
	}
	return addresses.every((address) => address === account);
}

function rpcError(
	c: Context,
	status: ContentfulStatusCode,
	id: string | number | null,
	code: number,
	message: string
) {
	return c.json({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

const userRequestLimiter = createRateLimiter({
	maxRequests: PAYMASTER_LIMITS.requestsPerMinutePerUser,
	windowMs: 60_000,
});

const userSponsoringLimiter = createRateLimiter({
	maxRequests: PAYMASTER_LIMITS.sponsoredPerDayPerUser,
	windowMs: 24 * 60 * 60_000,
});

const paymaster = new Hono<{ Variables: Variables }>();

paymaster.use(
	"/*",
	rateLimit({ maxRequests: PAYMASTER_LIMITS.requestsPerMinutePerIp, windowMs: 60_000 })
);
paymaster.use("/*", authMiddleware);

paymaster.post("/", async (c) => {
	const raw: unknown = await c.req.json().catch(() => undefined);
	const parsed = rpcRequestSchema.safeParse(raw);
	if (!parsed.success) {
		return rpcError(
			c,
			400,
			null,
			-32600,
			"Invalid request: expected a single JSON-RPC 2.0 request object"
		);
	}

	const { id = null, method } = parsed.data;

	if (!ALLOWED_PAYMASTER_METHODS.has(method)) {
		log.warn("PAYMASTER_METHOD_REJECTED", { method });
		return rpcError(c, 400, id, -32601, `Method not allowed: ${method}`);
	}

	const { userId, walletAddress } = c.get("jwtPayload");
	enforceRateLimit(c, userRequestLimiter, userId);

	const checked = paramsSchema.safeParse(parsed.data.params);
	if (!checked.success) {
		const reason = checked.error.issues
			.map(({ path, message }) => `${path.join(".") || "params"}: ${message}`)
			.join("; ");
		log.warn("PAYMASTER_PARAMS_REJECTED", { userId, method, reason });
		return rpcError(c, 400, id, -32602, `Invalid params: ${reason}`);
	}

	const params = checked.data;
	if (!concernsOnly(BigInt(walletAddress), params.transaction)) {
		log.warn("PAYMASTER_ACCOUNT_REJECTED", { userId, method, walletAddress });
		return rpcError(
			c,
			403,
			id,
			-32602,
			`This session can only send transactions of its own account, ${walletAddress}. ` +
				"If your account has another address, log in again."
		);
	}

	const isExecution = method === "paymaster_executeTransaction";
	if (isExecution && params.parameters.fee_mode.mode === "sponsored") {
		enforceRateLimit(c, userSponsoringLimiter, userId);
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};

	if (config.AVNU_API_KEY) {
		headers["x-paymaster-api-key"] = config.AVNU_API_KEY;
	}

	const timeoutMs = isExecution ? EXECUTE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;

	try {
		const { status, data } = await withTimeout(timeoutMs, async (signal) => {
			const response = await fetch(config.AVNU_PAYMASTER_URL, {
				method: "POST",
				headers,
				// Re-serialize only the validated fields; nothing else from the client is forwarded.
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
				signal,
			});
			return {
				status: response.status as ContentfulStatusCode,
				data: (await response.json()) as JSONValue,
			};
		});

		if (status >= 400) log.warn("PAYMASTER_ERROR_RESPONSE", { method, status, response: data });

		return c.json(data, status);
	} catch (error) {
		log.error("PAYMASTER_REQUEST_FAILED", { method, error });
		if (!isTimeoutError(error)) {
			return rpcError(c, 502, id, -32603, "Paymaster upstream request failed");
		}
		const next = isExecution
			? "The transaction may still go through, so check your account before you retry."
			: "Please try again.";
		return rpcError(
			c,
			504,
			id,
			-32603,
			`The paymaster did not respond within ${timeoutMs / 1000} seconds. ${next}`
		);
	}
});

export default paymaster;
