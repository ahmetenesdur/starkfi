import { Amount, type ChainId, type Token } from "starkzap";
import { usdValue } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { requireUsdPrices } from "../price/price.js";
import { roundPercent } from "../swap/price-impact.js";
import { buildSwaps, parseSwapOptions, type SwapOptions, type Trade } from "../swap/swap.js";
import { feeReserve, getBalances } from "../tokens/balances.js";
import { listTokens, resolveToken } from "../tokens/tokens.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";

/** Smaller differences from the target are not worth a swap. */
const MIN_TRADE_USD = 1;

/** A token that the wallet holds, or should hold. */
export interface RebalancePosition {
	token: Token;
	/** Base units in the wallet. */
	balance: bigint;
	/** Base units that have to stay there to pay network fees. */
	reserve: bigint;
	priceUsd: number;
	targetPercent: number;
}

export interface RebalancePlan {
	totalUsd: number;
	allocation: { token: Token; currentPercent: number; targetPercent: number }[];
	/** Empty when the wallet matches the target. */
	trades: Trade[];
}

/** Swaps the tokens of the wallet, in one transaction, until each has its target share of the value. */
export async function prepareRebalance(
	ctx: WalletContext,
	{ target, ...options }: { target: string } & SwapOptions
): Promise<Operation> {
	const settings = parseSwapOptions(options);
	const targets = parseTargetAllocation(target, ctx.chainId);

	const { amounts, unavailable } = await getBalances(ctx);
	if (unavailable.length > 0) {
		throw new StarkfiError(
			ErrorCode.REBALANCE_FAILED,
			`The balance of ${unavailable.map(({ symbol }) => symbol).join(", ")} could not be read, ` +
				"and without it every share would be wrong. Nothing was sent; try again."
		);
	}
	const balanceOf = ({ address }: Token): bigint => amounts.get(address)?.toBase() ?? 0n;
	const held = listTokens(ctx.chainId).filter((token) => balanceOf(token) > 0n);
	if (held.length === 0) {
		throw new StarkfiError(ErrorCode.REBALANCE_FAILED, "The wallet holds no tokens to swap.");
	}

	const tokens = [...new Set([...targets.keys(), ...held])];
	const prices = await requireUsdPrices(tokens, ctx.chainId);
	// The reserve is meant for one swap. Here each token but one can take a swap of its own,
	// and all of them add to the network fee.
	const mostSwaps = BigInt(tokens.length - 1);
	const plan = planRebalance(
		await Promise.all(
			tokens.map(async (token) => ({
				token,
				balance: balanceOf(token),
				reserve: mostSwaps * (await feeReserve(ctx, token)),
				priceUsd: prices.get(token.address)!,
				targetPercent: targets.get(token) ?? 0,
			}))
		)
	);
	if (plan.trades.length === 0) {
		throw new StarkfiError(
			ErrorCode.REBALANCE_FAILED,
			`Nothing to swap: every token is within $${MIN_TRADE_USD} of its target, apart from what is kept for network fees.`
		);
	}

	const { operation, swaps, terms } = await buildSwaps(ctx, plan.trades, settings);
	return {
		action: "rebalance",
		...operation,
		details: {
			portfolioUsd: Math.round(plan.totalUsd * 100) / 100,
			allocation: plan.allocation.map(({ token, currentPercent, targetPercent }) => ({
				token: token.symbol,
				currentPercent: roundPercent(currentPercent),
				targetPercent,
			})),
			swaps,
			...terms,
		},
		done: "Rebalance confirmed",
	};
}

/** Reads a target such as "50 ETH, 30 USDC, 20 STRK": the share of each token in percent. */
export function parseTargetAllocation(input: string, chainId: ChainId): Map<Token, number> {
	const targets = new Map<Token, number>();
	for (const part of input.split(",")) {
		const [, percent, symbol] = /^\s*(\d+(?:\.\d+)?)\s*%?\s+(\S+)\s*$/.exec(part) ?? [];
		if (percent === undefined || symbol === undefined) {
			throw new StarkfiError(
				ErrorCode.INVALID_ALLOCATION,
				`Invalid target "${part.trim()}". Write the target as "50 ETH, 30 USDC, 20 STRK".`
			);
		}
		const token = resolveToken(symbol, chainId);
		if (targets.has(token)) {
			throw new StarkfiError(
				ErrorCode.INVALID_ALLOCATION,
				`The target names ${token.symbol} twice.`
			);
		}
		targets.set(token, Number(percent));
	}
	const total = targets.values().reduce((sum, percent) => sum + percent, 0);
	// The margin is for floating point: 33.3 + 33.3 + 33.4 is not exactly 100.
	if (Math.abs(total - 100) > 1e-9) {
		throw new StarkfiError(
			ErrorCode.INVALID_ALLOCATION,
			`The target adds up to ${Number(total.toFixed(6))}%, not 100%.`
		);
	}
	return targets;
}

/**
 * Works out what to sell for what. USD values only decide the proportions: each amount
 * is a share of a balance in base units, so no trade can exceed what the wallet holds.
 */
export function planRebalance(positions: readonly RebalancePosition[]): RebalancePlan {
	const valued = positions.map((position) => ({
		...position,
		usd: usdValue(position.balance, position.token, position.priceUsd),
	}));
	const totalUsd = valued.reduce((sum, { usd }) => sum + usd, 0);

	const sales: { token: Token; base: bigint; usd: number }[] = [];
	const purchases: { token: Token; usd: number }[] = [];
	for (const { token, balance, reserve, priceUsd, targetPercent, usd } of valued) {
		const missing = (totalUsd * targetPercent) / 100 - usd;
		if (missing >= MIN_TRADE_USD) purchases.push({ token, usd: missing });
		if (missing > -MIN_TRADE_USD) continue;

		const excess = targetPercent === 0 ? balance : portion(balance, -missing / usd);
		const free = balance - reserve;
		const base = excess < free ? excess : free;
		const value = usdValue(base, token, priceUsd);
		if (value >= MIN_TRADE_USD) sales.push({ token, base, usd: value });
	}

	// Matching the largest first needs the fewest swaps.
	sales.sort((a, b) => b.usd - a.usd);
	purchases.sort((a, b) => b.usd - a.usd);
	const trades: Trade[] = [];
	for (const purchase of purchases) {
		while (purchase.usd >= MIN_TRADE_USD) {
			const [sale] = sales;
			if (!sale) break;
			const usd = Math.min(sale.usd, purchase.usd);
			// A rest too small for a swap of its own goes along with this one.
			const last = sale.usd - usd < MIN_TRADE_USD;
			const base = last ? sale.base : portion(sale.base, usd / sale.usd);
			trades.push({
				tokenIn: sale.token,
				tokenOut: purchase.token,
				amountIn: Amount.fromRaw(base, sale.token),
			});
			sale.base -= base;
			sale.usd -= usd;
			purchase.usd -= usd;
			if (last) sales.shift();
		}
	}

	return {
		totalUsd,
		allocation: valued.map(({ token, usd, targetPercent }) => ({
			token,
			currentPercent: (usd / totalUsd) * 100,
			targetPercent,
		})),
		trades,
	};
}

const PRECISION = 1_000_000_000_000;

/** A fraction between 0 and 1 of an amount in base units, rounded down. */
function portion(base: bigint, fraction: number): bigint {
	return (base * BigInt(Math.floor(fraction * PRECISION))) / BigInt(PRECISION);
}
