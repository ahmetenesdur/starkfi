import { ChainId, type Address, type Token } from "starkzap";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { fetchJson } from "../../lib/http.js";
import { resolveToken, tokenAt } from "../tokens/tokens.js";

const TTL_MS = 60_000;
/** The API rejects longer lists. */
const MAX_TOKENS = 50;

const market = z.object({ usd: z.number().positive() }).nullish();
const pricesSchema = z.array(
	z.object({ address: z.string(), starknetMarket: market, globalMarket: market })
);

/** Which price counts when the one on Starknet and the one elsewhere differ. */
export type PriceChoice = "starknet" | "highest" | "lowest";

const cache = new Map<bigint, Record<PriceChoice, number> & { at: number }>();

/**
 * USD prices from AVNU, requested together. A token without a market is
 * missing from the result: callers must treat that as unknown, never as zero.
 * Stablecoins are priced like any other token, because they can lose their peg.
 *
 * What a token costs on Starknet counts, unless the caller has to be careful: where little
 * is traded, anyone can move that price.
 */
export async function getUsdPrices(
	tokens: readonly Pick<Token, "address">[],
	chainId: ChainId,
	choice: PriceChoice = "starknet"
): Promise<Map<Address, number>> {
	// Test tokens have no market.
	if (!chainId.isMainnet()) return new Map();
	const now = Date.now();
	const stale = tokens.filter(({ address }) => {
		const hit = cache.get(BigInt(address));
		return isPriced(address, chainId) && (!hit || now - hit.at >= TTL_MS);
	});

	const chunks: string[][] = [];
	for (let i = 0; i < stale.length; i += MAX_TOKENS) {
		chunks.push(stale.slice(i, i + MAX_TOKENS).map(({ address }) => address));
	}
	const replies = await Promise.all(
		chunks.map((chunk) =>
			fetchJson("https://starknet.impulse.avnu.fi/v3/tokens/prices", {
				service: "AVNU price API",
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ tokens: chunk }),
			})
		)
	);
	for (const { address, starknetMarket, globalMarket } of replies.flatMap((reply) =>
		pricesSchema.parse(reply)
	)) {
		const prices = crediblePrices(starknetMarket?.usd, globalMarket?.usd);
		if (prices[0] === undefined) continue;
		cache.set(BigInt(address), {
			starknet: prices[0],
			highest: Math.max(...prices),
			lowest: Math.min(...prices),
			at: now,
		});
	}

	return new Map(
		tokens.flatMap(({ address }) => {
			const hit = cache.get(BigInt(address));
			// An expired price that could not be refreshed is unknown, not current.
			return hit && now - hit.at < TTL_MS ? [[address, hit[choice]] as const] : [];
		})
	);
}

/**
 * The prices to go by, the one on Starknet first. When it is less than half or more than
 * twice what the token costs elsewhere, hardly anyone trades it on Starknet, and the price
 * means nothing: AAVE was at $0.002 there and at $90 elsewhere (2026-12).
 */
function crediblePrices(starknet: number | undefined, elsewhere: number | undefined): number[] {
	if (starknet === undefined || elsewhere === undefined) {
		return [starknet, elsewhere].filter((price) => price !== undefined);
	}
	const ratio = starknet / elsewhere;
	return ratio < 0.5 || ratio > 2 ? [elsewhere] : [starknet, elsewhere];
}

/**
 * Anyone can create a token, trade it with themselves at any price, and send a
 * position in it to any account. So only tokens that StarkFi lists have a price.
 */
const isPriced = (address: string, chainId: ChainId): boolean => tokenAt(address, chainId) !== null;

/**
 * USD prices of tokens that pay network fees. Sepolia's have none of their own; their
 * mainnet namesakes give the right order of magnitude there.
 */
export async function getGasTokenPrices<const T extends string>(
	symbols: readonly T[]
): Promise<Record<T, number>> {
	const tokens = symbols.map((symbol) => resolveToken(symbol, ChainId.MAINNET));
	const prices = await requireUsdPrices(tokens, ChainId.MAINNET);
	return Object.fromEntries(
		symbols.map((symbol, index) => [symbol, prices.get(tokens[index]!.address)!])
	) as Record<T, number>;
}

/** Like getUsdPrices, for callers that cannot continue without every price. */
export async function requireUsdPrices(
	tokens: readonly Token[],
	chainId: ChainId,
	choice?: PriceChoice
): Promise<Map<Address, number>> {
	const prices = await getUsdPrices(tokens, chainId, choice);
	const missing = tokens.filter(({ address }) => !prices.has(address)).map((t) => t.symbol);
	if (missing.length > 0) {
		throw new StarkfiError(
			ErrorCode.PRICE_UNAVAILABLE,
			`No USD price for ${missing.join(", ")}, and this operation needs one.`,
			{ tokens: missing }
		);
	}
	return prices;
}
