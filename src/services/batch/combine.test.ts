import { describe, expect, it } from "vitest";
import { Amount, ChainId, mainnetTokens, type Call, type Token } from "starkzap";
import { ErrorCode } from "../../lib/errors.js";
import { parseSpend } from "../tokens/balances.js";
import { resolveToken } from "../tokens/tokens.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { combineOperations, type BatchStep } from "./combine.js";

const { USDC, ETH } = mainnetTokens;
const xSTRK = resolveToken("xSTRK");

function context(balances: Record<string, string>): WalletContext {
	const calls: Call[] = [];
	const builder = {
		add(...added: Call[]) {
			calls.push(...added);
			return builder;
		},
		calls: () => Promise.resolve(calls),
	};
	return {
		chainId: ChainId.MAINNET,
		fees: { mode: "gasfree" },
		wallet: {
			tx: () => builder,
			balanceOf: (token: Token) =>
				Promise.resolve(Amount.parse(balances[token.symbol] ?? "0", token)),
		},
	} as unknown as WalletContext;
}

/** An operation that checks its spend the way every real one does. */
const step =
	(
		action: string,
		{
			spends,
			receives,
			burns,
		}: { spends?: [string, Token]; receives?: [string, Token]; burns?: [string, Token] }
	): BatchStep =>
	async (ctx) => ({
		action,
		builder: {
			calls: () =>
				Promise.resolve([{ contractAddress: "0x1", entrypoint: action, calldata: [] }]),
		} as unknown as Operation["builder"],
		spends: spends ? [{ token: spends[1], amount: await parseSpend(ctx, ...spends) }] : [],
		receives: receives ? [{ token: receives[1], amount: Amount.parse(...receives) }] : [],
		burns: burns ? [{ address: burns[1].address, max: Amount.parse(...burns).toBase() }] : [],
		details: { step: action },
		done: "",
	});

describe("combineOperations", () => {
	it("lets a step spend what an earlier one delivers, in the given order only", async () => {
		const withdraw = step("withdraw", { receives: ["200", USDC] });
		const swap = step("swap", { spends: ["200", USDC], receives: ["0.06", ETH] });

		const batch = await combineOperations(context({ USDC: "0" }), [withdraw, swap]);
		expect((await batch.builder.calls()).map(({ entrypoint }) => entrypoint)).toEqual([
			"withdraw",
			"swap",
		]);
		expect(batch.details).toEqual({
			operations: [
				{ action: "withdraw", step: "withdraw" },
				{ action: "swap", step: "swap" },
			],
		});

		await expect(
			combineOperations(context({ USDC: "0" }), [swap, withdraw])
		).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_BALANCE,
			message: expect.stringMatching(/^Operation 1: Not enough USDC/) as string,
		});
	});

	it("does not let two steps spend the same tokens", async () => {
		const supply = step("supply", { spends: ["60", USDC] });
		await expect(
			combineOperations(context({ USDC: "100" }), [supply, supply])
		).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_BALANCE,
			details: { operation: 2, available: "40" },
		});
	});

	it('takes "max" as what the steps before it leave', async () => {
		const batch = await combineOperations(context({ USDC: "100" }), [
			step("supply", { spends: ["60", USDC] }),
			step("send", { spends: ["max", USDC] }),
		]);
		expect(batch.spends.map(({ amount }) => amount.toUnit())).toEqual(["60", "40"]);
	});

	it("does not offer share tokens again that an earlier step gives back", async () => {
		const redeem = step("redeem", { burns: ["5", xSTRK] });
		const batch = (amount: string) =>
			combineOperations(context({ xSTRK: "12" }), [
				redeem,
				step("send", { spends: [amount, xSTRK] }),
			]);
		expect((await batch("max")).spends.map(({ amount }) => amount.toUnit())).toEqual(["7"]);
		await expect(batch("8")).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_BALANCE,
			details: { operation: 2, available: "7" },
		});
	});

	it("adds up share tokens given back by several steps", async () => {
		const batch = await combineOperations(context({}), [
			step("redeem", { burns: ["7", xSTRK] }),
			step("redeem", { burns: ["5", xSTRK] }),
		]);
		expect(batch.burns).toEqual([{ address: xSTRK.address, max: 12n * 10n ** 18n }]);
	});
});
