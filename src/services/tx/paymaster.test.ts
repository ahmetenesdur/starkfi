import { beforeEach, describe, expect, it, vi } from "vitest";
import { outsideExecution, typedData, type Call, type PreparedTransaction } from "starknet";
import { ChainId, mainnetTokens } from "starkzap";
import { ErrorCode } from "../../lib/errors.js";
import type { FeeSetting } from "../config/settings.js";
import type { WalletContext } from "../wallet/context.js";
import { accountDeployment } from "../wallet/local.js";
import { executeWithPaymaster, maxPaymasterFee } from "./paymaster.js";

const { STRK, USDC } = mainnetTokens;
const ME = "0x0123";
const FORWARDER = "0x127021a1b5a52d3174c2ab077c2b043c80369250d29428cee956d76ee51584f";
const ONE_STRK = 10n ** 18n;
/** The network's estimate; the paymaster may take ten times as much. */
const ESTIMATE = ONE_STRK / 10n;

const send: Call = {
	contractAddress: USDC.address,
	entrypoint: "transfer",
	calldata: ["0x456", "0x5f5e100", "0x0"],
};
const steal: Call = {
	contractAddress: USDC.address,
	entrypoint: "transfer",
	calldata: ["0xbad", "0xffffffffffff", "0x0"],
};

vi.stubGlobal("fetch", () =>
	Promise.resolve(
		Response.json([
			{ address: STRK.address, starknetMarket: { usd: 0.05 }, globalMarket: null },
			{ address: USDC.address, starknetMarket: { usd: 1 }, globalMarket: null },
		])
	)
);

interface Message {
	domain: Record<string, unknown>;
	message: Record<string, unknown> & { Calls: Record<string, unknown>[] };
	types: Record<string, unknown>;
}

const signMessage = vi.fn((_message: unknown) => Promise.resolve(["0x1", "0x2"]));
const executeTransaction = vi.fn((_transaction: { type: string }, _parameters: unknown) =>
	Promise.resolve({ transaction_hash: "0xabc", tracking_id: "0x0" })
);
/** What the paymaster changes in an honest answer. */
let tamper: (answer: { type: string; typed_data: Message }) => void;
let feeAmount: bigint;
/** What the account says about the nonce of a message. */
let nonceIsUnused: string;
let requested: { timeBounds?: { executeBefore: number }; deploymentData?: unknown };

function context(fees: FeeSetting = { mode: "gasless", token: "STRK" }, version: "1" | "2" = "2") {
	const buildPaymasterTransaction = (calls: Call[], details: typeof requested) => {
		requested = details;
		const paid = {
			contractAddress: STRK.address,
			entrypoint: "transfer",
			calldata: [FORWARDER, feeAmount.toString(), "0"],
		};
		const typed_data = structuredClone(
			outsideExecution.getTypedData(
				"SN_MAIN",
				{
					caller: FORWARDER,
					execute_after: "1",
					execute_before: String(details.timeBounds?.executeBefore),
				},
				"0x5a17",
				fees.mode === "gasless" ? [...calls, paid] : calls,
				version
			)
		) as unknown as Message;
		const type = !details.deploymentData
			? "invoke"
			: calls.length > 0
				? "deploy_and_invoke"
				: "deploy";
		const answer = { type, typed_data, parameters: { version: "0x1" }, fee: {} };
		tamper(answer);
		return Promise.resolve(answer as unknown as PreparedTransaction);
	};
	return {
		chainId: ChainId.MAINNET,
		fees,
		wallet: {
			address: ME,
			getProvider: () => ({ callContract: () => Promise.resolve([nonceIsUnused]) }),
			getAccount: () => ({
				address: ME,
				buildPaymasterTransaction,
				signMessage,
				paymaster: { executeTransaction },
			}),
		},
	} as unknown as WalletContext;
}

/** The calls of the message that was signed. */
function signedCalls(): unknown[] {
	const [signed] = signMessage.mock.calls[0] as [{ message: Record<string, unknown[]> }];
	return signed.message.Calls ?? signed.message.calls ?? [];
}

