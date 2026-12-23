import type { Amount, Token } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { assertPriceImpact, parseMaxPriceImpact, priceNote, roundPercent } from "./price-impact.js";
import type { SwapRequest } from "./providers.js";
import {
	parseQuoteOptions,
	quoteForExecution,
	resolvePair,
	type QuoteOptions,
	type QuoteSettings,
	type SwapPair,
} from "./quote.js";

export interface SwapOptions extends QuoteOptions {
	/** Refuse a swap that loses this many percent of its value or more, 15 by default. */
	maxPriceImpact?: string | number;
}

/** SwapOptions with validated values. */
export interface SwapSettings extends QuoteSettings {
	maxPriceImpact: number;
}

/** One swap of an operation. The amount must fit the balance already. */
export type Trade = Omit<SwapRequest, "slippageBps">;

export async function prepareSwap(
	ctx: WalletContext,
	input: SwapPair & SwapOptions
): Promise<Operation> {
	const settings = parseSwapOptions(input);
	const pair = resolvePair(input, ctx.chainId);
	const amountIn = await parseSpend(ctx, input.amount, pair.tokenIn);
	const { operation, swaps, terms } = await buildSwaps(ctx, [{ ...pair, amountIn }], settings);
	return {
		action: "swap",
		...operation,
		details: { ...swaps[0], ...terms },
		done: "Swap confirmed",
	};
}

const MAX_PAIRS = 3;

/** Two or three swaps in one transaction: all of them happen, or none does. */
export async function prepareMultiSwap(
	ctx: WalletContext,
	{ swaps: input, ...options }: { swaps: readonly SwapPair[] } & SwapOptions
): Promise<Operation> {
	if (input.length < 2 || input.length > MAX_PAIRS) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`A multi-swap takes 2 or ${MAX_PAIRS} pairs, not ${input.length}.`
		);
	}
	const settings = parseSwapOptions(options);
	const pairs = input.map((pair) => ({
		...resolvePair(pair, ctx.chainId),
		amount: pair.amount,
	}));
	const trades = await Promise.all(
		pairs.map(async ({ amount, tokenIn, tokenOut }) => {
			const amounts = pairs.filter((pair) => pair.tokenIn === tokenIn).map((p) => p.amount);
			return { tokenIn, tokenOut, amountIn: await parseShare(ctx, amount, amounts, tokenIn) };
		})
	);
	const { operation, swaps, terms } = await buildSwaps(ctx, trades, settings);
	return {
		action: "multi-swap",
		...operation,
		details: { swaps, ...terms },
		done: "Swaps confirmed",
	};
}

/** One of several amounts of the same token that have to fit the balance together. */
async function parseShare(
	ctx: WalletContext,
	amount: string,
	all: readonly string[],
	token: Token
): Promise<Amount> {
	if (all.length === 1) return parseSpend(ctx, amount, token);
	const total = all
		.map((input) => parseAmount(input, token))
		.reduce((sum, share) => sum.add(share));
	await parseSpend(ctx, total.toUnit(), token);
	return parseAmount(amount, token);
}

/** Reads the pairs of a multi-swap, such as "100 USDC>ETH, 50 USDC>STRK". */
export function parseSwapPairs(input: string): SwapPair[] {
	return input.split(",").map((part) => {
		const match = /^\s*(\S+)\s+([^\s>]+)\s*>\s*([^\s>]+)\s*$/.exec(part);
		if (!match) {
			throw new StarkfiError(
				ErrorCode.INVALID_INPUT,
				`Invalid pair "${part.trim()}". Write pairs as "100 USDC>ETH, 50 USDC>STRK".`
			);
		}
		const [, amount = "", from = "", to = ""] = match;
		return { amount, from, to };
	});
}

export function parseSwapOptions({ maxPriceImpact, ...options }: SwapOptions): SwapSettings {
	return {
		...parseQuoteOptions(options),
		maxPriceImpact: parseMaxPriceImpact(maxPriceImpact),
	};
}

/** Quotes the trades and puts their calls into one transaction. */
export async function buildSwaps(
	ctx: WalletContext,
	trades: readonly Trade[],
	{ provider, slippageBps, maxPriceImpact }: SwapSettings
) {
	const requests = trades.map((trade) => ({ ...trade, slippageBps }));
	const { quotes, calls, failures } = await quoteForExecution(ctx, requests, provider);
	// Test tokens have no value to lose.
	if (ctx.chainId.isMainnet()) {
		const inBatch = ctx.changed !== undefined;
		const askedAll = provider === "auto";
		for (const quote of quotes) {
			assertPriceImpact(quote, maxPriceImpact, { inBatch, askedAll });
		}
	}
	const note = priceNote(quotes);
	return {
		operation: {
			builder: ctx.wallet.tx().add(...calls),
			spends: quotes.map(({ tokenIn, amountIn }) => ({ token: tokenIn, amount: amountIn })),
			receives: quotes.map(({ tokenOut, minReceived }) => ({
				token: tokenOut,
				amount: minReceived,
			})),
			...(note ? { note } : {}),
		},
		/** One entry per trade for the operation's details. */
		swaps: quotes.map((quote) => ({
			amountIn: formatAmount(quote.amountIn),
			expectedAmountOut: formatAmount(quote.amountOut),
			minReceived: formatAmount(quote.minReceived),
			priceImpactPercent:
				quote.priceImpactPercent === null ? null : roundPercent(quote.priceImpactPercent),
			provider: quote.provider,
		})),
		/** Details that apply to all trades. */
		terms: {
			slippagePercent: Number(slippageBps) / 100,
			...(failures.length > 0 ? { failedProviders: failures } : {}),
		},
	};
}
