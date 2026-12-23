import { Amount, ChainId, mainnetTokens, type Token } from "starkzap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usdValue } from "../../lib/amounts.js";
import { ErrorCode } from "../../lib/errors.js";
import { fakeContext, stubMarket, type Market } from "../swap/fake-market.js";
import { feeReserve } from "../tokens/balances.js";
import {
	parseTargetAllocation,
	planRebalance,
	prepareRebalance,
	type RebalancePosition,
} from "./rebalance.js";

const { USDC, STRK, ETH, WBTC, DAI } = mainnetTokens;

const position = (
	token: Token,
	balance: string,
	priceUsd: number,
	targetPercent: number,
	reserve = "0"
): RebalancePosition => ({
	token,
	balance: Amount.parse(balance, token).toBase(),
	reserve: Amount.parse(reserve, token).toBase(),
	priceUsd,
	targetPercent,
});

const readable = ({ trades }: ReturnType<typeof planRebalance>) =>
	trades.map(
		({ tokenIn, tokenOut, amountIn }) =>
			`${amountIn.toUnit()} ${tokenIn.symbol}>${tokenOut.symbol}`
	);

describe("planRebalance", () => {
	it("sells what is above its target for what is below it", () => {
		const plan = planRebalance([
			position(ETH, "0.1", 2000, 50),
			position(USDC, "600", 1, 30),
			position(STRK, "4000", 0.05, 20),
		]);
		// $1000 in total: ETH has 200 of 500, USDC 600 of 300, STRK 200 of 200.
		expect(readable(plan)).toEqual(["300 USDC>ETH"]);
		expect(plan.allocation.map(({ currentPercent }) => currentPercent)).toEqual([20, 60, 20]);
	});

	it("sells tokens outside the target to the last unit", () => {
		const plan = planRebalance([
			position(ETH, "0", 2000, 50),
			position(USDC, "0", 1, 50),
			position(STRK, "12345.678901234567890123", 0.05, 0),
		]);
		const sold = plan.trades.reduce((sum, { amountIn }) => sum + amountIn.toBase(), 0n);
		expect(sold).toBe(Amount.parse("12345.678901234567890123", STRK).toBase());
	});

	it("leaves differences below a dollar alone", () => {
		expect(
			planRebalance([
				position(ETH, "0.0503", 2000, 50),
				position(USDC, "99.5", 1, 50),
				position(DAI, "0.4", 1, 0),
			]).trades
		).toEqual([]);
	});

	it("never sells more than a balance less the fee reserve, whatever the portfolio", () => {
		// A fixed pseudo-random sequence: every run checks the same portfolios.
		let seed = 42;
		const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
		const tokens: [Token, number][] = [
			[ETH, 1999.37],
			[USDC, 0.9994],
			[STRK, 0.0513],
			[WBTC, 50_123.45],
			[DAI, 1.0007],
		];
		for (let round = 0; round < 500; round++) {
			const cuts = [random(), random(), random()].sort((a, b) => a - b);
			const shares = [cuts[0]!, cuts[1]! - cuts[0]!, cuts[2]! - cuts[1]!, 1 - cuts[2]!, 0];
			const positions = tokens.map(([token, price], index) => {
				const units = (random() ** 4 * 100_000) / price;
				const balance = random() < 0.2 ? "0" : units.toFixed(token.decimals);
				const reserve = token === STRK ? (1 / price).toFixed(token.decimals) : "0";
				return position(token, balance, price, shares[index]! * 100, reserve);
			});
			const { trades, totalUsd } = planRebalance(positions);

			for (const { token, balance, reserve, priceUsd, targetPercent } of positions) {
				const sold = trades
					.filter(({ tokenIn }) => tokenIn === token)
					.reduce((sum, { amountIn }) => sum + amountIn.toBase(), 0n);
				const bought = trades
					.filter(({ tokenOut }) => tokenOut === token)
					.reduce((sum, { tokenIn, amountIn }) => {
						const price = tokens.find(([known]) => known === tokenIn)![1];
						return sum + usdValue(amountIn.toBase(), tokenIn, price);
					}, 0);
				if (sold > 0n) expect(sold).toBeLessThanOrEqual(balance - reserve);
				expect(sold === 0n || bought === 0).toBe(true);
				// Every token ends up at its target, give or take the trades that are too small.
				const after = usdValue(balance - sold, token, priceUsd) + bought;
				expect(Math.abs(after - (totalUsd * targetPercent) / 100)).toBeLessThan(5);
			}
		}
	});
});

