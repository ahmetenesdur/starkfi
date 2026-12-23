import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Amount, ChainId, mainnetTokens, type Token } from "starkzap";
import { DATA_DIR } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import {
	checkLimits,
	readLimits,
	reserveSpending,
	spentToday,
	storeLimits,
	type LimitCheck,
} from "./limits.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	return { DATA_DIR: mkdtempSync(path.join(tmpdir(), "starkfi-limits-")) };
});

const { STRK, DAI, ETH } = mainnetTokens;
/** Confidential transfers go to a base58 public key, not to a Starknet address. */
const TONGO = "kDjPqkUqDJVVLoZXVwVbXsDyPcxyzZqkGPaQ8GWkpvRW";
const ctx = { wallet: { address: "0x0123" }, chainId: ChainId.MAINNET } as unknown as WalletContext;

const spend = (amount: string, token: Token = STRK, recipients?: string[]): Operation => ({
	action: "send",
	builder: {} as Operation["builder"],
	spends: [{ token, amount: Amount.parse(amount, token) }],
	recipients,
	details: {},
	done: "",
});

const ledgers = () => readdirSync(DATA_DIR).filter((file) => file.startsWith("spending-"));

beforeEach(() => {
	storeLimits({});
	for (const file of ledgers()) rmSync(join(DATA_DIR, file), { recursive: true });
	// STRK costs $0.50; DAI has no market.
	vi.stubGlobal(
		"fetch",
		vi.fn(() =>
			Promise.resolve(
				Response.json([{ address: STRK.address, starknetMarket: { usd: 0.5 } }])
			)
		)
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

afterAll(() => {
	rmSync(DATA_DIR, { recursive: true, force: true });
});

describe("spending limits", () => {
	it("applies the stricter of file and environment", () => {
		storeLimits({ perTxUsd: 100, dailyUsd: 50, recipients: ["0x1", "0x2"] });
		vi.stubEnv("STARKFI_MAX_TX_USD", "20");
		vi.stubEnv("STARKFI_MAX_DAILY_USD", "500");
		vi.stubEnv("STARKFI_ALLOWED_RECIPIENTS", "0x02, 0x3");

		const limits = readLimits();
		expect(limits).toMatchObject({ perTxUsd: 20, dailyUsd: 50 });
		expect(limits.recipients?.map(BigInt)).toEqual([2n]);
	});

	it("refuses a transaction above the limit and lets one at the limit pass", async () => {
		storeLimits({ perTxUsd: 10 });
		await expect(checkLimits(ctx, spend("20"))).resolves.toMatchObject({ usd: 10 });
		await expect(checkLimits(ctx, spend("20.1"))).rejects.toMatchObject({
			code: ErrorCode.LIMIT_EXCEEDED,
		});
	});

	it("refuses when the value cannot be known", async () => {
		storeLimits({ perTxUsd: 10 });
		await expect(checkLimits(ctx, spend("1", DAI))).rejects.toMatchObject({
			code: ErrorCode.PRICE_UNAVAILABLE,
		});
	});

	it("needs no price when no USD limit is set", async () => {
		await expect(checkLimits(ctx, spend("1", DAI))).resolves.toMatchObject({ usd: null });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("allows listed recipients and the user's own account only, whatever the padding", async () => {
		storeLimits({ recipients: ["0x00aa"] });
		await expect(checkLimits(ctx, spend("1", STRK, ["0xaa"]))).resolves.toBeDefined();
		await expect(checkLimits(ctx, spend("1", STRK, ["0x000123"]))).resolves.toBeDefined();
		for (const recipient of ["0xab", TONGO]) {
			await expect(checkLimits(ctx, spend("1", STRK, [recipient]))).rejects.toMatchObject({
				code: ErrorCode.LIMIT_EXCEEDED,
			});
		}

		storeLimits({ recipients: [TONGO] });
		await expect(checkLimits(ctx, spend("1", STRK, [TONGO]))).resolves.toBeDefined();
	});

	it("does not let transactions that start together pass the daily limit", async () => {
		storeLimits({ dailyUsd: 25 });
		const checks = await Promise.all([1, 2, 3].map(() => checkLimits(ctx, spend("20"))));
		// All of them passed the first check, as in processes that start together.
		const [first, second, third] = checks as [LimitCheck, LimitCheck, LimitCheck];
		const release = reserveSpending(first);
		reserveSpending(second);
		expect(() => reserveSpending(third)).toThrow(/\$20.00 of your \$25.00 daily limit is used/);
		expect(spentToday()).toBe(20);

		release();
		reserveSpending(third);
		expect(spentToday()).toBe(20);
	});

	it("lets a withdrawal pass, which spends nothing, when the day's limit is used up", async () => {
		storeLimits({ dailyUsd: 25 });
		reserveSpending(await checkLimits(ctx, spend("40")));
		storeLimits({ dailyUsd: 10 });
		await expect(checkLimits(ctx, spend("1"))).rejects.toMatchObject({
			code: ErrorCode.LIMIT_EXCEEDED,
		});
		reserveSpending(await checkLimits(ctx, { ...spend("1"), spends: [] }));
		expect(spentToday()).toBe(20);
	});

	it("sends nothing when the spending cannot be recorded", async () => {
		storeLimits({ dailyUsd: 25 });
		reserveSpending(await checkLimits(ctx, spend("1")));
		const check = await checkLimits(ctx, spend("1"));
		// A directory in the place of the file. Unlike permissions, it also stops root.
		const ledger = join(DATA_DIR, ledgers()[0]!);
		rmSync(ledger);
		mkdirSync(ledger);
		expect(() => reserveSpending(check)).toThrow(/spending-.* cannot be written/);
	});

	it("counts the last 24 hours, and forgets what is older", async () => {
		vi.useFakeTimers({ now: Date.UTC(2026, 11, 23, 22) });
		storeLimits({ dailyUsd: 25 });
		reserveSpending(await checkLimits(ctx, spend("20")));
		vi.setSystemTime(Date.UTC(2026, 11, 24, 21));
		expect(spentToday()).toBe(10);
		vi.setSystemTime(Date.UTC(2026, 11, 24, 23));
		expect(spentToday()).toBe(0);
		vi.setSystemTime(Date.UTC(2026, 11, 26, 1));
		reserveSpending(await checkLimits(ctx, spend("20")));
		expect(ledgers()).toEqual(["spending-2026-12-26.jsonl"]);
		vi.useRealTimers();
	});

	it("refuses to count with a damaged record instead of starting at zero", async () => {
		storeLimits({ dailyUsd: 25 });
		reserveSpending(await checkLimits(ctx, spend("20")));
		appendFileSync(join(DATA_DIR, ledgers()[0]!), '{"id":"x","at":17');
		await expect(checkLimits(ctx, spend("1"))).rejects.toMatchObject({
			code: ErrorCode.INVALID_CONFIG,
		});
	});

	it("values tokens at the higher of the Starknet and the global price", async () => {
		storeLimits({ perTxUsd: 10 });
		vi.stubGlobal("fetch", () =>
			Promise.resolve(
				Response.json([
					{
						address: ETH.address,
						starknetMarket: { usd: 0.01 },
						globalMarket: { usd: 2000 },
					},
				])
			)
		);
		await expect(checkLimits(ctx, spend("1", ETH))).rejects.toMatchObject({
			code: ErrorCode.LIMIT_EXCEEDED,
		});
	});

	it("refuses to run with a damaged limits file instead of ignoring it", async () => {
		writeFileSync(join(DATA_DIR, "limits.json"), '{"perTxUsd": "ten"}');
		await expect(checkLimits(ctx, spend("1"))).rejects.toMatchObject({
			code: ErrorCode.INVALID_CONFIG,
		});
	});
});
