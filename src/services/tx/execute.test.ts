import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash, stark, type Invocations } from "starknet";
import { Amount, ChainId, mainnetTokens, type Call } from "starkzap";
import { CONFIG_DIR, DATA_DIR } from "../../lib/config.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { AccountClass } from "../../lib/types.js";
import type { FeeSetting } from "../config/settings.js";
import { submitOnce } from "../rpc/submission.js";
import type { WalletContext } from "../wallet/context.js";
import { deployAccount } from "../wallet/deploy.js";
import { accountAddress } from "../wallet/local.js";
import { runOperation } from "./execute.js";
import type { Operation } from "./operation.js";
import type * as Paymaster from "./paymaster.js";
import type { executeWithPaymaster } from "./paymaster.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const directory = () => mkdtempSync(path.join(tmpdir(), "starkfi-execute-"));
	return { DATA_DIR: directory(), CONFIG_DIR: directory() };
});

const { USDC, STRK } = mainnetTokens;
const PAYMASTER = "0x0fee";
const PUBLIC_KEY = "0x1234";
const ME = accountAddress(PUBLIC_KEY, "argentXV050");
const TRANSFER = hash.getSelectorFromName("Transfer");
const call: Call = {
	contractAddress: USDC.address,
	entrypoint: "transfer",
	calldata: ["0x456", "0x1", "0x0"],
};

/** Stands for the paymaster, which has tests of its own. */
const submit = vi.fn<typeof executeWithPaymaster>();
/** What every way of sending ends with. */
const network = () =>
	submitOnce(() => Promise.resolve(Response.json({ result: { transaction_hash: "0xabc" } })), "");

/** The node's estimate for a transaction, and what starknet.js makes of it. */
const FEE = 10n ** 17n;
const overall_fee = stark.toOverheadOverallFee({
	l1_gas_consumed: "0x0",
	l1_gas_price: "0x1",
	l1_data_gas_consumed: "0x0",
	l1_data_gas_price: "0x1",
	l2_gas_consumed: "1000000",
	l2_gas_price: "100000000000",
	overall_fee: "0x0",
	unit: "FRI",
});
vi.mock("./paymaster.js", async (original) => ({
	...(await original<typeof Paymaster>()),
	executeWithPaymaster: (...args: Parameters<typeof executeWithPaymaster>) => submit(...args),
}));

/** A wallet whose node simulates the given transfer of USDC out of the account. */
function fakeContext({
	leaves = "100",
	revert,
	deployed = true,
	accountClass = "argentXV050",
	outcome = "SUCCEEDED",
	receipt = "readable",
	isExecuted = true,
	fees = { mode: "gasless", token: "STRK" },
}: {
	leaves?: string;
	revert?: string;
	deployed?: boolean;
	accountClass?: AccountClass;
	outcome?: "SUCCEEDED" | "REVERTED" | "PENDING";
	receipt?: "readable" | "missing";
	/** Whether the account has executed the message that was signed for the paymaster. */
	isExecuted?: boolean;
	fees?: FeeSetting;
} = {}) {
	const events = [
		{
			keys: [TRANSFER, ME, "0x456"],
			data: [`0x${Amount.parse(leaves, USDC).toBase().toString(16)}`, "0x0"],
		},
	];
	const sentTokens = events.map((event) => ({ ...event, from_address: USDC.address }));
	/** The paymaster takes 1 STRK and refunds 0.75. */
	const feePayment = [
		[ME, PAYMASTER, 10n ** 18n] as const,
		[PAYMASTER, ME, (3n * 10n ** 18n) / 4n] as const,
	].map(([from, to, amount]) => ({
		from_address: STRK.address,
		keys: [TRANSFER, from, to],
		data: [`0x${amount.toString(16)}`, "0x0"],
	}));
	const account = {
		simulateTransaction: vi.fn((transactions: Invocations) =>
			Promise.resolve({
				simulated_transactions: transactions.map(({ type }) => ({
					transaction_trace:
						type === "DEPLOY_ACCOUNT"
							? { constructor_invocation: {} }
							: {
									execute_invocation: revert
										? { revert_reason: revert }
										: {
												contract_address: ME,
												calls: [{ contract_address: USDC.address, events }],
											},
								},
					overall_fee,
				})),
			})
		),
	};
	/** An honest paymaster deploys a new account with its first transaction. */
	const isOnChain = () => deployed || (isExecuted && submit.mock.calls.length > 0);
	const wallet = {
		address: ME,
		isDeployed: () => Promise.resolve(deployed),
		deploy: vi.fn(async () => {
			await network();
			deployed = true;
			return { hash: "0xdeb107", explorerUrl: "" };
		}),
		execute: vi.fn(async (_calls: Call[]) => {
			await network();
			return { hash: "0xabc", explorerUrl: "" };
		}),
		getAccount: () => account,
		getProvider: () => ({
			getTransactionStatus: () =>
				Promise.resolve(
					outcome === "PENDING"
						? { finality_status: "RECEIVED" }
						: { finality_status: "ACCEPTED_ON_L2", execution_status: outcome }
				),
			callContract: () =>
				isOnChain()
					? Promise.resolve([isExecuted ? "0x0" : "0x1"])
					: Promise.reject(new Error("Contract not found")),
			getClassHashAt: () =>
				isOnChain()
					? Promise.resolve("0x1")
					: Promise.reject(new Error("Contract not found")),
			getTransactionReceipt: () =>
				receipt === "missing"
					? Promise.reject(new Error("not found"))
					: Promise.resolve({
							events: [...sentTokens, ...feePayment],
							actual_fee: { amount: "0x16345785d8a0000", unit: "FRI" },
						}),
		}),
	};
	const ctx = {
		wallet,
		chainId: ChainId.MAINNET,
		network: "mainnet",
		fees,
		session: { type: "local", publicKey: PUBLIC_KEY, accountClass },
	} as unknown as WalletContext;
	return { ctx, wallet };
}

