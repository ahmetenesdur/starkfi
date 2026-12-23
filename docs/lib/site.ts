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
			url: "/og-image.jpg",
			width: 2400,
			height: 1260,
			alt: "The StarkFi mark, an arrow and a star, made of steel on a black tile",
		},
	],
} satisfies Metadata["openGraph"];
