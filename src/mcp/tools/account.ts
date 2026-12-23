import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { getStatus } from "../../services/auth/status.js";
import {
	reportSettings,
	resetSettings,
	setGasfree,
	setGasToken,
	setNetwork,
} from "../../services/config/actions.js";
import type { ToolRegistry } from "../registry.js";

export function registerAccountTools(tools: ToolRegistry): void {
	tools.query(
		"account",
		"get_auth_status",
		{
			title: "Wallet status",
			description:
				"Show whether a wallet is connected (authenticated), whether it can sign right now (canSign), its address, the network, how fees are paid, the user's spending limits, and whether the auth server and the swap API are reachable. Call this first.",
			input: {},
		},
		getStatus
	);

	tools.command(
		"account",
		"config_action",
		{
			title: "Settings",
			description:
				"Show or change StarkFi settings: the network and how fees are paid. The RPC endpoint and spending limits can only be changed by the user, with the starkfi command in a terminal; with an RPC endpoint of their own, that goes for the network and the reset, too.",
			input: {
				action: z
					.enum(["list", "set-network", "set-gas-token", "set-gasfree", "reset"])
					.describe(
						"list: show the settings. set-network: mainnet or sepolia. set-gas-token: token that pays fees. set-gasfree: let the sponsor pay fees. reset: back to defaults."
					),
				value: z
					.string()
					.optional()
					.describe(
						"set-network: 'mainnet' or 'sepolia'. set-gas-token: a symbol such as 'USDC', 'direct' for STRK without a paymaster, or 'default'. set-gasfree: 'on' or 'off'."
					),
			},
		},
		async ({ action, value }) => {
			if (action === "list") return reportSettings();
			if (action === "reset") return resetSettings({ keepRpc: true });
			if (value === undefined) {
				throw new StarkfiError(ErrorCode.INVALID_INPUT, `"${action}" needs a value.`);
			}
			switch (action) {
				case "set-network":
					return setNetwork(value, { keepRpc: true });
				case "set-gas-token":
					return setGasToken(value);
				case "set-gasfree":
					return setGasfree(value);
			}
		}
	);
}
