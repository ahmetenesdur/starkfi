import { getPortfolio } from "../../services/portfolio/portfolio.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";
import { addressInput } from "./wallet.js";

export function registerPortfolioTools(tools: ToolRegistry): void {
	tools.query(
		"wallet",
		"get_portfolio",
		{
			title: "Portfolio",
			description:
				"Get everything an account holds and owes, with USD values: tokens, staking, liquid staking, Troves vaults, Vesu lending, recurring buys and the confidential balance. totalUsdValue is assets minus debt. It is null when no price is known, or the one of a debt is missing. Anything under 'unavailable' or 'unpriced' is missing from the totals, and tokens StarkFi does not list are missing altogether; tell the user instead of treating it as zero. For one kind of position the specific tool is faster.",
			input: { address: addressInput },
		},
		async ({ address }) => getPortfolio(await openWallet("account", { address }))
	);
}
