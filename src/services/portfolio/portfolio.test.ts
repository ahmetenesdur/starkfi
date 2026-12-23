import { Amount, ChainId, mainnetTokens, type Token } from "starkzap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Lst from "../lst/lst.js";
import type * as Vesu from "../vesu/positions.js";
import type { LendingPosition } from "../vesu/positions.js";
import type { WalletContext } from "../wallet/context.js";
import { getPortfolio } from "./portfolio.js";

const { USDC, STRK, ETH } = mainnetTokens;

/** What the account has: every other section is empty. */
const held = vi.hoisted(() => ({ balances: new Map(), loans: [] as unknown[] }));
vi.mock("../tokens/balances.js", () => ({
	getBalances: () => Promise.resolve({ amounts: held.balances, unavailable: [] }),
}));
vi.mock("../vesu/positions.js", async (original) => ({
	...(await original<typeof Vesu>()),
	getLendingPositions: () => Promise.resolve(held.loans),
}));
vi.mock("../lst/lst.js", async (original) => ({
	...(await original<typeof Lst>()),
	getLstPositions: () => Promise.resolve([]),
}));
vi.mock("../lst/withdrawals.js", () => ({ getLstWithdrawals: () => Promise.resolve([]) }));
const none = { positions: [], orders: [], unavailable: [] };
vi.mock("../staking/positions.js", () => ({ getStakePositions: () => Promise.resolve(none) }));
vi.mock("../troves/positions.js", () => ({ getTrovesPositions: () => Promise.resolve(none) }));
vi.mock("../dca/orders.js", () => ({ getOpenDcaOrders: () => Promise.resolve(none) }));

const units = (amount: string, token: Token) => ({ token, amount: Amount.parse(amount, token) });
const loan: LendingPosition = {
	pool: { id: "0x1", name: "Prime" } as LendingPosition["pool"],
	type: "borrow",
	collateral: units("1", ETH),
	debt: units("500", USDC),
	healthFactor: null,
	liquidationPrice: null,
	values: null,
	pricesCurrent: true,
};

/** Reads the portfolio while AVNU knows these prices, or is down. */
function portfolioAt(prices: [Token, number][] | null) {
	vi.stubGlobal("fetch", () =>
		Promise.resolve(
			prices
				? Response.json(
						prices.map(([{ address }, usd]) => ({ address, starknetMarket: { usd } }))
					)
				: new Response("", { status: 404 })
		)
	);
	return getPortfolio({
		chainId: ChainId.MAINNET,
		network: "mainnet",
		wallet: { address: "0x123" },
		session: null,
	} as unknown as WalletContext);
}

/** Later in every test, because StarkFi remembers prices for a minute. */
let now = Date.now();

beforeEach(() => {
	now += 3_600_000;
	vi.useFakeTimers({ toFake: ["Date"], now });
	held.balances = new Map([[STRK.address, Amount.parse("100", STRK)]]);
	held.loans = [loan];
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("the total of a portfolio", () => {
	const strkAndEth: [Token, number][] = [
		[STRK, 0.05],
		[ETH, 2000],
	];

	it("is assets minus debt", async () => {
		expect(await portfolioAt([...strkAndEth, [USDC, 1]])).toMatchObject({
			totalUsdValue: 1505,
			assetsUsd: 2005,
			debtUsd: 500,
			unpriced: [],
		});
	});

	it("leaves out an asset without a price, and names it", async () => {
		expect(
			await portfolioAt([
				[ETH, 2000],
				[USDC, 1],
			])
		).toMatchObject({ totalUsdValue: 1500, unpriced: ["STRK"] });
	});

	it("is unknown when a debt has no price, or nothing has", async () => {
		expect(await portfolioAt(strkAndEth)).toMatchObject({
			totalUsdValue: null,
			assetsUsd: 2005,
			debtUsd: null,
			unpriced: ["USDC"],
		});
		now += 3_600_000;
		vi.setSystemTime(now);
		held.loans = [];
		expect(await portfolioAt(null)).toMatchObject({
			totalUsdValue: null,
			assetsUsd: null,
			unavailable: [{ section: "prices" }],
		});
	});

	it("is zero for an account that holds nothing", async () => {
		held.balances = new Map();
		held.loans = [];
		expect(await portfolioAt([])).toMatchObject({ totalUsdValue: 0, unavailable: [] });
	});
});
