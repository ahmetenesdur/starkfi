import { shortString } from "starknet";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { fetchJson } from "../../lib/http.js";
import { NETWORKS, type Network } from "../../lib/types.js";
import { parseChoice, parseHttpUrl } from "../../lib/validation.js";
import { getSession } from "../auth/active.js";
import { readConfig, resetConfig, updateConfig } from "./config.js";
import { describeFees, GAS_TOKENS, resolveSettings } from "./settings.js";

/** Changes to the settings, shared by `starkfi config` and the config_action tool. */

export interface SettingsReport {
	network: Network;
	/** The custom endpoint without its path, which often is an API key. */
	rpc: string;
	feeMode: string;
}

export function reportSettings(): SettingsReport {
	const { network, rpcUrl, customRpc, fees } = resolveSettings(getSession());
	return {
		network,
		rpc: customRpc ? new URL(rpcUrl).origin : "public endpoints",
		feeMode: describeFees(fees),
	};
}

/** The endpoint in full, for the person who set it. It is not for MCP: it may hold an API key. */
export function getRpc(): { rpcUrl: string; custom: boolean } {
	const { rpcUrl, customRpc } = resolveSettings(getSession());
	return { rpcUrl, custom: customRpc };
}

/**
 * An agent must not drop the endpoint its user has chosen, not even by the way: every
 * simulation runs there.
 */
function assertMayDropRpc({ keepRpc = false }: ChangeOptions): void {
	if (!keepRpc || readConfig().rpcUrl === undefined) return;
	throw new StarkfiError(
		ErrorCode.INVALID_CONFIG,
		"The user has set an RPC endpoint, and this change would remove it. Only they can do that, with the starkfi command in a terminal."
	);
}

interface ChangeOptions {
	/** Refuse changes that remove a custom RPC endpoint. */
	keepRpc?: boolean;
}

export function setNetwork(input: string, options: ChangeOptions = {}): SettingsReport {
	const network = parseChoice(input, NETWORKS, "network");
	if (network === resolveSettings(getSession()).network) {
		updateConfig({ network });
		return reportSettings();
	}
	assertMayDropRpc(options);
	const { rpcUrl, gasToken } = readConfig();
	updateConfig({
		network,
		// Both belong to the network they were chosen for.
		...(rpcUrl ? { rpcUrl: undefined } : {}),
		...(gasToken && !GAS_TOKENS[network].some((token) => token === gasToken)
			? { gasToken: undefined }
			: {}),
	});
	return reportSettings();
}

const RESET = ["default", "reset", "off"];

const rpcReplySchema = z.object({ result: z.string() });

/** Stores a custom endpoint once it has answered, for the active network. */
export async function setRpc(input: string): Promise<SettingsReport> {
	if (RESET.includes(input.trim().toLowerCase())) {
		updateConfig({ rpcUrl: undefined });
		return reportSettings();
	}

	const rpcUrl = parseHttpUrl(input, "RPC URL");
	const reply = await fetchJson(rpcUrl, {
		service: "The RPC endpoint",
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_chainId", params: [] }),
	});
	const chain = rpcReplySchema.safeParse(reply).data?.result;
	if (!chain) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`${new URL(rpcUrl).origin} did not answer like a Starknet JSON-RPC endpoint.`
		);
	}
	const { network } = resolveSettings(getSession());
	const expected = network === "sepolia" ? "SN_SEPOLIA" : "SN_MAIN";
	const actual = shortString.decodeShortString(chain);
	if (actual !== expected) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`That endpoint serves ${actual}, but StarkFi is set to ${network} (${expected}). Change the network first with 'starkfi config set-network'.`
		);
	}
	updateConfig({ rpcUrl });
	return reportSettings();
}

export function setGasfree(input: string): SettingsReport {
	const enabled = parseChoice(input, ["on", "off"], "gasfree mode") === "on";
	updateConfig(
		enabled
			? { gasfreeMode: true, gasToken: undefined, directFees: undefined }
			: { gasfreeMode: undefined }
	);
	return reportSettings();
}

/** Picks the token that pays network fees. "direct" pays in STRK without the paymaster. */
export function setGasToken(input: string): SettingsReport {
	const choice = input.trim().toLowerCase();
	if (RESET.includes(choice)) {
		updateConfig({ gasToken: undefined, directFees: undefined });
	} else if (choice === "direct") {
		updateConfig({ directFees: true, gasToken: undefined, gasfreeMode: undefined });
	} else {
		const { network } = resolveSettings(getSession());
		const gasToken = parseChoice(input, GAS_TOKENS[network], "gas token");
		updateConfig({ gasToken, gasfreeMode: undefined, directFees: undefined });
	}
	return reportSettings();
}

export function resetSettings(options: ChangeOptions = {}): SettingsReport {
	assertMayDropRpc(options);
	resetConfig();
	return reportSettings();
}
