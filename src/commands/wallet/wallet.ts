import type { Command } from "commander";
import { queryCommand, transactionCommand } from "../../cli/run.js";
import { formatAmount, formatAmountShort } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";

export function registerWalletCommands(program: Command): void {
	queryCommand(
		program.command("address").description("Show the active wallet's address"),
		async ({ app }) => {
			const session = app.getSession();
			if (!session) {
				throw new StarkfiError(
					ErrorCode.AUTH_REQUIRED,
					"No wallet connected. Create one with 'starkfi auth create'."
				);
			}
			const { network } = app.reportSettings();
			return { data: { address: session.address, network, type: session.type } };
		}
	);

	queryCommand<[], { token?: string; address?: string }>(
		program
			.command("balance")
			.description("Show token balances")
			.option("-t, --token <symbol>", "Only this token, such as STRK")
			.option("-a, --address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi balance
  $ starkfi balance --token USDC --json
  $ starkfi balance --address 0x04a3...`
			),
		async ({ app, options, status }) => {
			status("Reading balances...");
			const ctx = await app.openWallet("account", { address: options.address });
			const tokens = options.token
				? [app.resolveToken(options.token, ctx.chainId)]
				: app.listTokens(ctx.chainId);
			const { amounts, unavailable } = await app.getBalances(ctx, tokens);

			const held = tokens.flatMap((token) => {
				const amount = amounts.get(token.address);
				// A token asked for by name is shown even when the balance is zero.
				return amount && (options.token || !amount.isZero()) ? [{ token, amount }] : [];
			});
			const failed = unavailable.map(({ symbol }) => symbol);
			const account = { address: ctx.wallet.address, network: ctx.network };
			return {
				data: {
					...account,
					balances: held.map(({ token, amount }) => ({
						symbol: token.symbol,
						name: token.name,
						balance: amount.toUnit(),
					})),
					...(failed.length ? { unavailable: failed } : {}),
				},
				text: [
					heading("Balances"),
					formatFields(account),
					"",
					held.length
						? formatTable(
								["Token", "Balance"],
								held.map(({ token, amount }) => [
									token.symbol,
									options.token
										? formatAmount(amount)
										: formatAmountShort(amount),
								])
							)
						: "  No tokens.",
					...(failed.length ? ["", `  Could not be read: ${failed.join(", ")}`] : []),
				].join("\n"),
			};
		}
	);

	queryCommand(
		program.command("tokens").description("List the tokens StarkFi knows"),
		async ({ app }) => {
			const { chainId } = await app.openWallet("public");
			const tokens = app.listTokens(chainId).map(({ symbol, name, address, decimals }) => ({
				symbol,
				name,
				address,
				decimals,
			}));
			return {
				data: { tokens },
				text: formatTable(
					["Symbol", "Name", "Address"],
					tokens.map((token) => [token.symbol, token.name, token.address])
				),
			};
		}
	);

	transactionCommand<[amount: string, token: string, recipient: string]>(
		program
			.command("send")
			.description("Send tokens to an address")
			.argument("<amount>", 'Amount, or "max"')
			.argument("<token>", "Token symbol, such as STRK")
			.argument("<recipient>", "Starknet address")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi send 10 STRK 0x04a3...
  $ starkfi send 100 USDC 0x07b2... --simulate`
			),
		({ app, ctx, args: [amount, token, recipient] }) =>
			app.prepareSend(ctx, { amount, token, recipient })
	);

	queryCommand(
		program
			.command("deploy")
			.description("Deploy the account contract; other transactions do this on their own"),
		async ({ app, status }) => {
			status("Deploying the account...");
			const deployment = await app.deployAccount(await app.openWallet("sign"));
			const { address, network, alreadyDeployed } = deployment;
			return {
				data: deployment,
				text: `${heading(alreadyDeployed ? "Already deployed" : "Account deployed")}${formatFields({ address, network })}`,
			};
		}
	);
}
