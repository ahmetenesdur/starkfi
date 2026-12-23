import { ChainId, mainnetTokens } from "starkzap";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getUsdPrices, type PriceChoice } from "./price.js";

const { AAVE, STRK, LORDS, EKUBO } = mainnetTokens;

const market = (usd: number | null) => (usd === null ? null : { usd });
const prices: [address: string, starknet: number | null, elsewhere: number | null][] = [
	[STRK.address, 0.05, 0.051],
	[AAVE.address, 0.002, 90],
	[LORDS.address, 0.003, null],
	[EKUBO.address, null, null],
];

beforeEach(() => {
	vi.stubGlobal("fetch", () =>
		Promise.resolve(
			Response.json(
				prices.map(([address, starknet, elsewhere]) => ({
					address,
					starknetMarket: market(starknet),
					globalMarket: market(elsewhere),
				}))
			)
		)
	);
});

afterEach(() => vi.unstubAllGlobals());

it.each<[PriceChoice, number]>([
	["starknet", 0.05],
	["highest", 0.051],
	["lowest", 0.05],
])("%s: takes that price, but no other where hardly anyone trades", async (choice, strk) => {
	const tokens = [STRK, AAVE, LORDS, EKUBO];
	expect(await getUsdPrices(tokens, ChainId.MAINNET, choice)).toEqual(
		new Map([
			[STRK.address, strk],
			[AAVE.address, 90],
			[LORDS.address, 0.003],
		])
	);
});
