import { CallData } from "starknet";
import {
	fromAddress,
	getEkuboPreset,
	type Address,
	type Amount,
	type Call,
	type Token,
} from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { answerInTime } from "../../lib/http.js";
import type { Network } from "../../lib/types.js";
import { sameAddress } from "../../lib/validation.js";
import { FIBROUS_ROUTER, fetchFibrousQuote, fetchFibrousSwap } from "../fibrous/api.js";
import type { WalletContext } from "../wallet/context.js";

export const SWAP_PROVIDERS = ["fibrous", "avnu", "ekubo"] as const;
export type SwapProviderId = (typeof SWAP_PROVIDERS)[number];

export const SWAP_PROVIDER_NAMES: Record<SwapProviderId, string> = {
	fibrous: "Fibrous",
	avnu: "AVNU",
	ekubo: "Ekubo",
};

/** One swap, with validated values. */
export interface SwapRequest {
	tokenIn: Token;
	tokenOut: Token;
	amountIn: Amount;
	/** How far the output may fall short of the quote. */
	slippageBps: bigint;
}

export interface SwapEstimate {
	provider: SwapProviderId;
	/** Expected output in base units, after the provider's fees. */
	amountOut: bigint;
}

/** An estimate that the connected account can execute. */
export interface SwapOffer extends SwapEstimate {
	/** Calls that make the swap, and fail if it would return less than `minReceived` base units. */
	build: (minReceived: bigint) => Call[];
}

/** Least output the user accepts when `expected` is quoted. */
export function leastOutput(expected: bigint, slippageBps: bigint): bigint {
	return (expected * (10_000n - slippageBps)) / 10_000n;
}

/** What a provider would return. No account is involved. */
export function estimateSwap(
	provider: SwapProviderId,
	ctx: WalletContext,
	request: SwapRequest
): Promise<SwapEstimate> {
	return answerOf(provider, ctx, request, async () => ({
		provider,
		amountOut:
			provider === "fibrous"
				? await fetchFibrousQuote(request)
				: await quoteWithStarkzap(provider, ctx, request),
	}));
}

/** A swap for the connected account. The provider's calls are checked first; see assertTerms(). */
export function offerSwap(
	provider: SwapProviderId,
	ctx: WalletContext,
	request: SwapRequest
): Promise<SwapOffer> {
	return answerOf(provider, ctx, request, async () => ({
		provider,
		...(await { fibrous: offerFibrous, avnu: offerAvnu, ekubo: offerEkubo }[provider](
			ctx,
			request
		)),
	}));
}

/**
 * The ways the three APIs say that they cannot route a swap. Fibrous answers with
 * HTTP 500 or an empty body, which an outage could cause as well.
 */
const NO_ROUTE =
	/HTTP 500|not JSON|returned no routes\)$|insufficient liquidity|(zero output|output is zero)$/i;

/** Waits for a provider, but not forever, and explains in the user's terms what went wrong. */
async function answerOf<Answer extends SwapEstimate>(
	provider: SwapProviderId,
	{ chainId }: WalletContext,
	{ amountIn, tokenOut, slippageBps }: SwapRequest,
	ask: () => Promise<Answer>
): Promise<Answer> {
	const name = SWAP_PROVIDER_NAMES[provider];
	// Its API would answer with a mainnet route: ETH and STRK have the same address everywhere.
	if (provider === "fibrous" && !chainId.isMainnet()) {
		throw new StarkfiError(ErrorCode.PROVIDER_UNAVAILABLE, `${name} works on mainnet only.`);
	}
	const swap = `${formatAmount(amountIn)} to ${tokenOut.symbol}`;
	try {
		const answer = await answerInTime(name, ask);
		if (leastOutput(answer.amountOut, slippageBps) === 0n) {
			throw new StarkfiError(
				ErrorCode.NO_ROUTE_FOUND,
				`${name} returns nothing for ${swap}: the amount is too small.`
			);
		}
		return answer;
	} catch (error) {
		const text = explainError(error);
		if (NO_ROUTE.test(text)) {
			throw new StarkfiError(
				ErrorCode.NO_ROUTE_FOUND,
				`${name} returned no route for ${swap}.`,
				undefined,
				{ cause: error }
			);
		}
		if (error instanceof StarkfiError) throw error;
		// Starkzap wraps the reason of an AVNU failure: "... (https://<api>: <reason>)".
		const reason = /\(https?:\/\/\S+: (.+)\)$/s.exec(text)?.[1] ?? text;
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`${name} could not quote ${swap}: ${reason.replace(/\.?$/, ".")}`,
			undefined,
			{ cause: error }
		);
	}
}

