import type { Command } from "commander";
import { queryCommand } from "../../cli/run.js";

export function registerConfigCommands(program: Command): void {
	const config = program.command("config").description("Network, RPC endpoint and fee settings");

	queryCommand(
		config.command("list").description("Show the settings in effect"),
		async ({ app }) => ({ data: app.reportSettings() })
	);

	queryCommand<[network: string]>(
		config
			.command("set-network")
			.description("Choose the default network")
			.argument("<network>", "mainnet or sepolia"),
		async ({ app, args: [network] }) => ({ data: app.setNetwork(network) })
	);

	queryCommand<[url: string]>(
		config
			.command("set-rpc")
			.description("Use your own Starknet RPC endpoint")
			.argument("<url>", 'Endpoint URL, or "default" for the public endpoints')
			.addHelpText(
				"after",
				`
StarkFi checks what a transaction does by simulating it on this endpoint, so use
one you trust.

Examples:
  $ starkfi config set-rpc https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/<key>
  $ starkfi config set-rpc default`
			),
		async ({ app, args: [url], status }) => {
			status("Checking the endpoint...");
			return { data: await app.setRpc(url) };
		}
	);

	queryCommand(
		config.command("get-rpc").description("Show the RPC endpoint in full"),
		async ({ app }) => ({ data: app.getRpc() })
	);

	queryCommand<[token: string]>(
		config
			.command("set-gas-token")
			.description("Choose the token that pays network fees")
			.argument("<token>", 'STRK, ETH, USDC, ..., "direct", or "default"')
			.addHelpText(
				"after",
				`
Fees are paid through the AVNU paymaster, in STRK by default. "direct" pays in
STRK without a paymaster; the account must then hold STRK.

Examples:
  $ starkfi config set-gas-token USDC
  $ starkfi config set-gas-token direct
  $ starkfi config set-gas-token default`
			),
		async ({ app, args: [token] }) => ({ data: app.setGasToken(token) })
	);

	queryCommand<[mode: string]>(
		config
			.command("set-gasfree")
			.description("Let a sponsor pay network fees")
			.argument("<mode>", "on or off")
			.addHelpText(
				"after",
				`
The sponsor is the operator of your auth server. With a wallet on this machine it
is the owner of the AVNU paymaster key in AVNU_PAYMASTER_API_KEY.`
			),
		async ({ app, args: [mode] }) => ({ data: app.setGasfree(mode) })
	);

	queryCommand(
		config.command("reset").description("Restore all settings to their defaults"),
		async ({ app }) => ({ data: app.resetSettings() })
	);
}
