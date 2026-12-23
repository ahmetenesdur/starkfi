import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { inFlight } from "../../lib/in-flight.js";

/** Requests that put a transaction on the network. They must go through submitOnce(). */
export function isSubmission(method: string): boolean {
	return method.startsWith("starknet_add") || method === "paymaster_executeTransaction";
}

/**
 * Answers that prove nothing was sent. Every other error can come after the transaction
 * went out, so it leaves the outcome open: "internal error", "unknown error", or that the
 * node has this transaction already (59).
 */
const REJECTIONS = new Set([
	// JSON-RPC: the request was not understood.
	...[-32700, -32600, -32601, -32602],
	// Node: execution, nonce, balance, validation, version and fee errors.
	...[41, 52, 53, 54, 55, 56, 57, 58, 60, 61, 62, 64, 65],
	// Paymaster: address, token, signature, amount, class, execution, time bounds, deployment.
	...[150, 151, 153, 154, 155, 156, 157, 158, 159, 160],
]);

const refusalSchema = z.object({
	error: z.object({ code: z.number() }),
	result: z.null().optional(),
});
/** Users look the hash up, and agents put it into a command line. */
const acceptanceSchema = z.object({
	result: z.object({ transaction_hash: z.string().regex(/^0x[0-9a-f]{1,64}$/i) }),
	error: z.null().optional(),
});

const lastCheck = new AsyncLocalStorage<() => void>();

/**
 * Runs a step, and the check at the last moment before the step puts a transaction on the
 * network. If the check throws, nothing is sent. From the preparation to that moment it can
 * take a minute: for prices, the paymaster, a password and a signature.
 */
export function beforeSending<T>(check: () => void, step: () => Promise<T>): Promise<T> {
	const outer = lastCheck.getStore();
	return lastCheck.run(() => {
		outer?.();
		check();
	}, step);
}

/**
 * Sends a submission. When its answer gets lost or says nothing definite, the
 * transaction may still go through, and sending it again could pay twice. So that is
 * reported as TX_PENDING, never as a failure.
 *
 * `validity` says until when the transaction can still happen.
 */
export async function submitOnce(
	send: () => Promise<Response>,
	validity: string
): Promise<Response> {
	lastCheck.getStore()?.();
	inFlight.transaction = "sending";
	try {
		const response = await send();
		const body = await response.text();
		if (!isDefinite(response.status, body)) {
			throw outcomeUnknown(`HTTP ${response.status} without a clear answer`, validity);
		}
		return new Response(body, { status: response.status, headers: response.headers });
	} catch (error) {
		inFlight.transaction = null;
		if (error instanceof StarkfiError || neverSent(error)) throw error;
		throw outcomeUnknown("no complete answer", validity, error);
	}
}

function isDefinite(status: number, body: string): boolean {
	// Too many requests: this one was not looked at, whatever the body says.
	if (status === 429) return true;
	let json: unknown;
	try {
		json = JSON.parse(body);
	} catch {
		// Not from the server itself, but from a gateway in front of it.
		return turnsAway(status);
	}
	const refusal = refusalSchema.safeParse(json).data;
	if (refusal) return REJECTIONS.has(refusal.error.code);
	return acceptanceSchema.safeParse(json).success || turnsAway(status);
}

/** Whether the request got no further. 408 and 499 are timeouts, so it may have. */
const turnsAway = (status: number): boolean =>
	status >= 400 && status < 500 && status !== 408 && status !== 499;

/** The connection was never made, so the server cannot have seen the request. */
const NOT_CONNECTED = [
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
];

/** undici puts the socket error into `cause`, below any errors that wrap it. */
export function neverSent(error: unknown): boolean {
	for (let current = error; current instanceof Error; current = current.cause) {
		if ("code" in current && NOT_CONNECTED.includes(String(current.code))) return true;
		// Happy eyeballs: one error per address of the host.
		if (current instanceof AggregateError) return current.errors.every(neverSent);
	}
	return false;
}

export function outcomeUnknown(reason: string, validity: string, cause?: unknown): StarkfiError {
	return new StarkfiError(
		ErrorCode.TX_PENDING,
		`The transaction was sent, but its outcome is unknown (${reason}). It may still go through ` +
			`${validity}. Check your balances and recent transactions before you send it again.`,
		undefined,
		{ cause }
	);
}
