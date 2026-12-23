import type { Amount } from "starkzap";
import { parseAmount } from "../tokens/amount.js";
import { resolveToken } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import type { LendingPoolRef } from "./contracts.js";
import { classifyRisk, presentHealth } from "./health.js";
import { openPair, pairName } from "./pair.js";
import { resolveLendingPool } from "./pools.js";
import { valuePosition, type PositionValues } from "./rebalance-math.js";

export const LENDING_QUOTE_ACTIONS = ["borrow", "repay", "deposit", "withdraw"] as const;
export type LendingQuoteAction = (typeof LENDING_QUOTE_ACTIONS)[number];

export interface LendingHealthQuote {
	pool: LendingPoolRef;
	pair: string;
	action: LendingQuoteAction;
	amount: Amount;
	current: PositionValues;
	projected: PositionValues;
}

/**
 * What one change would do to the health of a position, at the pool's current prices.
 * "deposit" and "withdraw" are about the position's collateral, not about supplied tokens.
 */
export async function quoteLendingHealth(
	ctx: WalletContext,
	input: {
		pool: string;
		collateralToken: string;
		borrowToken: string;
		action: LendingQuoteAction;
		amount: string;
	}
): Promise<LendingHealthQuote> {
	const { action } = input;
	const collateralToken = resolveToken(input.collateralToken, ctx.chainId);
	const debtToken = resolveToken(input.borrowToken, ctx.chainId);
	const changesDebt = action === "borrow" || action === "repay";
	const amount = parseAmount(input.amount, changesDebt ? debtToken : collateralToken);
	const pool = await resolveLendingPool(ctx, input.pool);
	const pair = await openPair(ctx, pool, collateralToken, debtToken);

	const { state } = pair;
	const adds = action === "borrow" || action === "deposit";
	// Vesu takes no more than the debt and pays out no more than the collateral.
	const change = (before: bigint) => {
		const result = adds ? before + amount.toBase() : before - amount.toBase();
		return result > 0n ? result : 0n;
	};
	return {
		pool,
		pair: pairName(pair),
		action,
		amount,
		current: state,
		projected: valuePosition(
			state,
			changesDebt ? state.collateralAmount : change(state.collateralAmount),
			changesDebt ? change(state.debtAmount) : state.debtAmount
		),
	};
}

export function presentLendingQuote(quote: LendingHealthQuote) {
	const side = (values: PositionValues) => {
		const { healthFactor, ltvPercent } = presentHealth(values);
		return { healthFactor, ltvPercent, riskLevel: classifyRisk(healthFactor) };
	};
	return {
		pool: quote.pool.name,
		poolAddress: quote.pool.id,
		pair: quote.pair,
		action: quote.action,
		amount: quote.amount.toUnit(),
		token: quote.amount.getSymbol(),
		maxLtvPercent: presentHealth(quote.current).maxLtvPercent,
		current: side(quote.current),
		projected: side(quote.projected),
	};
}
