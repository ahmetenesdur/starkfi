import type { Command } from "commander";
import { queryCommand, transactionCommand } from "../../cli/run.js";
import { formatAmountShort, formatUsd } from "../../lib/amounts.js";
import { formatTable, heading } from "../../lib/format.js";

interface TokenOptions {
	token?: string;
	amount2?: string;
	token2?: string;
}

const formatApy = (percent: number | null) => (percent === null ? "-" : `${percent}%`);

export function registerTrovesCommands(program: Command): void {
	queryCommand(
		program
			.command("troves-list")
			.description("List Troves vault strategies with yield, size and risk")
			.addHelpText(
				"after",
				`
Risk is Troves' own rating; higher is riskier. Deposits are closed when Troves takes
none, or when this version of StarkFi does not know the strategy's vault.

Examples:
  $ starkfi troves-list
  $ starkfi troves-list --json`
			),
		async ({ app, status }) => {
			status("Reading Troves strategies...");
			const strategies = (await app.listTrovesStrategies(await app.openWallet("public"))).map(
				app.presentTrovesStrategy
			);
			return {
				data: { strategies },
				text:
					heading("Troves strategies") +
					formatTable(
						["ID", "Tokens", "APY", "TVL", "Risk", "Status", "Deposits"],
						strategies.map((strategy) => [
							strategy.id,
							strategy.depositTokens.join(" + "),
							formatApy(strategy.apyPercent),
							formatUsd(strategy.tvlUsd),
							String(strategy.riskFactor),
							strategy.status,
							strategy.open ? "open" : "closed",
						])
					),
			};
		}
	);

	queryCommand<[strategyId?: string], { address?: string }>(
		program
			.command("troves-position")
			.description("Show positions in Troves strategies")
			.argument("[strategy-id]", "Only this strategy; default: all of them")
			.option("-a, --address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi troves-position
  $ starkfi troves-position ekubo_cl_strketh --json`
			),
		async ({ app, args: [strategyId], options, status }) => {
			status("Reading Troves positions...");
			const ctx = await app.openWallet("account", { address: options.address });
			const { positions, unavailable } = await app.getTrovesPositions(ctx, strategyId);
			return {
				data: {
					address: ctx.wallet.address,
					network: ctx.network,
					positions: positions.map(app.presentTrovesPosition),
					...(unavailable.length > 0 ? { unavailable } : {}),
				},
				text: [
					heading("Troves positions"),
					positions.length > 0
						? formatTable(
								["Strategy", "Value", "APY"],
								positions.map((position) => [
									position.strategyId,
									position.amounts
										.map(({ amount }) => formatAmountShort(amount))
										.join(" + "),
									formatApy(position.apyPercent),
								])
							)
						: unavailable.length > 0
							? "  No positions in the strategies that could be read."
							: "  No positions.",
					...(unavailable.length > 0
						? ["", `  Could not be read: ${unavailable.join(", ")}`]
						: []),
				].join("\n"),
			};
		}
	);

	transactionCommand<[amount: string, strategyId: string], TokenOptions>(
		program
			.command("troves-deposit")
			.description("Deposit into a Troves strategy")
			.argument("<amount>", 'Amount, or "max"')
			.argument("<strategy-id>", "Strategy, as listed by troves-list")
			.option("-t, --token <symbol>", "Token to deposit (default: STRK)")
			.option("--amount2 <amount>", "Amount of the second token, for strategies with two")
			.option("--token2 <symbol>", "Second token, for strategies with two")
			.addHelpText(
				"after",
				`
A strategy with two tokens takes them in its current ratio, up to the amounts given.

Examples:
  $ starkfi troves-deposit 100 evergreen_strk --simulate
  $ starkfi troves-deposit 0.5 ekubo_cl_strketh -t ETH --amount2 100 --token2 STRK`
			),
		({ app, ctx, args: [amount, strategyId], options: { token, amount2, token2 } }) =>
			app.prepareTrovesDeposit(ctx, { strategyId, amount, token, amount2, token2 })
	);

	transactionCommand<[amount: string, strategyId: string], TokenOptions>(
		program
			.command("troves-withdraw")
			.description("Withdraw from a Troves strategy")
			.argument("<amount>", 'Amount of the token, not of shares, or "max" for everything')
			.argument("<strategy-id>", "Strategy, as shown by troves-position")
			.option("-t, --token <symbol>", "Token to withdraw (default: STRK)")
			.option("--amount2 <amount>", "Amount of the second token, for strategies with two")
			.option("--token2 <symbol>", "Second token, for strategies with two")
			.addHelpText(
				"after",
				`
Strategies marked Deprecated still allow withdrawals. Some strategies pay out later;
the result says so.

Examples:
  $ starkfi troves-withdraw max evergreen_strk --simulate
  $ starkfi troves-withdraw 0.25 ekubo_cl_strketh -t ETH --amount2 50 --token2 STRK`
			),
		({ app, ctx, args: [amount, strategyId], options: { token, amount2, token2 } }) =>
			app.prepareTrovesWithdraw(ctx, { strategyId, amount, token, amount2, token2 })
	);
}
