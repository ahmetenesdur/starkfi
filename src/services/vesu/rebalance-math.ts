import { ErrorCode, StarkfiError } from "../../lib/errors.js";

/**
 * Health factor and sizing math for Vesu positions.
 *
 * Health factor is risk-adjusted, and 1.0 is the liquidation boundary:
 *
 *   healthFactor = collateralValue * maxLtv / debtValue
 *
 * `maxLtv` is the pair's `max_ltv` from the Vesu pool's `pair_config`. Vesu
 * liquidates a position exactly when it is not collateralized, i.e. when
 * `collateral_value * max_ltv < debt_value * SCALE` (`is_collateralized` in
 * vesu-v2 `src/common.cairo`, checked by `liquidate_position` in `src/pool.cairo`).
 *
 * Values are USD on a 1e18 scale, amounts are token base units. An asset's price and
 * scale convert between the two, so token decimals never mix with the USD scale.
 */
export interface PositionValues {
	/** Collateral in collateral-token base units. */
	collateralAmount: bigint;
	/** Debt in debt-token base units. */
	debtAmount: bigint;
	/** Collateral USD value, 1e18 scale. */
	collateralValue: bigint;
	/** Debt USD value, 1e18 scale. */
	debtValue: bigint;
	/** The pair's maximum loan-to-value ratio, 1e18 scale (Vesu `max_ltv`). */
	maxLtv: bigint;
}

/** What one side of a pair is worth, as the pool's oracle and asset configuration say. */
export interface PricedAsset {
	/** USD per whole token, 1e18 scale. */
	price: bigint;
	/** Base units per whole token. */
	scale: bigint;
}

/** A position with the prices the pool values it at. */
export interface PricedPosition extends PositionValues {
	collateral: PricedAsset;
	debt: PricedAsset;
}

/** Scale of Vesu's `max_ltv`, its USD values and its prices. */
export const LTV_SCALE = 10n ** 18n;

/** Health factors are handled as fixed-point integers with 6 decimals. */
export const HF_SCALE = 1_000_000n;

/**
 * Values a position of any size as the pool does: collateral rounded down, debt
 * rounded up (`calculate_collateral_and_debt_value` in vesu-v2 `src/common.cairo`).
 */
export function valuePosition(
	{ collateral, debt, maxLtv }: Pick<PricedPosition, "collateral" | "debt" | "maxLtv">,
	collateralAmount: bigint,
	debtAmount: bigint
): PositionValues {
	return {
		collateralAmount,
		debtAmount,
		collateralValue: (collateralAmount * collateral.price) / collateral.scale,
		debtValue: ceilDiv(debtAmount * debt.price, debt.scale),
		maxLtv,
	};
}

export function toFixedHealthFactor(hf: number): bigint {
	if (!Number.isFinite(hf) || hf <= 0) {
		throw new StarkfiError(
			ErrorCode.REBALANCE_FAILED,
			`Invalid target health factor: ${hf}. Must be a positive number.`
		);
	}
	return BigInt(Math.round(hf * Number(HF_SCALE)));
}

export function fixedHealthFactorToNumber(hf: bigint): number {
	return Number(hf) / Number(HF_SCALE);
}

/**
 * collateralValue * maxLtv / debtValue as a 6-decimal fixed-point integer,
 * rounded down so a position is never reported healthier than it is: a
 * liquidatable position always reads below 1.000000.
 * Returns null when there is no debt (health factor is unbounded).
 */
export function fixedHealthFactor({
	collateralValue,
	debtValue,
	maxLtv,
}: Pick<PositionValues, "collateralValue" | "debtValue" | "maxLtv">): bigint | null {
	if (debtValue <= 0n) return null;
	return (collateralValue * maxLtv * HF_SCALE) / (debtValue * LTV_SCALE);
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
	return (numerator + denominator - 1n) / denominator;
}

/**
 * Most debt, in base units, that the collateral supports at a health factor:
 *
 *   debtValue <= collateralValue * maxLtv / target
 *
 * Rounded down, so that valuePosition(), which rounds debt up, stays at the target.
 */
function supportedDebt(position: PricedPosition, targetHealthFactor: number): bigint {
	const { collateralValue, maxLtv, debt } = position;
	const target = toFixedHealthFactor(targetHealthFactor);
	const value = (collateralValue * maxLtv * HF_SCALE) / (target * LTV_SCALE);
	return (value * debt.scale) / debt.price;
}

/** Least debt to repay, in base units, for the target health factor. 0n when it is met already. */
export function repayAmountForTarget(position: PricedPosition, targetHealthFactor: number): bigint {
	const supported = supportedDebt(position, targetHealthFactor);
	return supported < position.debtAmount ? position.debtAmount - supported : 0n;
}

/** Most debt that can be added, in base units, while the health factor stays at the target. */
export function borrowAmountForTarget(
	position: PricedPosition,
	targetHealthFactor: number
): bigint {
	const supported = supportedDebt(position, targetHealthFactor);
	return supported > position.debtAmount ? supported - position.debtAmount : 0n;
}

/**
 * Least collateral to add, in base units, for the target health factor:
 *
 *   collateralValue >= debtValue * target / maxLtv
 *
 * Rounded up, so that valuePosition(), which rounds collateral down, reaches the target.
 */
export function addCollateralAmountForTarget(
	{ collateralAmount, debtValue, maxLtv, collateral }: PricedPosition,
	targetHealthFactor: number
): bigint {
	const target = toFixedHealthFactor(targetHealthFactor);
	if (maxLtv <= 0n) {
		throw new StarkfiError(
			ErrorCode.REBALANCE_FAILED,
			"Cannot size added collateral: the pair's max LTV is 0, so collateral does not raise the health factor."
		);
	}
	const value = ceilDiv(debtValue * target * LTV_SCALE, maxLtv * HF_SCALE);
	const needed = ceilDiv(value * collateral.scale, collateral.price);
	return needed > collateralAmount ? needed - collateralAmount : 0n;
}
