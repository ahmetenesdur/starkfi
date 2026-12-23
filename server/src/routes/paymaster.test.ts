import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PrivyNode from "@privy-io/node";
import app from "../index.js";
import { generateToken } from "../middleware/auth.js";
import { silentUpstream, stalledUpstream } from "../testing/upstreams.js";
import { PAYMASTER_LIMITS } from "./paymaster.js";

// The configuration is read when the app is imported.
vi.hoisted(() => {
	process.env.SPONSORED_TRANSACTIONS_PER_DAY = "3";
});

// authMiddleware reads the user's session epoch from Privy.
vi.mock("@privy-io/node", async (importOriginal) => ({
	...(await importOriginal<typeof PrivyNode>()),
	PrivyClient: class {
		users = () => ({ _get: async (id: string) => ({ id, custom_metadata: {} }) });
	},
}));

const upstream = vi.fn<typeof fetch>();
let peer = 0;

beforeEach(() => {
	upstream.mockReset();
	upstream.mockImplementation(
		async () =>
			new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})
	);
	vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

/** The account of the key 0x456 and the deployment that creates it, as starknet.js has them. */
const ACCOUNT = "0x04dc8720c13adc9290b717131b979394c0fde834ff8d809ac5f724929c6685ee";
const OTHER_ACCOUNT = "0x032f6065a7c03693c151016def89ab811dda99b280414f833643fd80907500a4";
const deployment = {
	address: ACCOUNT,
	class_hash: "0x073414441639dcd11d1846f287650a00c60c416b9d3ba45d31c651672125b2c2",
	salt: "0x456",
	calldata: ["0x0", "0x456", "0x1"],
	version: 1,
};

const sponsored = { mode: "sponsored" };
const paidByUser = { mode: "default", gas_token: "0x4718" };
const calls = [{ to: "0x4718", selector: "0x83af", calldata: ["0x1", "0x2", "0x0"] }];
const toBuild = { user_address: ACCOUNT, calls };
const toExecute = {
	user_address: ACCOUNT,
	typed_data: { types: { Call: [] }, primaryType: "OutsideExecution", domain: {}, message: {} },
	signature: ["0x1", "0x2"],
};

const BUILD = "paymaster_buildTransaction";
const EXECUTE = "paymaster_executeTransaction";

const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, params });

/** A request as the CLI sends it, with an expiry it chose itself. */
function request(method: string, transaction: object, fee_mode: object = sponsored) {
	const time_bounds = { execute_after: 1, execute_before: 1_800_000_000 };
	return rpc(method, { transaction, parameters: { version: "0x1", fee_mode, time_bounds } });
}

const build = (fee_mode?: object) => request(BUILD, { type: "invoke", invoke: toBuild }, fee_mode);
const execute = (fee_mode?: object) =>
	request(EXECUTE, { type: "invoke", invoke: toExecute }, fee_mode);

/** Each test gets its own user and source IP so module-level limiters don't bleed. */
async function client(walletAddress = ACCOUNT) {
	peer++;
	const token = await generateToken({
		userId: `did:privy:user-${peer}`,
		walletId: `wallet-${peer}`,
		walletAddress,
		sessionEpoch: 0,
	});
	const env = { incoming: { socket: { remoteAddress: `198.51.100.${peer}` } } };
	return (body: unknown, auth = `Bearer ${token}`) =>
		app.request(
			"/paymaster",
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: auth },
				body: JSON.stringify(body),
			},
			env
		);
}

