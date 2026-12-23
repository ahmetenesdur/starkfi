import type { LstPosition, LstStats } from "./lst.js";
import type { LstWithdrawal } from "./withdrawals.js";

/** JSON forms, the same from the CLI and the MCP server. */

export function presentLstPosition({ asset, lst, shares, value }: LstPosition) {
	return {
		asset: asset.symbol,
		lst: lst.symbol,
		shares: shares.toUnit(),
		value: value.toUnit(),
	};
}

export function presentLstStats({ asset, lst, ...stats }: LstStats) {
	return { asset: asset.symbol, lst: lst.symbol, ...stats };
}

export function presentLstWithdrawal(withdrawal: LstWithdrawal) {
	return {
		requestId: withdrawal.requestId.toString(),
		asset: withdrawal.asset.symbol,
		amount: withdrawal.amount.toUnit(),
		requestedAt: withdrawal.requestedAt.toISOString(),
		claimableBy: withdrawal.claimableBy.toISOString(),
		claimable: withdrawal.claimable,
	};
}