const operation = (amount = "100"): Operation => ({
	action: "send",
	builder: { calls: () => Promise.resolve([call]) } as unknown as Operation["builder"],
	spends: [{ token: USDC, amount: Amount.parse(amount, USDC) }],
	recipients: ["0x456"],
	details: { amount: `${amount} USDC` },
	done: "Transfer confirmed",
});

const failure = (promise: Promise<unknown>): Promise<StarkfiError> =>
	promise.then(
		() => expect.unreachable("expected an error"),
		(error: unknown) => {
			expect(error).toBeInstanceOf(StarkfiError);
			return error as StarkfiError;
		}
	);

const forgetSpending = () => {
	for (const file of readdirSync(DATA_DIR)) rmSync(join(DATA_DIR, file));
};

beforeEach(() => {
	submit.mockReset().mockImplementation(async ({ fees }) => {
		await network();
		const fee = { token: STRK.address, payee: PAYMASTER, max: 10n ** 18n };
		return {
			hash: "0xabc",
			signed: { nonce: "0x5a17", fee: fees.mode === "gasless" ? fee : null },
		};
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(() =>
			Promise.resolve(
				Response.json([
					{ address: USDC.address, starknetMarket: { usd: 1 }, globalMarket: null },
				])
			)
		)
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

afterAll(() => {
	for (const directory of [DATA_DIR, CONFIG_DIR])
		rmSync(directory, { recursive: true, force: true });
});

describe("runOperation", () => {
	it("sends the simulated calls and returns what the receipt shows", async () => {
		const { ctx } = fakeContext();
		const result = await runOperation(ctx, operation());

		expect(submit).toHaveBeenCalledExactlyOnceWith(ctx, {
			calls: [call],
			estimate: FEE,
		});
		expect(result).toMatchObject({
			status: "confirmed",
			success: true,
			txHash: "0xabc",
			balanceChanges: [
				{ amount: "-100", token: "USDC" },
				{ amount: "-0.25", token: "STRK" },
			],
		});
	});

	it.each<[string, FeeSetting, string]>([
		["the paymaster kept", { mode: "gasless", token: "STRK" }, "0.25 STRK"],
		["the network charged", { mode: "direct" }, "0.1 STRK"],
		["is left when a sponsor pays", { mode: "gasfree" }, "0 STRK"],
	])("reports as fee what %s", async (_name, fees, fee) => {
		const { ctx } = fakeContext({ fees });
		expect(await runOperation(ctx, operation())).toMatchObject({ fee });
	});

	it("never sends or deploys in a simulation", async () => {
		const { ctx } = fakeContext();
		const result = await runOperation(ctx, operation(), { simulate: true });
		expect(result).toMatchObject({
			status: "simulated",
			success: true,
			estimatedFee: "0.1 STRK",
		});

		const undeployed = fakeContext({ deployed: false });
		expect(await runOperation(undeployed.ctx, operation(), { simulate: true })).toMatchObject({
			success: true,
			deploysAccount: true,
			estimatedFee: "0.2 STRK",
		});

		expect(submit).not.toHaveBeenCalled();
	});

	it("does not deploy an account for a transaction that would fail", async () => {
		const { ctx } = fakeContext({ deployed: false, revert: "0x1 ('paused')" });
		expect((await failure(runOperation(ctx, operation()))).code).toBe(
			ErrorCode.SIMULATION_FAILED
		);
		expect(submit).not.toHaveBeenCalled();
	});

	it("refuses to deploy an account that a paymaster cannot, or that is another key's", async () => {
		const braavos = fakeContext({ deployed: false, accountClass: "braavos" });
		const foreign = fakeContext({ deployed: false, accountClass: "openzeppelin" });
		for (const { ctx, wallet } of [braavos, foreign]) {
			for (const run of [
				() => runOperation(ctx, operation(), { simulate: true }),
				() => runOperation(ctx, operation()),
				() => deployAccount(ctx),
			]) {
				expect((await failure(run())).code).toBe(ErrorCode.WALLET_NOT_DEPLOYED);
			}
			expect(wallet.deploy).not.toHaveBeenCalled();
		}
		expect(submit).not.toHaveBeenCalled();
	});

	it("refuses calls to the account itself, which could replace its owner", async () => {
		const { ctx } = fakeContext();
		const takeover = { contractAddress: ME, entrypoint: "change_owner", calldata: ["0xbad"] };
		const builder = { calls: () => Promise.resolve([call, takeover]) } as never;
		for (const simulate of [true, false]) {
			const error = await failure(
				runOperation(ctx, { ...operation(), builder }, { simulate })
			);
			expect(error.code).toBe(ErrorCode.UNSAFE_TRANSACTION);
		}
		expect(submit).not.toHaveBeenCalled();
	});

	it("lets the paymaster deploy a new account in the same transaction", async () => {
		const { ctx, wallet } = fakeContext({ deployed: false });
		await runOperation(ctx, operation());
		expect(submit.mock.calls.map(([, request]) => request)).toMatchObject([
			{ calls: [call], estimate: 2n * FEE, deployment: { contractAddress: ME } },
		]);
		expect(wallet.deploy).not.toHaveBeenCalled();
	});

	it("deploys a new account first when there is no paymaster", async () => {
		const { ctx, wallet } = fakeContext({ deployed: false, fees: { mode: "direct" } });
		await expect(runOperation(ctx, operation())).resolves.toMatchObject({
			status: "confirmed",
		});
		expect(wallet.deploy).toHaveBeenCalledOnce();
		expect(wallet.execute).toHaveBeenCalledExactlyOnceWith([call]);
		expect(submit).not.toHaveBeenCalled();
	});

	it.each([
		["an account", true],
		["a new account", false],
	])("does not take the paymaster's word for what %s did", async (_name, deployed) => {
		vi.stubEnv("STARKFI_MAX_DAILY_USD", "150");
		const { ctx } = fakeContext({ isExecuted: false, deployed });
		const options = { confirmBefore: Date.now() };
		const error = await failure(runOperation(ctx, operation(), options));
		expect(error.code).toBe(ErrorCode.TX_PENDING);
		// Looking that transaction up would only show a success.
		expect(error.details).toBeUndefined();
		// It may still happen, so it counts.
		expect((await failure(runOperation(ctx, operation()))).code).toBe(ErrorCode.LIMIT_EXCEEDED);
		forgetSpending();
	});

	it("does not pass off the deployment of an account as the transaction", async () => {
		const { ctx, wallet } = fakeContext({
			deployed: false,
			fees: { mode: "direct" },
			outcome: "PENDING",
		});
		const options = { confirmBefore: Date.now() };
		const error = await failure(runOperation(ctx, operation(), options));
		expect(error.code).toBe(ErrorCode.WALLET_NOT_DEPLOYED);
		expect(error.message).toMatch(/0xdeb107.*Your transaction was not sent/);
		expect(wallet.execute).not.toHaveBeenCalled();
	});

	it("does not count a transaction that was stopped before it was sent", async () => {
		vi.stubEnv("STARKFI_MAX_DAILY_USD", "150");
		const { ctx } = fakeContext();
		// Stopped while the keystore asks for its password, for example.
		submit.mockImplementationOnce(() => Promise.withResolvers<never>().promise);
		void runOperation(ctx, operation());
		await vi.waitFor(() => expect(submit).toHaveBeenCalled());
		expect(readdirSync(DATA_DIR)).toEqual([]);
	});

	it("shows no balance changes when the receipt cannot be read", async () => {
		const { ctx } = fakeContext({ receipt: "missing" });
		expect(await runOperation(ctx, operation())).toMatchObject({
			status: "confirmed",
			balanceChanges: null,
			fee: null,
			note: expect.stringContaining("receipt could not be read") as string,
		});
	});

	it("does not send a transaction that would revert", async () => {
		const { ctx } = fakeContext({ revert: "0x1 ('ERC20: insufficient balance')" });
		const error = await failure(runOperation(ctx, operation()));
		expect(error.code).toBe(ErrorCode.SIMULATION_FAILED);
		expect(error.message).toContain("Insufficient token balance");
		expect(submit).not.toHaveBeenCalled();
	});

	it("does not send a transaction that takes more than declared", async () => {
		const { ctx } = fakeContext({ leaves: "100.000001" });
		const error = await failure(runOperation(ctx, operation()));
		expect(error.code).toBe(ErrorCode.UNSAFE_TRANSACTION);
		expect(submit).not.toHaveBeenCalled();
	});

	it("names the fee token when the account cannot pay the paymaster", async () => {
		submit.mockRejectedValue(new Error("0x1 ('u256_sub Overflow')"));
		const { ctx } = fakeContext();
		const error = await failure(runOperation(ctx, operation()));
		expect(error.code).toBe(ErrorCode.INSUFFICIENT_BALANCE);
		expect(error.message).toContain("too little STRK to pay the network fee");
	});

	it("asks above the approval threshold, and refuses without a yes", async () => {
		vi.stubEnv("STARKFI_APPROVAL_ABOVE_USD", "50");
		const { ctx } = fakeContext();

		expect((await failure(runOperation(ctx, operation()))).code).toBe(
			ErrorCode.APPROVAL_REQUIRED
		);
		const no = vi.fn(() => Promise.resolve(false));
		expect((await failure(runOperation(ctx, operation(), { approve: no }))).code).toBe(
			ErrorCode.APPROVAL_REQUIRED
		);
		expect(submit).not.toHaveBeenCalled();

		await runOperation(ctx, operation(), { approve: () => Promise.resolve(true) });
		expect(submit).toHaveBeenCalledOnce();
		expect(no).toHaveBeenCalledWith({
			action: "send",
			details: { amount: "100 USDC" },
			usd: 100,
		});
	});

	it("does not count a reverted transaction towards the daily limit, but a pending one", async () => {
		vi.stubEnv("STARKFI_MAX_DAILY_USD", "150");
		const reverted = fakeContext({ outcome: "REVERTED" });
		expect((await failure(runOperation(reverted.ctx, operation()))).code).toBe(
			ErrorCode.TX_REVERTED
		);

		const pending = fakeContext({ outcome: "PENDING" });
		const options = { confirmBefore: Date.now() };
		expect((await failure(runOperation(pending.ctx, operation(), options))).code).toBe(
			ErrorCode.TX_PENDING
		);
		expect((await failure(runOperation(pending.ctx, operation(), options))).code).toBe(
			ErrorCode.LIMIT_EXCEEDED
		);
		forgetSpending();
	});

	it("does not count a transaction that could not be submitted towards the daily limit", async () => {
		vi.stubEnv("STARKFI_MAX_DAILY_USD", "150");
		const { ctx } = fakeContext();
		submit.mockRejectedValueOnce(new Error("paymaster is down"));
		expect((await failure(runOperation(ctx, operation()))).code).toBe(ErrorCode.TX_FAILED);

		await expect(runOperation(ctx, operation())).resolves.toMatchObject({
			status: "confirmed",
		});
		const blocked = await failure(runOperation(ctx, operation()));
		expect(blocked.code).toBe(ErrorCode.LIMIT_EXCEEDED);
		expect(blocked.message).toContain("$100.00 of your $150.00 daily limit is used");
	});
});
