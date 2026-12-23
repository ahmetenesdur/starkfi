import type { Address, Call, Token } from "starkzap";
import { formatAmount, usdValue } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { getUsdPrices } from "../price/price.js";
import { resolveToken } from "../tokens/tokens.js";
import { simulateCalls } from "../tx/simulate.js";
import type { WalletContext } from "../wallet/context.js";
import { SWAP_PROVIDER_NAMES, type SwapOffer, type SwapRequest } from "./providers.js";

/** One swap of a transaction, with everything that is on offer for it. */
export interface OpenSwap {
	request: SwapRequest;
	/** Best estimate first. */
	offers: [SwapOffer, ...SwapOffer[]];
}

export interface SettledSwap {
	request: SwapRequest;
	offer: SwapOffer;
}

/**
 * Settles on one offer per swap by trying them on the current state, after everything that
 * comes before them in the transaction. Estimates are not enough for that. Each is made for an untouched market,
 * while a swap meets the pools as the ones before it left them; and now and then a route
 * fails on chain, however good it looks. The chosen offers state what they really deliver.
 */
export async function settleSwaps(
	ctx: WalletContext,
	swaps: readonly OpenSwap[]
): Promise<{ settled: SettledSwap[]; failures: string[] }> {
	const bestEstimates = {
		settled: swaps.map(({ request, offers: [offer] }) => ({ request, offer })),
		failures: [],
	};
	if (swaps.length === 1 && swaps[0]?.offers.length === 1) return bestEstimates;

	const simulate = (calls: Call[]) =>
		// The tip hardly changes the fee, so no node is asked for the current one.
		simulateCalls({ ...ctx, fees: { mode: "gasfree" } }, calls);
	const calls = [...(ctx.earlier ?? [])];
	let before: ReadonlyMap<bigint, bigint> = new Map();
	if (calls.length > 0) {
		const { revertReason, effects } = await simulate(calls);
		// This batch cannot work. The simulation of the whole tells why.
		if (revertReason !== null) return bestEstimates;
		before = effects.changes;
	}

	const strk = resolveToken("STRK", ctx.chainId);
	// Only the choice depends on the prices; without them the largest output wins.
	const prices = await getUsdPrices(
		[strk, ...swaps.map(({ request }) => request.tokenOut)],
		ctx.chainId
	).catch(() => new Map<Address, number>());
	/** USD the user ends up with. Routes differ in gas so much that it can outweigh the price. */
	const netUsd = (token: Token, amountOut: bigint, fee: bigint): number | null => {
		const price = prices.get(token.address);
		const strkPrice = prices.get(strk.address);
		if (price === undefined || strkPrice === undefined) return null;
		const paid = ctx.fees.mode === "gasfree" ? 0 : usdValue(fee, strk, strkPrice);
		return usdValue(amountOut, token, price) - paid;
	};

	const settled: SettledSwap[] = [];
	const failures: string[] = [];
	for (const { request, offers } of swaps) {
		const token = BigInt(request.tokenOut.address);
		const trials = await Promise.all(
			offers.map(async (offer) => {
				const { revertReason, effects, fee } = await simulate([
					...calls,
					...offer.build(1n),
				]);
				const amountOut = (effects.changes.get(token) ?? 0n) - (before.get(token) ?? 0n);
				return {
					offer: { ...offer, amountOut },
					revertReason,
					after: effects.changes,
					net: netUsd(request.tokenOut, amountOut, fee),
				};
			})
		);

		const failed = trials.flatMap(({ offer, revertReason }) =>
			revertReason === null
				? []
				: `${SWAP_PROVIDER_NAMES[offer.provider]}'s route for ${formatAmount(request.amountIn)} to ${request.tokenOut.symbol} fails: ${revertReason}`
		);
		const [best] = trials
			.filter(({ revertReason }) => revertReason === null)
			.sort((a, b) =>
				a.net !== null && b.net !== null && a.net !== b.net
					? b.net - a.net
					: Number(b.offer.amountOut > a.offer.amountOut) -
						Number(b.offer.amountOut < a.offer.amountOut)
			);
		if (!best) {
			throw new StarkfiError(
				ErrorCode.SIMULATION_FAILED,
				`${failed.join(" ")} Nothing was sent. Try again, or use another amount or provider.`
			);
		}
		failures.push(...failed);
		settled.push({ request, offer: best.offer });
		calls.push(...best.offer.build(1n));
		before = best.after;
	}
	return { settled, failures };
}
