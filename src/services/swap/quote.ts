import { Amount, type Call, type ChainId, type Token } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { parseChoice, parseSlippage } from "../../lib/validation.js";
import { parseAmount } from "../tokens/amount.js";
import { resolveToken } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import {
	DEFAULT_MAX_PRICE_IMPACT,
	getTradePrices,
	judgeTrade,
	priceNote,
	roundPercent,
	type Judgement,
	type TradePrices,
} from "./price-impact.js";
import {
	estimateSwap,
	leastOutput,
	offerSwap,
	SWAP_PROVIDERS,
	type SwapEstimate,
	type SwapProviderId,
	type SwapRequest,
} from "./providers.js";
import { settleSwaps } from "./trial.js";

/** "auto" asks every provider and takes the best one. */
export type ProviderChoice = SwapProviderId | "auto";

/** Tokens by symbol or address, and the amount to sell. */
export interface SwapPair {
	amount: string;
	from: string;
	to: string;
}

export interface QuoteOptions {
	/** "auto" by default. */
	provider?: string;
	/** Percent the output may fall short of the quote, 1 by default. */
	slippage?: string | number;
}

/** QuoteOptions with validated values. */
export interface QuoteSettings {
	provider: ProviderChoice;
	slippageBps: bigint;
}

export interface SwapQuote extends Judgement {
	provider: SwapProviderId;
	tokenIn: Token;
	tokenOut: Token;
	amountIn: Amount;
	/** What the swap should deliver, after the provider's fees. */
	amountOut: Amount;
	/** Least it may deliver: the expected output less the slippage tolerance. */
	minReceived: Amount;
}

/** Everything that was offered for one swap. */
export interface SwapQuotes {
	/** Best first. */
	quotes: [SwapQuote, ...SwapQuote[]];
	/** Why the other providers gave no quote. */
	failures: string[];
	slippagePercent: number;
}

/** Quotes for one swap. Needs no wallet. */
export async function getSwapQuotes(
	ctx: WalletContext,
	{ provider, slippage, ...pair }: SwapPair & QuoteOptions
): Promise<SwapQuotes> {
	const settings = parseQuoteOptions({ provider, slippage });
	const request = parseRequest(pair, settings, ctx.chainId);
	return estimate(ctx, request, settings.provider, getTradePrices([request], ctx.chainId));
}

/** Quotes for several swaps, each on its own. Needs no wallet. */
export async function getMultiSwapQuotes(
	ctx: WalletContext,
	{ swaps, ...options }: { swaps: readonly SwapPair[] } & QuoteOptions
): Promise<SwapQuotes[]> {
	const settings = parseQuoteOptions(options);
	const requests = swaps.map((pair) => parseRequest(pair, settings, ctx.chainId));
	const prices = getTradePrices(requests, ctx.chainId);
	return Promise.all(
		requests.map((request) => estimate(ctx, request, settings.provider, prices))
	);
}

/** Swaps for the connected account, to be made in one transaction. */
export interface ExecutableSwaps {
	/** One per request, in the same order. */
	quotes: SwapQuote[];
	calls: Call[];
	/** Why other providers gave no usable offer. */
	failures: string[];
}

export async function quoteForExecution(
	ctx: WalletContext,
	requests: readonly SwapRequest[],
	provider: ProviderChoice
): Promise<ExecutableSwaps> {
	const [prices, open] = await Promise.all([
		getTradePrices(requests, ctx.chainId),
		Promise.all(
			requests.map(async (request) => {
				const { answers, failures } = await askProviders(provider, request, (id) =>
					offerSwap(id, ctx, request)
				);
				return { request, offers: answers, failures };
			})
		),
	]);
	// The swap that moves the market least goes first. After a large one, the route of a small
	// one can be drained; the other way around the difference is negligible.
	const impactOf = ({ request, offers: [best] }: (typeof open)[number]) =>
		toQuote(request, best, prices).priceImpactPercent ?? Infinity;
	const { settled, failures } = await settleSwaps(
		ctx,
		open.toSorted((a, b) => impactOf(a) - impactOf(b))
	);
	return {
		quotes: settled
			.toSorted((a, b) => requests.indexOf(a.request) - requests.indexOf(b.request))
			.map(({ request, offer }) => toQuote(request, offer, prices)),
		calls: settled.flatMap(({ request, offer }) =>
			offer.build(leastOutput(offer.amountOut, request.slippageBps))
		),
		failures: [...new Set([...open.flatMap((swap) => swap.failures), ...failures])],
	};
}

export function parseQuoteOptions({ provider = "auto", slippage }: QuoteOptions): QuoteSettings {
	return {
		provider: parseChoice(provider, [...SWAP_PROVIDERS, "auto"], "provider"),
		// Never more than the user allows; the margin makes up for 0.29 * 100 being 28.999...
		slippageBps: BigInt(Math.floor(parseSlippage(slippage) * 100 + 1e-6)),
	};
}