type Offer = Omit<SwapOffer, "provider">;

/**
 * The API derives the minimum from the output before the router's fee, but the router
 * compares it with what is left after. A tolerance below the fee would always revert, so
 * the calls get StarkFi's own minimum.
 */
async function offerFibrous({ wallet }: WalletContext, request: SwapRequest): Promise<Offer> {
	const { amountOut, calldata } = await fetchFibrousSwap(request, {
		slippagePercent: Number(request.slippageBps) / 100,
		destination: wallet.address,
	});
	const [tokenIn, tokenOut, inLow, inHigh, minLow, minHigh, receiver] = calldata;
	assertTerms("fibrous", request, amountOut, wallet.address, {
		tokenIn,
		tokenOut,
		amountIn: u256(inLow, inHigh),
		minReceived: u256(minLow, minHigh),
		receiver,
	});
	const approval = await wallet
		.tx()
		.approve(request.tokenIn, FIBROUS_ROUTER, request.amountIn)
		.calls();
	return {
		amountOut,
		build: (minReceived) => [
			...approval,
			{
				contractAddress: FIBROUS_ROUTER,
				entrypoint: "swap",
				calldata: withU256(calldata, 4, minReceived),
			},
		],
	};
}

/** AVNU's exchange contract: https://github.com/avnu-labs/avnu-contracts-v2 */
const AVNU_EXCHANGE: Record<Network, Address> = {
	mainnet: fromAddress("0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f"),
	sepolia: fromAddress("0x02c56e8b00dbe2a71e57472685378fc8988bba947e9a99b26a00fade2b4fe7c2"),
};

async function offerAvnu(ctx: WalletContext, request: SwapRequest): Promise<Offer> {
	const { amountOut, calls } = await prepareWithStarkzap("avnu", ctx, request);
	const exchange = AVNU_EXCHANGE[ctx.network];
	const swap = calls.at(-1) ?? refuse("avnu", ["it contains no call"]);
	const args = argumentsOf("avnu", swap, exchange, "multi_route_swap");
	const [tokenIn, inLow, inHigh, tokenOut, , , minLow, minHigh, receiver, integratorFee] = args;
	assertTerms("avnu", request, amountOut, ctx.wallet.address, {
		tokenIn,
		tokenOut,
		amountIn: u256(inLow, inHigh),
		minReceived: u256(minLow, minHigh),
		receiver,
	});
	if (integratorFee !== 0n) refuse("avnu", ["it pays a fee to a third party"]);

	// The API sends an approval too. StarkFi makes its own, for exactly the sold amount.
	const approval = await ctx.wallet
		.tx()
		.approve(request.tokenIn, exchange, request.amountIn)
		.calls();
	return {
		amountOut,
		build: (minReceived) => [
			...approval,
			{ ...swap, calldata: withU256(args, 6, minReceived) },
		],
	};
}

/**
 * Starkzap builds these calls itself and takes only the route from Ekubo: it sends the
 * sold tokens to the router, swaps, and collects at least the minimum and any change.
 */
async function offerEkubo(ctx: WalletContext, request: SwapRequest): Promise<Offer> {
	const { amountOut, calls } = await prepareWithStarkzap("ekubo", ctx, request);
	const router = getEkuboPreset(ctx.chainId).extensionRouter;
	const [transfer, swap, collect, change, ...others] = calls;
	if (!transfer || !swap || !collect || !change || others.length > 0) {
		refuse("ekubo", ["it does not consist of the expected calls"]);
	}
	const sent = argumentsOf("ekubo", transfer, request.tokenIn.address, "transfer");
	const collected = argumentsOf("ekubo", collect, router, "clear_minimum");
	const [recipient, inLow, inHigh] = sent;
	const [tokenOut, minLow, minHigh] = collected;
	assertTerms("ekubo", request, amountOut, ctx.wallet.address, {
		tokenIn: BigInt(request.tokenIn.address),
		tokenOut,
		amountIn: u256(inLow, inHigh),
		minReceived: u256(minLow, minHigh),
		// clear_minimum pays its caller, which is the account.
		receiver: BigInt(ctx.wallet.address),
	});
	if (
		recipient !== BigInt(router) ||
		![swap, change].every(({ contractAddress }) => sameAddress(contractAddress, router))
	) {
		refuse("ekubo", ["it calls contracts other than the router"]);
	}
	return {
		amountOut,
		build: (minReceived) => [
			transfer,
			swap,
			{ ...collect, calldata: withU256(collected, 1, minReceived) },
			change,
		],
	};
}

