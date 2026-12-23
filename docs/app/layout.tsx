import "./global.css";
import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import { Inter } from "next/font/google";
import type { ReactNode } from "react";
import { baseOpenGraph, siteDescription, siteUrl } from "@/lib/site";

const inter = Inter({ subsets: ["latin"] });

export const metadata: Metadata = {
	metadataBase: new URL(siteUrl),
	title: {
		template: "%s | StarkFi Docs",
		default: "StarkFi Docs — Starknet DeFi CLI + MCP Server + Agent Skills",
	},
	description: siteDescription,
	keywords: [
		"StarkFi",
		"Starknet",
		"DeFi",
		"CLI",
		"MCP",
		"MCP Server",
		"AI Agent",
		"Spending Limits",
		"Starkzap",
		"Documentation",
		"Swap",
		"Stake",
		"Lend",
		"Batch",
		"DCA",
		"Gasless",
		"Web3",
	],
	authors: [{ name: "ahmetenesdur", url: "https://github.com/ahmetenesdur" }],
	creator: "ahmetenesdur",
	publisher: "StarkFi",
	icons: "/favicon.svg",
	robots: {
		index: true,
		follow: true,
		googleBot: {
			index: true,
			follow: true,
			"max-snippet": -1,
			"max-image-preview": "large",
			"max-video-preview": -1,
		},
	},
	openGraph: { ...baseOpenGraph, type: "website" },
	twitter: {
		card: "summary_large_image",
		site: "@starkfiapp",
	},
};

export default function RootLayout({ children }: { children: ReactNode }) {
	return (
		<html lang="en" className={inter.className} suppressHydrationWarning>
			<body>
				<RootProvider theme={{ defaultTheme: "dark" }}>{children}</RootProvider>
			</body>
		</html>
	);
}
