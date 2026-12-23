import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { NETWORKS, type Network } from "../../lib/types.js";
import { parseHttpUrl } from "../../lib/validation.js";
import type { Session } from "../auth/session.js";
import { PUBLIC_RPC_URLS } from "../rpc/endpoints.js";
import { readConfig, type StarkfiConfig } from "./config.js";

/**
 * Tokens the AVNU paymaster accepts for gas that StarkFi offers, per network.
 * Checked against paymaster_getSupportedTokens on both networks (2026-12).
 */
export const GAS_TOKENS = {
	mainnet: ["STRK", "ETH", "USDC", "USDT", "DAI", "WBTC", "USDC.e"],
	sepolia: ["STRK", "ETH", "USDC", "USDC.e"],
} as const satisfies Record<Network, readonly string[]>;

export type GasToken = (typeof GAS_TOKENS)[Network][number];

/** How network fees are paid. */
export type FeeSetting =
	/** The user pays in `token`, through the AVNU paymaster. */
	| { mode: "gasless"; token: GasToken }
	/** The auth server operator pays, through the AVNU paymaster. */
	| { mode: "gasfree" }
	/** The user pays in STRK, with an ordinary transaction. */
	| { mode: "direct" };

/** Settings in effect: environment variables win over the config file, then the session. */
export interface Settings {
	network: Network;
	rpcUrl: string;
	/** True when the user chose the endpoint; public endpoints fail over to each other. */
	customRpc: boolean;
	fees: FeeSetting;
}

function invalid(message: string): StarkfiError {
	return new StarkfiError(ErrorCode.INVALID_CONFIG, message);
}

/** `wanted` is a network the user names for one command; it wins over everything else. */
export function resolveSettings(session: Session | null, wanted?: Network): Settings {
	const config = readConfig();

	const fromEnv = process.env.STARKFI_NETWORK;
	if (fromEnv && !NETWORKS.includes(fromEnv as Network)) {
		throw invalid(`STARKFI_NETWORK is "${fromEnv}". Use mainnet or sepolia.`);
	}
	const network =
		wanted ??
		((fromEnv as Network | undefined) || config.network || session?.network || "mainnet");

	const { STARKFI_RPC_URL } = process.env;
	const rpcUrl = STARKFI_RPC_URL
		? parseHttpUrl(STARKFI_RPC_URL, "STARKFI_RPC_URL")
		: config.rpcUrl;

	return {
		network,
		rpcUrl: rpcUrl ?? PUBLIC_RPC_URLS[network][0],
		customRpc: rpcUrl !== undefined,
		fees: resolveFees(config, network),
	};
}

export function resolveFees(config: StarkfiConfig, network: Network): FeeSetting {
	if (config.gasfreeMode) return { mode: "gasfree" };
	if (config.directFees) return { mode: "direct" };

	const wanted = config.gasToken ?? "STRK";
	const token = GAS_TOKENS[network].find((t) => t.toLowerCase() === wanted.toLowerCase());
	if (!token) {
		throw invalid(
			`Gas token ${wanted} is not available on ${network}. ` +
				`Run 'starkfi config set-gas-token <token>' with one of: ${GAS_TOKENS[network].join(", ")}.`
		);
	}
	return { mode: "gasless", token };
}

export function describeFees(fees: FeeSetting): string {
	switch (fees.mode) {
		case "gasfree":
			return "gasfree (sponsored through the paymaster)";
		case "direct":
			return "direct (STRK, without a paymaster)";
		case "gasless":
			return `gasless (paid in ${fees.token} through the paymaster)`;
	}
}
