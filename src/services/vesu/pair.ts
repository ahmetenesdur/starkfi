import { Amount, type Token, type TxBuilder } from "starkzap";
import { formatAmount, formatUnits, formatUsd } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { sameAddress } from "../../lib/validation.js";
import { isMax, parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import type { WalletContext } from "../wallet/context.js";
import { readPair, type LendingPoolRef, type PairState } from "./contracts.js";
import { DEFAULT_WARNING_THRESHOLD, describeMargin, presentHealth } from "./health.js";
import { requireVToken } from "./pools.js";
import { ceilDiv, type PositionValues } from "./rebalance-math.js";

/** A collateral/debt pair the account wants to change. */
export interface LendingPair {
	pool: LendingPoolRef;
	collateralToken: Token;
	debtToken: Token;
	state: PairState;
}

/**
 * Claims a loan, or what is supplied of a token, for one operation of a batch. Operations
 * are checked against the state on chain, so a second change would be judged as if the first
 * did not happen: its health factor, its limits and what "max" stands for would be wrong.
 */
export function claimPosition(
	{ changed }: WalletContext,
	pool: LendingPoolRef,
	token: Token,
	debtToken?: Token
): void {
	const id = [pool.id, token.address, debtToken?.address].join("/");
	if (changed?.has(id)) {
		const position = debtToken
			? `the ${token.symbol}/${debtToken.symbol} loan in ${pool.name}`
			: `the ${token.symbol} supplied to ${pool.name}`;
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`An earlier operation of this batch already changes ${position}. Combine the two into one operation, or send them in separate transactions: in one batch, each would be checked as if the other did not exist.`
		);
	}
	changed?.add(id);
}

/** Reads a pair to change it, and makes sure that the pool is one of Vesu's and accepts changes. */
export async function openPair(
	ctx: WalletContext,
	pool: LendingPoolRef,
	collateralToken: Token,
	debtToken: Token
): Promise<LendingPair> {
	if (sameAddress(collateralToken.address, debtToken.address)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`The collateral and the borrowed token are both ${debtToken.symbol}. Name two different tokens.`
		);
	}
	claimPosition(ctx, pool, collateralToken, debtToken);
	const [state] = await Promise.all([
		readPair(ctx, pool, collateralToken, debtToken),
		requireVToken(ctx, pool, collateralToken),
	]);
	const pair = { pool, collateralToken, debtToken, state };
	if (!state.pricesCurrent) {
		throw new StarkfiError(
			ErrorCode.PRICE_UNAVAILABLE,
			`Vesu's prices for ${pairName(pair)} are out of date, and until they are updated ${pool.name} accepts no change to the position. Try again later.`
		);
	}
	return pair;
}

export const pairName = ({ collateralToken, debtToken }: LendingPair): string =>
	`${collateralToken.symbol}/${debtToken.symbol}`;

/**
 * Head-room on top of the debt and the collateral that were read. Interest accrues until
 * the transaction is included, so the exact amounts would leave a remainder. Vesu takes
 * and pays out no more than what is outstanding (`apply_position_update_to_context` in
 * vesu-v2 `src/common.cairo`), so the head-room itself is never charged. 1% is more than
 * a day of interest even at 300% a year.
 */
const HEADROOM_BPS = 100n;

export const withHeadroom = (amount: bigint): bigint =>
	amount + ceilDiv(amount * HEADROOM_BPS, 10_000n);

export interface Repayment {
	/** How much less the position owes afterwards. */
	repaid: Amount;
	/** How much Vesu may take: a little more than `repaid` when all debt is paid. */
	offered: Amount;
}

export async function parseRepayment(
	ctx: WalletContext,
	pair: LendingPair,
	input: string
): Promise<Repayment> {
	const { pool, collateralToken, debtToken: token, state } = pair;
	const debt = Amount.fromRaw(state.debtAmount, token);
	const amount = isMax(input) ? debt : parseAmount(input, token);
	if (debt.isZero()) {
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`The account owes no ${token.symbol} against ${collateralToken.symbol} in ${pool.name}.`
		);
	}
	if (amount.lt(debt)) {
		const repaid = await parseSpend(ctx, input, token);
		return { repaid, offered: repaid };
	}

	const available = await parseSpend(ctx, "max", token);
	if (available.lt(debt)) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			`Repaying the whole ${pairName(pair)} debt in ${pool.name} takes ${formatAmount(debt)}, and ${formatAmount(available)} can be spent. Repay a part of it instead.`,
			{ token: token.symbol, needed: debt.toUnit(), available: available.toUnit() }
		);
	}
	const most = withHeadroom(state.debtAmount);
	return {
		repaid: debt,
		offered: available.toBase() < most ? available : Amount.fromRaw(most, token),
	};
}

/** The calls of a repayment. With `collateral`, up to that much of it is taken out as well. */
export function buildRepayment(
	ctx: WalletContext,
	{ pool, collateralToken, debtToken }: LendingPair,
	{ repaid, offered }: Repayment,
	collateral?: Amount
): TxBuilder {
	const builder = ctx.wallet.tx().lendRepay({
		collateralToken,
		debtToken,
		amount: offered,
		poolAddress: pool.id,
		...(collateral ? { collateralAmount: collateral, withdrawCollateral: true } : {}),
	});
	// Of the head-room, Vesu takes only the interest of the last minutes. The pool would stay
	// allowed to take the rest at any later time.
	if (offered.gt(repaid)) builder.approve(debtToken, pool.id, Amount.fromRaw(0n, debtToken));
	return builder;
}

/** Refuses a position that Vesu would not keep, because one side is worth too little. */
export function assertAboveMinimum(pair: LendingPair, after: PositionValues, advice: string): void {
	if (after.debtAmount === 0n) return;
	const { pool, collateralToken, debtToken, state } = pair;
	const sides = [
		{
			kind: "collateral",
			amount: Amount.fromRaw(after.collateralAmount, collateralToken),
			value: after.collateralValue,
			minimum: state.collateral.floor,
		},
		{
			kind: "debt",
			amount: Amount.fromRaw(after.debtAmount, debtToken),
			value: after.debtValue,
			minimum: state.debt.floor,
		},
	];
	for (const { kind, amount, value, minimum } of sides) {
		if (value > minimum) continue;
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`The ${pairName(pair)} position in ${pool.name} would have ${formatAmount(amount)} of ${kind}, worth ${toUsd(value)}, but the pool requires more than ${toUsd(minimum)}. ${advice}`
		);
	}
}

/** Fields that show what a change does to the position, and a warning when it is left at risk. */
export function compareHealth(
	before: PositionValues,
	after: PositionValues
): { details: Record<string, unknown>; warning?: string } {
	const health = presentHealth(after);
	const { healthFactor } = health;
	return {
		details: { healthFactorBefore: presentHealth(before).healthFactor, ...health },
		...(healthFactor !== null && healthFactor < DEFAULT_WARNING_THRESHOLD
			? {
					warning: `The health factor will be ${healthFactor}, which is low. ${describeMargin(healthFactor)}`,
				}
			: {}),
	};
}

const toUsd = (value: bigint): string => formatUsd(Number(formatUnits(value, 18)));
