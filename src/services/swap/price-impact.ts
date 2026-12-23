import type { Address, Amount, ChainId, Token } from "starkzap";
import { formatAmount, usdValue } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseNumber } from "../../lib/validation.js";
import { getUsdPrices } from "../price/price.js";
import type { TokenAmount } from "../tx/operation.js";

/** From here on a quote comes with a warning, in percent. */
const WARN_FROM = 3;
/** From here on a swap is refused unless the user allows more, in percent. */
export const DEFAULT_MAX_PRICE_IMPACT = 15;

/** Parses the loss the user accepts, in percent of the value sold. */
export function parseMaxPriceImpact(input: string | number | undefined): number {
	return input === undefined
		? DEFAULT_MAX_PRICE_IMPACT
		: parseNumber(input, "maximum price impact", { min: 0, max: 100 });
}

/** Market prices to judge trades by. */
export interface TradePrices {
	sold: ReadonlyMap<Address, number>;
	bought: ReadonlyMap<Address, number>;
}

/**
 * When a token has two prices, the one counts that makes a trade look worse. They only
 * judge a trade, so without them the price impact is unknown and nothing else fails.
 */
export async function getTradePrices(
	trades: readonly { tokenIn: Token; tokenOut: Token }[],
	chainId: ChainId
): Promise<TradePrices> {
	const tokens = [...new Set(trades.flatMap(({ tokenIn, tokenOut }) => [tokenIn, tokenOut]))];
	try {
		// The second call finds the answer of the first in the cache, unless a price is missing.
		return {
			sold: await getUsdPrices(tokens, chainId, "highest"),
			bought: await getUsdPrices(tokens, chainId, "lowest"),
		};
	} catch {
		return { sold: new Map(), bought: new Map() };
	}
}

/** What market prices say about a trade. */
export interface Judgement {
	/** Value it loses, in percent, fees included. Negative when it gains, null when a price is unknown. */
	priceImpactPercent: number | null;
	/** Names the tokens whose price depends on the market. The loss may then not be real. */
	priceGap: string | null;
}

/**
 * Compares a trade with market prices.
 *
 * It is worked out from USD prices because the providers' own figures disagree: AVNU
 * reports basis points where a gain is positive, Ekubo a fraction, and Starkzap reads
 * both as percent.
 */
export function judgeTrade(sold: TokenAmount, bought: TokenAmount, prices: TradePrices): Judgement {
	const soldPrice = prices.sold.get(sold.token.address);
	const boughtPrice = prices.bought.get(bought.token.address);
	if (soldPrice === undefined || boughtPrice === undefined) {
		return { priceImpactPercent: null, priceGap: null };
	}
	const paid = usdValue(sold.amount.toBase(), sold.token, soldPrice);
	const received = usdValue(bought.amount.toBase(), bought.token, boughtPrice);
	const gaps = [sold.token, bought.token].flatMap(({ address, symbol }) => {
		const [low, high] = [prices.bought.get(address), prices.sold.get(address)];
		return low !== undefined && high !== undefined && high > low * (1 + WARN_FROM / 100)
			? `${symbol} costs $${Number(low.toPrecision(3))} on one market and $${Number(high.toPrecision(3))} on another`
			: [];
	});
	return {
		priceImpactPercent: (1 - received / paid) * 100,
		priceGap: gaps.length > 0 ? `${gaps.join(", ")}; the less favorable price counts.` : null,
	};
}

interface JudgedSwap extends Judgement {
	tokenIn: Token;
	tokenOut: Token;
	amountIn: Amount;
}

/**
 * Refuses a swap that loses `max` percent or more. A loss that cannot be measured, because
 * a USD price is missing, could be everything: only a limit of 100 accepts it. A recurring
 * buy is judged by one of its cycles. In a batch nobody can choose the provider or the limit,
 * and once all providers were asked, another one is no way out.
 */
export function assertPriceImpact(
	{ tokenIn, tokenOut, amountIn, priceImpactPercent, priceGap }: JudgedSwap,
	max: number,
	{ perCycle = false, inBatch = false, askedAll = false } = {}
): void {
	const goAhead = `the user can run ${inBatch ? "it on its own, outside the batch," : "the command"} in a terminal with`;
	const swap = `${formatAmount(amountIn, tokenIn.symbol)} to ${tokenOut.symbol}${perCycle ? " in one cycle" : ""}`;
	if (priceImpactPercent === null) {
		if (max >= 100) return;
		throw new StarkfiError(
			ErrorCode.PRICE_UNAVAILABLE,
			`A USD price for ${swap} is missing, so nobody can tell whether this is a fair price. ` +
				`Compare the amounts yourself. To go ahead anyway, ${goAhead} --max-price-impact 100.`,
			{ tokens: [tokenIn.symbol, tokenOut.symbol] }
		);
	}
	if (priceImpactPercent < max) return;
	const impact = roundPercent(priceImpactPercent);
	throw new StarkfiError(
		ErrorCode.PRICE_IMPACT_TOO_HIGH,
		priceGap
			? `Swapping ${swap} returns ${impact}% less than the market value; the limit is ${max}%. ` +
					`${priceGap} Compare the amounts yourself. To go ahead anyway, ${goAhead} a higher --max-price-impact.`
			: `Swapping ${swap} would lose ${impact}% of its value; the limit is ${max}%. Use a smaller ` +
					`amount${perCycle ? " per cycle" : ""}${inBatch || askedAll ? "" : " or another provider"}. To accept the loss, ${goAhead} a higher --max-price-impact.`,
		{ priceImpactPercent: impact, maxPriceImpactPercent: max }
	);
}

/** What the user should know about the prices of these swaps. */
export function priceNote(swaps: readonly JudgedSwap[]): string | undefined {
	const notes = swaps.flatMap(({ tokenIn, tokenOut, priceImpactPercent, priceGap }) => {
		const pair = `${tokenIn.symbol} to ${tokenOut.symbol}`;
		if (priceImpactPercent === null) {
			return `The price of ${pair} could not be checked, because a USD price is missing. Compare the amounts yourself.`;
		}
		return priceImpactPercent >= WARN_FROM
			? `High price impact: ${pair} returns ${roundPercent(priceImpactPercent)}% less than the market value.${priceGap ? ` ${priceGap}` : ""}`
			: [];
	});
	return notes.length > 0 ? [...new Set(notes)].join(" ") : undefined;
}

export function roundPercent(value: number): number {
	return Math.round(value * 100) / 100;
}
