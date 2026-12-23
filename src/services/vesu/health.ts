import { ceilDiv, fixedHealthFactor, LTV_SCALE, type PositionValues } from "./rebalance-math.js";

/**
 * Risk levels of the health factor: collateral value × the pair's max LTV / debt
 * value, where Vesu can liquidate the position below 1.0. See rebalance-math.ts.
 */
export const DEFAULT_WARNING_THRESHOLD = 1.3;
const DANGER_THRESHOLD = 1.1;
const CRITICAL_THRESHOLD = 1.05;

export type RiskLevel = "SAFE" | "WARNING" | "DANGER" | "CRITICAL";

/** Above the warning threshold a position is SAFE, however low the user sets it. */
export function classifyRisk(
	healthFactor: number | null,
	warningThreshold = DEFAULT_WARNING_THRESHOLD
): RiskLevel {
	// Without debt there is nothing to liquidate.
	if (healthFactor === null || healthFactor > warningThreshold) return "SAFE";
	if (healthFactor <= CRITICAL_THRESHOLD) return "CRITICAL";
	if (healthFactor <= DANGER_THRESHOLD) return "DANGER";
	return "WARNING";
}

/** The ratios people and agents read. Rounded so that a position never looks safer than it is. */
export function presentHealth(values: PositionValues): {
	healthFactor: number | null;
	ltvPercent: number | null;
	maxLtvPercent: number;
} {
	const { collateralValue, debtValue, maxLtv } = values;
	const healthFactor = fixedHealthFactor(values);
	return {
		healthFactor: healthFactor === null ? null : Number(healthFactor / 100n) / 10_000,
		ltvPercent:
			collateralValue === 0n
				? null
				: Number(ceilDiv(debtValue * 10_000n, collateralValue)) / 100,
		maxLtvPercent: Number((maxLtv * 10_000n) / LTV_SCALE) / 100,
	};
}

/** How much the position can take before it is liquidated. */
export function describeMargin(healthFactor: number): string {
	if (healthFactor < 1) return "Vesu can liquidate this position now.";
	const margin = Math.floor((1 - 1 / healthFactor) * 1000) / 10;
	return margin > 0
		? `Vesu can liquidate this position once its collateral loses ${margin}% against its debt.`
		: "Vesu can liquidate this position at any moment.";
}
