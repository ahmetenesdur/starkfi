import { Amount, type TxBuilder } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseChoice, parseNumber } from "../../lib/validation.js";
import { parseSpend } from "../tokens/balances.js";
import { resolveToken } from "../tokens/tokens.js";
import type { Operation, TokenAmount } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { DEFAULT_WARNING_THRESHOLD, presentHealth } from "./health.js";
import {
	assertAboveMinimum,
	buildRepayment,
	compareHealth,
	openPair,
	pairName,
	parseRepayment,
	type LendingPair,
} from "./pair.js";
import { requireVerifiedPool, resolveLendingPool } from "./pools.js";
import {
	addCollateralAmountForTarget,
	fixedHealthFactor,
	repayAmountForTarget,
	toFixedHealthFactor,
	valuePosition,
	type PositionValues,
} from "./rebalance-math.js";

const STRATEGIES = ["auto", "repay", "add-collateral"] as const;

interface Adjustment {
	kind: Exclude<(typeof STRATEGIES)[number], "auto">;
	amount: Amount;
	builder: TxBuilder;
	spends: TokenAmount[];
	after: PositionValues;
}

/**
 * Brings a position back to a health factor with the least that is needed: a repayment,
 * more collateral, or ("auto") the first of the two that the wallet can pay for.
 */
export async function prepareLendAuto(
	ctx: WalletContext,
	input: {
		pool: string;
		collateralToken: string;
		borrowToken: string;
		strategy?: string;
		targetHealthFactor?: string | number;
	}
): Promise<Operation> {
	const strategy = parseChoice(input.strategy ?? "auto", STRATEGIES, "strategy");
	const target = parseNumber(
		input.targetHealthFactor ?? DEFAULT_WARNING_THRESHOLD,
		"target health factor",
		{ min: 1.01 }
	);
	const collateralToken = resolveToken(input.collateralToken, ctx.chainId);
	const debtToken = resolveToken(input.borrowToken, ctx.chainId);
	const pool = await resolveLendingPool(ctx, input.pool);
	const pair = await openPair(ctx, pool, collateralToken, debtToken);
	const { state } = pair;

	const current = fixedHealthFactor(state);
	if (current === null) {
		throw new StarkfiError(
			ErrorCode.REBALANCE_FAILED,
			`Nothing to rebalance: the account owes no ${debtToken.symbol} against ${collateralToken.symbol} in ${pool.name}.`
		);
	}
	if (current >= toFixedHealthFactor(target)) {
		throw new StarkfiError(
			ErrorCode.REBALANCE_FAILED,
			`Nothing to rebalance: the ${pairName(pair)} position in ${pool.name} has a health factor of ${presentHealth(state).healthFactor}, and the target is ${target}.`
		);
	}

	const { kind, amount, builder, spends, after } = await (strategy === "repay"
		? repay(ctx, pair, target)
		: strategy === "add-collateral"
			? addCollateral(ctx, pair, target)
			: firstPossible(ctx, pair, target));
	const { details, warning } = compareHealth(state, after);
	return {
		action: "lend-auto",
		builder,
		spends,
		details: {
			adjustment: kind,
			amount: formatAmount(amount),
			pool: pool.name,
			poolAddress: pool.id,
			targetHealthFactor: target,
			...details,
		},
		done: "Position rebalanced",
		...(warning ? { note: warning } : {}),
	};
}

async function repay(ctx: WalletContext, pair: LendingPair, target: number): Promise<Adjustment> {
	const { debtToken, state } = pair;
	const needed = Amount.fromRaw(repayAmountForTarget(state, target), debtToken);
	const repayment = await parseRepayment(ctx, pair, needed.toUnit());
	const { repaid, offered } = repayment;
	const after = valuePosition(state, state.collateralAmount, state.debtAmount - repaid.toBase());
	assertAboveMinimum(pair, after, "Repay everything instead, or add collateral.");
	return {
		kind: "repay",
		amount: repaid,
		builder: buildRepayment(ctx, pair, repayment),
		spends: [{ token: debtToken, amount: offered }],
		after,
	};
}

async function addCollateral(
	ctx: WalletContext,
	pair: LendingPair,
	target: number
): Promise<Adjustment> {
	const { pool, collateralToken, debtToken, state } = pair;
	await requireVerifiedPool(ctx, pool);
	const needed = Amount.fromRaw(addCollateralAmountForTarget(state, target), collateralToken);
	const amount = await parseSpend(ctx, needed.toUnit(), collateralToken);
	return {
		kind: "add-collateral",
		amount,
		// Vesu has one call for both sides of a position; borrowing nothing only adds collateral.
		builder: ctx.wallet.tx().lendBorrow({
			collateralToken,
			debtToken,
			amount: Amount.fromRaw(0n, debtToken),
			collateralAmount: amount,
			poolAddress: pool.id,
		}),
		spends: [{ token: collateralToken, amount }],
		after: valuePosition(state, state.collateralAmount + amount.toBase(), state.debtAmount),
	};
}

/** Reasons that rule out one way of rebalancing, but not the other. */
const RULED_OUT: ReadonlySet<ErrorCode> = new Set([
	ErrorCode.INSUFFICIENT_BALANCE,
	ErrorCode.LENDING_FAILED,
	ErrorCode.REBALANCE_FAILED,
	ErrorCode.UNSAFE_TRANSACTION,
]);

async function firstPossible(
	ctx: WalletContext,
	pair: LendingPair,
	target: number
): Promise<Adjustment> {
	const problems: string[] = [];
	for (const adjust of [repay, addCollateral]) {
		try {
			return await adjust(ctx, pair, target);
		} catch (error) {
			if (!(error instanceof StarkfiError && RULED_OUT.has(error.code))) throw error;
			problems.push(error.message);
		}
	}
	throw new StarkfiError(
		ErrorCode.INSUFFICIENT_BALANCE,
		`The ${pairName(pair)} position in ${pair.pool.name} cannot be brought to a health factor of ${target}. Repaying: ${problems[0]} Adding collateral: ${problems[1]}`
	);
}