const execute = (ctx = context()) =>
	executeWithPaymaster(ctx, { calls: [send], estimate: ESTIMATE });

beforeEach(() => {
	signMessage.mockClear();
	executeTransaction.mockClear();
	tamper = () => undefined;
	feeAmount = ONE_STRK / 5n;
	nonceIsUnused = "0x1";
});

describe("executeWithPaymaster", () => {
	it.each(["1", "2"] as const)(
		"signs exactly its own calls and the fee (SNIP-9 version %s)",
		async (version) => {
			await expect(execute(context(undefined, version))).resolves.toEqual({
				hash: "0xabc",
				signed: {
					nonce: "0x5a17",
					fee: { token: STRK.address, payee: FORWARDER, max: feeAmount },
				},
			});
			expect(signedCalls()).toHaveLength(2);
			expect(executeTransaction.mock.calls[0]?.[0]).toMatchObject({
				type: "invoke",
				invoke: { userAddress: ME, signature: ["0x1", "0x2"] },
			});
			// Nobody can use the signature for longer than ten minutes.
			const validFor = requested.timeBounds!.executeBefore - Date.now() / 1000;
			expect(validFor).toBeGreaterThan(590);
			expect(validFor).toBeLessThanOrEqual(600);
		}
	);

	it("signs nothing with a nonce that the account has used, which would look done", async () => {
		nonceIsUnused = "0x0";
		await expect(execute()).rejects.toMatchObject({ code: ErrorCode.UNSAFE_TRANSACTION });
		expect(signMessage).not.toHaveBeenCalled();
	});

	it("adds no payment when someone else pays", async () => {
		await execute(context({ mode: "gasfree" }));
		expect(signedCalls()).toHaveLength(1);
	});

	const { To, Selector, Calldata } = (
		outsideExecution.getTypedData("SN_MAIN", {} as never, "0x0", [steal], "2") as never as {
			message: { Calls: [Record<string, unknown>] };
		}
	).message.Calls[0];

	it.each<[string, typeof tamper]>([
		[
			"shows the expected calls beside those to be signed",
			({ typed_data }) => {
				for (const call of typed_data.message.Calls.slice(0, 1)) {
					Object.assign(call, {
						to: call.To,
						selector: call.Selector,
						calldata: call.Calldata,
						calldata_len: ["0x3"],
						...{ To, Selector, Calldata },
					});
				}
			},
		],
		[
			"replaces a call",
			({ typed_data }) => {
				typed_data.message.Calls[0] = { To, Selector, Calldata };
			},
		],
		[
			"adds a call before the fee",
			({ typed_data }) => {
				typed_data.message.Calls.splice(1, 0, { To, Selector, Calldata });
			},
		],
		[
			"takes the fee in another token",
			({ typed_data }) => {
				typed_data.message.Calls.at(-1)!.To = USDC.address;
			},
		],
		[
			"lets the account approve instead of pay",
			({ typed_data }) => {
				typed_data.message.Calls.at(-1)!.Selector = "0x1234";
			},
		],
		[
			"changes what the fields of the message mean",
			({ typed_data }) => {
				typed_data.types.Call = [
					{ name: "To", type: "ContractAddress" },
					{ name: "Selector", type: "selector" },
				];
			},
		],
		[
			"asks for another network",
			({ typed_data }) => {
				typed_data.domain.chainId = "SN_SEPOLIA";
			},
		],
		[
			"wants the signature to stay valid",
			({ typed_data }) => {
				typed_data.message["Execute Before"] = "99999999999";
			},
		],
		[
			"takes many times the estimated fee",
			({ typed_data }) => {
				typed_data.message.Calls.at(-1)!.Calldata = [
					FORWARDER,
					(ONE_STRK + 1n).toString(),
					"0",
				];
			},
		],
		[
			"takes a fee beyond 128 bits",
			({ typed_data }) => {
				typed_data.message.Calls.at(-1)!.Calldata = [FORWARDER, "1", "1"];
			},
		],
		[
			"names a caller beyond Starknet's numbers",
			({ typed_data }) => {
				typed_data.message.Caller = `0x${"f".repeat(64)}`;
			},
		],
		[
			"writes numbers that are none",
			({ typed_data }) => {
				typed_data.message["Execute Before"] = "soon";
			},
		],
		[
			"has no fee at the end",
			({ typed_data }) => {
				typed_data.message.Calls.pop();
			},
		],
		["answers with another kind of transaction", (answer) => (answer.type = "deploy")],
		[
			"sends something else entirely",
			(answer) => (answer.typed_data = { message: { Calls: [] } } as never),
		],
	])("signs nothing when the paymaster %s", async (_name, change) => {
		tamper = change;
		await expect(execute()).rejects.toMatchObject({ code: ErrorCode.UNSAFE_TRANSACTION });
		expect(signMessage).not.toHaveBeenCalled();
		expect(executeTransaction).not.toHaveBeenCalled();
	});

	it("refuses every fee when the network reported none", async () => {
		await expect(
			executeWithPaymaster(context(), { calls: [send], estimate: 0n })
		).rejects.toThrow(/many times the fee/);
	});

	it("deploys the account in the same transaction", async () => {
		const deployment = accountDeployment("0x1234", "argentXV050");
		await executeWithPaymaster(context(), { calls: [send], estimate: ESTIMATE, deployment });
		expect(requested.deploymentData).toMatchObject({
			address: deployment.contractAddress,
			class_hash: deployment.classHash,
			version: 1,
		});
		expect(executeTransaction.mock.calls[0]?.[0]).toMatchObject({
			type: "deploy_and_invoke",
			deployment: requested.deploymentData as object,
		});
	});

	it("signs nothing for a deployment alone, or only the payment of its fee", async () => {
		const deployment = accountDeployment("0x1234", "argentXV050");
		const deploy = () =>
			executeWithPaymaster(context(), { calls: [], estimate: ESTIMATE, deployment });
		await deploy();
		expect(signMessage).not.toHaveBeenCalled();

		tamper = (answer) => (answer.type = "deploy_and_invoke");
		await deploy();
		expect(executeTransaction.mock.calls[1]?.[0]).toMatchObject({ type: "deploy_and_invoke" });

		tamper = (answer) => {
			answer.type = "invoke";
			answer.typed_data.message.Calls.unshift({ To, Selector, Calldata });
		};
		signMessage.mockClear();
		await expect(deploy()).rejects.toMatchObject({ code: ErrorCode.UNSAFE_TRANSACTION });
		expect(signMessage).not.toHaveBeenCalled();
	});

	it("rebuilds the message of AVNU's paymaster (answer of 2026-12)", () => {
		const own = outsideExecution.getTypedData(
			"SN_MAIN",
			{ caller: FORWARDER, execute_after: "0x1", execute_before: "0x6b2b5996" },
			"0x5a17",
			[send],
			"2"
		);
		// The API writes numbers in hex and pads addresses its own way; the hash is the same.
		const sent = structuredClone(own) as unknown as Message;
		sent.message.Calls[0]!.To = `0x${BigInt(USDC.address).toString(16)}`;
		sent.message.Calls[0]!.Calldata = ["1110", "100000000", "0"];
		expect(typedData.getMessageHash(sent as never, ME)).toBe(typedData.getMessageHash(own, ME));
	});
});

describe("maxPaymasterFee", () => {
	it("allows ten times the network's estimate, converted to the gas token", async () => {
		expect(await maxPaymasterFee("STRK", ONE_STRK)).toBe(10n * ONE_STRK);
		// 10 STRK at $0.05 are 0.5 USDC.
		expect(await maxPaymasterFee("USDC", ONE_STRK)).toBe(500_000n);
	});

	it("never allows more than a fixed amount, whatever the estimate and the prices say", async () => {
		expect(await maxPaymasterFee("STRK", 10n ** 24n)).toBe(400n * ONE_STRK);
		expect(await maxPaymasterFee("USDC", 10n ** 24n)).toBe(20_000_000n);
	});
});