export function resolvePair(
	{ from, to }: Pick<SwapPair, "from" | "to">,
	chainId: ChainId
): Pick<SwapRequest, "tokenIn" | "tokenOut"> {
	const tokenIn = resolveToken(from, chainId);
	const tokenOut = resolveToken(to, chainId);
	if (tokenIn === tokenOut) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Cannot swap ${tokenIn.symbol} for itself. Choose two different tokens.`
		);
	}
	return { tokenIn, tokenOut };
}

function parseRequest(
	pair: SwapPair,
	{ slippageBps }: QuoteSettings,
	chainId: ChainId
): SwapRequest {
	const tokens = resolvePair(pair, chainId);
	return { ...tokens, amountIn: parseAmount(pair.amount, tokens.tokenIn), slippageBps };
}

async function estimate(
	ctx: WalletContext,
	request: SwapRequest,
	choice: ProviderChoice,
	prices: Promise<TradePrices>
): Promise<SwapQuotes> {
	const { answers, failures } = await askProviders(choice, request, (provider) =>
		estimateSwap(provider, ctx, request)
	);
	const known = await prices;
	const [best, ...others] = answers;
	return {
		quotes: [
			toQuote(request, best, known),
			...others.map((answer) => toQuote(request, answer, known)),
		],
		failures,
		slippagePercent: Number(request.slippageBps) / 100,
	};
}

function toQuote(
	{ slippageBps, ...swap }: SwapRequest,
	{ provider, amountOut: base }: SwapEstimate,
	prices: TradePrices
): SwapQuote {
	const { tokenIn, tokenOut, amountIn } = swap;
	const amountOut = Amount.fromRaw(base, tokenOut);
	return {
		provider,
		...swap,
		amountOut,
		minReceived: Amount.fromRaw(leastOutput(base, slippageBps), tokenOut),
		...judgeTrade(
			{ token: tokenIn, amount: amountIn },
			{ token: tokenOut, amount: amountOut },
			prices
		),
	};
}

/** The answer of the chosen provider, or with "auto" those of all that have one, best first. */
async function askProviders<Answer extends SwapEstimate>(
	choice: ProviderChoice,
	{ amountIn, tokenOut }: SwapRequest,
	ask: (provider: SwapProviderId) => Promise<Answer>
): Promise<{ answers: [Answer, ...Answer[]]; failures: string[] }> {
	if (choice !== "auto") {
		try {
			return { answers: [await ask(choice)], failures: [] };
		} catch (error) {
			if (!(error instanceof StarkfiError) || error.code === ErrorCode.UNSAFE_TRANSACTION) {
				throw error;
			}
			throw new StarkfiError(
				error.code,
				`${error.message} Try the provider "auto", which asks all of them.`,
				error.details,
				{ cause: error }
			);
		}
	}

	const results = await Promise.allSettled(SWAP_PROVIDERS.map(ask));
	const failures = results.flatMap((result) =>
		result.status === "rejected" ? explainError(result.reason) : []
	);
	const [best, ...others] = results
		.flatMap((result) => (result.status === "fulfilled" ? result.value : []))
		// The tolerance is the same for all, so the best output has the best minimum too.
		.sort((a, b) => (a.amountOut < b.amountOut ? 1 : -1));
	if (!best) {
		throw new StarkfiError(
			ErrorCode.ALL_PROVIDERS_FAILED,
			`No provider can swap ${formatAmount(amountIn)} to ${tokenOut.symbol}. ${failures.join(" ")}`,
			{ failedProviders: failures }
		);
	}
	return { answers: [best, ...others], failures };
}

/** The JSON form of quotes, the same in the CLI and the MCP server. */
export function presentSwapQuotes({ quotes, failures, slippagePercent }: SwapQuotes) {
	const [best] = quotes;
	const refused = (best.priceImpactPercent ?? 0) >= DEFAULT_MAX_PRICE_IMPACT;
	const notes = [
		priceNote([best]),
		refused &&
			`Swaps are refused from ${DEFAULT_MAX_PRICE_IMPACT}% on unless you raise the maximum price impact.`,
	].filter(Boolean);
	return {
		amountIn: best.amountIn.toUnit(),
		tokenIn: best.tokenIn.symbol,
		tokenOut: best.tokenOut.symbol,
		bestProvider: best.provider,
		quotes: quotes.map(({ provider, amountOut, minReceived, priceImpactPercent }) => ({
			provider,
			amountOut: amountOut.toUnit(),
			minReceived: minReceived.toUnit(),
			priceImpactPercent:
				priceImpactPercent === null ? null : roundPercent(priceImpactPercent),
		})),
		slippagePercent,
		...(failures.length > 0 ? { failedProviders: failures } : {}),
		...(notes.length > 0 ? { note: notes.join(" ") } : {}),
	};
}
