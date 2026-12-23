import { Amount } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseNumber } from "../../lib/validation.js";
import type { WalletContext } from "../wallet/context.js";
import {
	classifyRisk,
	DEFAULT_WARNING_THRESHOLD,
	describeMargin,
	type RiskLevel,
} from "./health.js";
import {
	getLendingPositions,
	presentLendingPosition,
	type LendingPosition,
	type LendingPositionFilter,
} from "./positions.js";
import {
	addCollateralAmountForTarget,
	repayAmountForTarget,
	valuePosition,
} from "./rebalance-math.js";

export interface MonitoredLoan {
	position: LendingPosition;
	riskLevel: RiskLevel;
	/** Set when the user should act; null while the position is above the threshold. */
	alert: string | null;
	/** What would bring the position back above the threshold. */
	recommendation: string | null;
}

export interface LendingMonitorReport {
	warningThreshold: number;
	/** Positions with debt, the riskiest first. */
	loans: MonitoredLoan[];
	alertCount: number;
}

/** Checks the health of every position that has debt, or of those the filter selects. */
export async function monitorPositions(
	ctx: WalletContext,
	{
		pool,
		collateralToken,
		borrowToken,
		warningThreshold,
	}: LendingPositionFilter & { warningThreshold?: string | number } = {}
): Promise<LendingMonitorReport> {
	const threshold = parseNumber(
		warningThreshold ?? DEFAULT_WARNING_THRESHOLD,
		"warning threshold",
		{ min: 1 }
	);
	const positions = await getLendingPositions(ctx, { pool, collateralToken, borrowToken });
	const loans = positions
		.filter(({ debt }) => debt && !debt.amount.isZero())
		.sort((a, b) => (a.healthFactor ?? 0) - (b.healthFactor ?? 0))
		.map((position) => assess(position, threshold));

	const wanted = [pool, collateralToken, borrowToken].filter(Boolean);
	if (loans.length === 0 && wanted.length > 0) {
		// Someone who watches a certain position must not be told that all is well.
		throw new StarkfiError(
			ErrorCode.MONITOR_FAILED,
			`Nothing to monitor: the account has no debt on Vesu that matches ${wanted.join(", ")}.`
		);
	}
	return {
		warningThreshold: threshold,
		loans,
		alertCount: loans.filter(({ alert }) => alert !== null).length,
	};
}

/** What the CLI and the MCP server show of a report. */
export function presentLendingMonitor(
	{ wallet, network }: WalletContext,
	{ warningThreshold, alertCount, loans }: LendingMonitorReport
) {
	return {
		address: wallet.address,
		network,
		warningThreshold,
		alertCount,
		positions: loans.map(({ position, riskLevel, alert, recommendation }) => ({
			...presentLendingPosition(position),
			riskLevel,
			alert,
			recommendation,
		})),
	};
}

function assess(position: LendingPosition, threshold: number): MonitoredLoan {
	const { healthFactor, pricesCurrent } = position;
	const riskLevel = classifyRisk(healthFactor, threshold);
	const alerts = [
		healthFactor !== null && healthFactor <= threshold && describeMargin(healthFactor),
		!pricesCurrent &&
			"Vesu's prices for this pair are out of date, so its health is uncertain.",
	].filter((alert) => alert !== false);
	return {
		position,
		riskLevel,
		alert: alerts.length > 0 ? alerts.join(" ") : null,
		recommendation: recommend(position, threshold),
	};
}

/** Exact amounts that bring the position back to the target health factor. */
function recommend({ collateral, debt, values }: LendingPosition, target: number): string | null {
	if (!debt || !values) return null;
	const repay = repayAmountForTarget(values, target);
	if (repay === 0n) return null;

	const { collateralAmount, debtAmount } = values;
	const rest = valuePosition(values, collateralAmount, debtAmount - repay);
	const options = [
		// The pool refuses to keep a debt this small.
		rest.debtValue <= values.debt.floor
			? `repay all ${formatAmount(debt.amount)}`
			: `repay ${formatAmount(Amount.fromRaw(repay, debt.token))}`,
	];
	if (values.maxLtv > 0n) {
		const add = Amount.fromRaw(addCollateralAmountForTarget(values, target), collateral.token);
		options.push(`add ${formatAmount(add)} collateral`);
	}
	const text = options.join(" or ");
	return `${text[0]!.toUpperCase()}${text.slice(1)} to reach health factor ${target}`;
}
