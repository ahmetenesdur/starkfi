import type { Metadata } from "next";

export const siteUrl = "https://docs.starkfi.app";

export const siteDescription =
	"Documentation for StarkFi, a command line tool and MCP server for DeFi on Starknet: wallets, spending limits, swaps, staking, lending, vaults, recurring buys and confidential transfers.";

/**
 * A page that sets `openGraph` replaces the layout's object instead of extending it, so both spread
 * this one. Next.js fills in the title and description from the page's own metadata.
 */
export const baseOpenGraph = {
	siteName: "StarkFi Docs",
	locale: "en_US",
	images: [
		{
			url: "/og-image.png",
			width: 3600,
			height: 1890,
			alt: "StarkFi: DeFi on Starknet, from the command line and for AI agents",
		},
	],
} satisfies Metadata["openGraph"];