async function quoteWithStarkzap(
	provider: "avnu" | "ekubo",
	{ wallet, chainId }: WalletContext,
	request: SwapRequest
): Promise<bigint> {
	const source = wallet.getSwapProvider(provider);
	const { amountOutBase } = await retryDropped(() => source.getQuote({ ...request, chainId }));
	return amountOutBase;
}

async function prepareWithStarkzap(
	provider: "avnu" | "ekubo",
	{ wallet, chainId }: WalletContext,
	request: SwapRequest
): Promise<{ amountOut: bigint; calls: Call[] }> {
	const source = wallet.getSwapProvider(provider);
	const { quote, calls } = await retryDropped(() =>
		source.prepareSwap({ ...request, chainId, takerAddress: wallet.address })
	);
	return { amountOut: quote.amountOutBase, calls };
}

/** Starkzap asks an API only once. Like fetchJson(), this gives a dropped connection another chance. */
async function retryDropped<T>(ask: () => Promise<T>): Promise<T> {
	try {
		return await ask();
	} catch (error) {
		if (!explainError(error).includes("fetch failed")) throw error;
		return ask();
	}
}

const MAX_U128 = (1n << 128n) - 1n;

const u256 = (low = 0n, high = 0n): bigint => low + (high << 128n);

/** Calldata with the u256 at `index` replaced. */
function withU256(args: bigint[], index: number, value: bigint): string[] {
	return args
		.with(index, value & MAX_U128)
		.with(index + 1, value >> 128n)
		.map(String);
}

/** The arguments that decide what the user pays and gets. The rest of a swap is its route. */
interface SwapTerms {
	tokenIn: bigint | undefined;
	tokenOut: bigint | undefined;
	amountIn: bigint;
	minReceived: bigint;
	receiver: bigint | undefined;
}

/**
 * Compares the calls of a provider with the request. The routers enforce these terms,
 * so whatever route a faulty or compromised API sends, the swap either delivers what
 * the user agreed to or fails.
 */
function assertTerms(
	provider: SwapProviderId,
	{ tokenIn, tokenOut, amountIn, slippageBps }: SwapRequest,
	amountOut: bigint,
	account: Address,
	terms: SwapTerms
): void {
	const problems = [
		terms.tokenIn !== BigInt(tokenIn.address) && `it does not sell ${tokenIn.symbol}`,
		terms.tokenOut !== BigInt(tokenOut.address) && `it does not buy ${tokenOut.symbol}`,
		terms.amountIn !== amountIn.toBase() && `it does not sell ${formatAmount(amountIn)}`,
		terms.minReceived < leastOutput(amountOut, slippageBps) &&
			"it accepts less than your slippage tolerance allows",
		terms.receiver !== BigInt(account) && "it pays another account",
	].filter((problem) => problem !== false);
	if (problems.length > 0) refuse(provider, problems);
}

/** The arguments of a call, once it is the one StarkFi expects. */
function argumentsOf(
	provider: SwapProviderId,
	call: Call,
	contract: Address,
	entrypoint: string
): bigint[] {
	if (!sameAddress(call.contractAddress, contract) || call.entrypoint !== entrypoint) {
		refuse(provider, [
			`it calls "${call.entrypoint}" of ${call.contractAddress} instead of "${entrypoint}" of ${contract}`,
		]);
	}
	return CallData.compile(call.calldata ?? []).map(BigInt);
}

function refuse(provider: SwapProviderId, problems: string[]): never {
	throw new StarkfiError(
		ErrorCode.UNSAFE_TRANSACTION,
		`Refusing the transaction from ${SWAP_PROVIDER_NAMES[provider]}, because it is not the swap you asked for: ${problems.join("; ")}. Nothing was sent. Use another provider.`,
		{ provider, problems }
	);
}
