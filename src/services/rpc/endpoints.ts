import type { Network } from "../../lib/types.js";

/**
 * Keyless public Starknet JSON-RPC endpoints, in order of preference. The first
 * is run by the Starknet Foundation, the second by Allnodes. Starkzap's own
 * preset (api.cartridge.gg/x/starknet/<network>) answers 410 Gone, so StarkFi
 * always passes an explicit URL.
 */
export const PUBLIC_RPC_URLS: Record<Network, readonly [string, ...string[]]> = {
	mainnet: [
		"https://mainnet.nodes.starknet.org/rpc/v0_10",
		"https://starknet-rpc.publicnode.com",
	],
	sepolia: [
		"https://sepolia.nodes.starknet.org/rpc/v0_10",
		"https://starknet-sepolia-rpc.publicnode.com",
	],
};

/**
 * The endpoints that may answer for `url`. A public endpoint can be replaced by
 * the others of its network; a URL the user configured is used alone, because
 * they chose who sees their requests.
 */
export function rpcCandidates(url: string): readonly string[] {
	// Starkzap normalizes URLs, which appends a slash to a bare host.
	const wanted = url.replace(/\/+$/, "");
	return Object.values(PUBLIC_RPC_URLS).find((urls) => urls.includes(wanted)) ?? [url];
}