describe("POST /paymaster", () => {
	it("forwards an allowed call to AVNU with the operator key and only validated fields", async () => {
		const send = await client();

		const res = await send({ ...build(), extra: "dropped" });

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
		expect(upstream).toHaveBeenCalledOnce();
		const [url, init] = upstream.mock.calls[0]!;
		expect(url).toBe("https://paymaster.invalid/v1");
		expect((init?.headers as Record<string, string>)["x-paymaster-api-key"]).toBe(
			"test-avnu-key"
		);
		expect(JSON.parse(init?.body as string)).toEqual(build());
	});

	it.each([
		[BUILD, { type: "invoke", invoke: toBuild }],
		[BUILD, { type: "deploy_and_invoke", invoke: toBuild, deployment }],
		[BUILD, { type: "deploy", deployment }],
		[EXECUTE, { type: "invoke", invoke: toExecute }],
		[EXECUTE, { type: "deploy_and_invoke", invoke: toExecute, deployment }],
		[EXECUTE, { type: "deploy", deployment }],
	])("forwards %s of a transaction like %j unchanged", async (method, transaction) => {
		const send = await client();

		for (const feeMode of [sponsored, paidByUser]) {
			const body = request(method, transaction, feeMode);
			expect((await send(body)).status).toBe(200);
			expect(JSON.parse(upstream.mock.lastCall?.[1]?.body as string)).toEqual(body);
		}
	});

	it("accepts what version 0.8 of the CLI sends: no time bounds, and AVNU's own deployment", async () => {
		const send = await client();
		const transaction = {
			type: "deploy_and_invoke",
			invoke: toExecute,
			deployment: { ...deployment, sigdata: null },
		};
		const parameters = { version: "0x1", fee_mode: sponsored };

		const res = await send(rpc(EXECUTE, { transaction, parameters }));

		expect(res.status).toBe(200);
	});

	it.each([
		"paymaster_getSupportedTokens",
		"paymaster_isAvailable",
		"starknet_addInvokeTransaction",
		"__proto__",
	])("rejects %s without contacting AVNU", async (method) => {
		const send = await client();

		const res = await send(rpc(method));

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ id: 1, error: { code: -32601 } });
		expect(upstream).not.toHaveBeenCalled();
	});

	it("rejects JSON-RPC batches, which could smuggle disallowed methods", async () => {
		const send = await client();

		const res = await send([build(), rpc("starknet_call")]);

		expect(res.status).toBe(400);
		expect(upstream).not.toHaveBeenCalled();
	});

	it("requires a valid token", async () => {
		const send = await client();

		const res = await send(build(), "Bearer not-a-jwt");

		expect(res.status).toBe(401);
		expect(upstream).not.toHaveBeenCalled();
	});

	describe("what the operator pays for", () => {
		const privateTransaction = { type: "apply_action", apply_action: { pool_address: "0x1" } };

		it.each([
			["a tip of the user's choice", execute({ mode: "sponsored", tip: { custom: 1e12 } })],
			[
				"a privacy pool fee",
				execute({ mode: "sponsored", pool_fee: { paid_by: "sponsor" } }),
			],
			["another fee mode", execute({ mode: "sponsored_private", pool_fee_token: "0x1" })],
			["no fee mode", execute({})],
			["a private transaction", request(EXECUTE, privateTransaction)],
			[
				"extra deployment data",
				request(EXECUTE, {
					type: "deploy",
					deployment: { ...deployment, sigdata: ["0x1"] },
				}),
			],
			[
				"a number outside of the field",
				request(EXECUTE, {
					type: "deploy",
					deployment: { ...deployment, salt: `0x${"f".repeat(64)}` },
				}),
			],
			["no parameters", rpc(EXECUTE)],
		])("does not include %s", async (_label, body) => {
			const send = await client();

			const res = await send(body);

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ id: 1, error: { code: -32602 } });
			expect(upstream).not.toHaveBeenCalled();
		});

		const stranger = { ...toExecute, user_address: OTHER_ACCOUNT };
		const otherKey = { ...deployment, salt: "0x789", calldata: ["0x0", "0x789", "0x1"] };

		it.each([
			["a transaction of another account", { type: "invoke", invoke: stranger }],
			[
				"a transaction of another account next to the own deployment",
				{ type: "deploy_and_invoke", invoke: stranger, deployment },
			],
			["the deployment of another key's account", { type: "deploy", deployment: otherKey }],
			[
				"the deployment of another contract under the own address",
				{ type: "deploy", deployment: { ...deployment, class_hash: "0xbad" } },
			],
			[
				"a deployment that names another address",
				{ type: "deploy", deployment: { ...deployment, address: OTHER_ACCOUNT } },
			],
			[
				"a foreign deployment next to an own transaction",
				{ type: "deploy_and_invoke", invoke: toExecute, deployment: otherKey },
			],
		])("does not include %s", async (_label, transaction) => {
			const send = await client();

			for (const feeMode of [sponsored, paidByUser]) {
				const res = await send(request(EXECUTE, transaction, feeMode));
				expect(res.status).toBe(403);
				expect(await res.json()).toMatchObject({
					id: 1,
					error: { code: -32602, message: expect.stringContaining(ACCOUNT) },
				});
			}
			expect(upstream).not.toHaveBeenCalled();
		});

		it("does include the own account, however its address is written", async () => {
			const send = await client(`0x${ACCOUNT.slice(3).toUpperCase()}`);

			expect((await send(build())).status).toBe(200);
		});

		it("ends at SPONSORED_TRANSACTIONS_PER_DAY transactions per user", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const send = await client();
			// Refused and self-paid transactions cost the operator nothing.
			await send(execute({ mode: "sponsored", tip: "fast" }));
			await send(execute(paidByUser));

			const statuses: number[] = [];
			for (let i = 0; i < 4; i++) statuses.push((await send(execute())).status);

			expect(statuses).toEqual([200, 200, 200, 429]);
			expect((await send(execute(paidByUser))).status).toBe(200);
			expect((await (await client())(execute())).status).toBe(200);
			vi.setSystemTime(Date.now() + 24 * 60 * 60_000 + 1);
			expect((await send(execute())).status).toBe(200);
		});
	});

	describe("when AVNU does not answer", () => {
		it.each([
			["paymaster_buildTransaction", "no response", build(), silentUpstream, 10_000],
			["paymaster_buildTransaction", "half a response", build(), stalledUpstream, 10_000],
			["paymaster_executeTransaction", "no response", execute(), silentUpstream, 30_000],
		])("%s with %s ends in a 504", async (_method, _label, body, behavior, limitMs) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			upstream.mockImplementation(behavior);
			const send = await client();
			const onReply = vi.fn((res: Response) => res);
			const reply = Promise.resolve(send(body)).then(onReply);
			await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce(), { interval: 1 });

			await vi.advanceTimersByTimeAsync(limitMs - 1_000);
			expect(onReply).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1_000);

			const res = await reply;
			expect(res.status).toBe(504);
			expect(await res.json()).toEqual({
				jsonrpc: "2.0",
				id: 1,
				error: {
					code: -32603,
					message: expect.stringContaining(
						`did not respond within ${limitMs / 1000} seconds`
					),
				},
			});
		});

		it("answers 502 when AVNU cannot be reached", async () => {
			upstream.mockRejectedValue(new TypeError("fetch failed"));
			const send = await client();

			const res = await send(build());

			expect(res.status).toBe(502);
			expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32603 } });
		});
	});

	it("rate limits each user per minute", async () => {
		const send = await client();
		const statuses: number[] = [];
		for (let i = 0; i <= PAYMASTER_LIMITS.requestsPerMinutePerUser; i++) {
			statuses.push((await send(build())).status);
		}

		expect(statuses.slice(0, -1).every((s) => s === 200)).toBe(true);
		expect(statuses.at(-1)).toBe(429);
		expect(upstream).toHaveBeenCalledTimes(PAYMASTER_LIMITS.requestsPerMinutePerUser);
	});
});
