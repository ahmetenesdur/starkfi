import type { TrovesPosition } from "./positions.js";
import type { TrovesStrategy } from "./strategies.js";

/** JSON forms, the same from the CLI and the MCP server. */

export function presentTrovesStrategy(strategy: TrovesStrategy) {
	const { id, name, apyPercent, tvlUsd, tokens, riskFactor, status, closed, vaultChanged } =
		strategy;
	return {
		id,
		name,
		apyPercent,
		tvlUsd,
		depositTokens: tokens.map(({ symbol }) => symbol),
		riskFactor,
		status,
		/** Whether StarkFi makes deposits into it. */
		open: closed === null && !vaultChanged,
	};
}

export function presentTrovesPosition({ strategyId, name, amounts, apyPercent }: TrovesPosition) {
	return {
		strategyId,
		name,
		amounts: amounts.map(({ token, amount }) => ({
			token: token.symbol,
			amount: amount.toUnit(),
		})),
		apyPercent,
	};
}