describe("parseTargetAllocation", () => {
	it("reads symbols with dots, percent signs and shares that only add up on paper", () => {
		const read = (input: string) =>
			[...parseTargetAllocation(input, ChainId.MAINNET)].map(([token, percent]) => [
				token.symbol,
				percent,
			]);
		expect(read("50% usdc.e, 50 ETH")).toEqual([
			["USDC.e", 50],
			["ETH", 50],
		]);
		expect(read("33.3 ETH, 33.3 USDC, 33.4 STRK")).toHaveLength(3);
	});

	it.each([
		["50 ETH, 30 USDC", ErrorCode.INVALID_ALLOCATION],
		["99.99 ETH", ErrorCode.INVALID_ALLOCATION],
		["50 ETH, 50 eth", ErrorCode.INVALID_ALLOCATION],
		["ETH 50, USDC 50", ErrorCode.INVALID_ALLOCATION],
		["150 ETH, -50 USDC", ErrorCode.INVALID_ALLOCATION],
		["", ErrorCode.INVALID_ALLOCATION],
		["50 ETH, 50 NOPE", ErrorCode.TOKEN_NOT_FOUND],
	])("rejects %j", (input, code) => {
		expect(() => parseTargetAllocation(input, ChainId.MAINNET)).toThrow(
			expect.objectContaining({ code }) as Error
		);
	});
});

describe("prepareRebalance", () => {
	let market: Market;
	beforeEach(() => {
		market = stubMarket();
	});
	afterEach(() => vi.unstubAllGlobals());

	const quoteRequests = () =>
		market.requests.filter((request) => /fibrous|ekubo|swap/.test(request));

	it("keeps a fee reserve for every swap of the token that pays the network fees", async () => {
		const reserve = await feeReserve(fakeContext(), STRK);
		expect(reserve).toBeGreaterThan(0n);
		const soldStrk = async (balances: Record<string, string>) => {
			const { spends } = await prepareRebalance(fakeContext(balances), {
				target: "100 USDC",
			});
			return spends.find(({ token }) => token === STRK)?.amount.toBase();
		};
		const all = Amount.parse("1000", STRK).toBase();
		expect(await soldStrk({ STRK: "1000" })).toBe(all - reserve);
		expect(await soldStrk({ STRK: "1000", ETH: "1", WBTC: "1" })).toBe(all - 3n * reserve);

		const sponsored = fakeContext({ STRK: "1000" }, { fees: { mode: "gasfree" } });
		const { spends, details } = await prepareRebalance(sponsored, { target: "100 USDC" });
		expect(spends[0]?.amount.toUnit()).toBe("1000");
		expect(details.allocation).toEqual([
			{ token: "USDC", currentPercent: 0, targetPercent: 100 },
			{ token: "STRK", currentPercent: 100, targetPercent: 0 },
		]);
	});

	it("stops when a held token has no known price, instead of counting it as worthless", async () => {
		await expect(
			prepareRebalance(fakeContext({ USDC: "100", LORDS: "5000" }), { target: "100 ETH" })
		).rejects.toMatchObject({
			code: ErrorCode.PRICE_UNAVAILABLE,
			message: expect.stringContaining("LORDS") as string,
		});
		expect(quoteRequests()).toEqual([]);
	});

	it("stops when a balance cannot be read, instead of taking it for zero", async () => {
		await expect(
			prepareRebalance(fakeContext({ USDC: "100", WBTC: null }), { target: "100 ETH" })
		).rejects.toMatchObject({
			code: ErrorCode.REBALANCE_FAILED,
			message: expect.stringContaining("WBTC") as string,
		});
		expect(quoteRequests()).toEqual([]);
	});

	it("says so when there is nothing to swap", async () => {
		await expect(
			prepareRebalance(fakeContext({ USDC: "50.5", "USDC.e": "50" }), {
				target: "50 USDC, 50 USDC.e",
			})
		).rejects.toMatchObject({
			code: ErrorCode.REBALANCE_FAILED,
			message: expect.stringMatching(/^Nothing to swap/) as string,
		});
		await expect(prepareRebalance(fakeContext(), { target: "100 ETH" })).rejects.toMatchObject({
			code: ErrorCode.REBALANCE_FAILED,
		});
	});
});
