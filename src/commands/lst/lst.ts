import type { Command } from "commander";
import { queryCommand, transactionCommand } from "../../cli/run.js";
import { formatAmountShort, formatUsd } from "../../lib/amounts.js";
import { formatTable, heading } from "../../lib/format.js";

const ASSET_OPTION = ["-a, --asset <symbol>", "Asset, such as STRK or WBTC"] as const;

/** 2026-12-24 08:27 UTC: short enough for a table, and unambiguous. */
const formatTime = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function registerLstCommands(program: Command): void {
	queryCommand<[], { asset?: string; address?: string }>(
		program
			.command("lst-position")
			.description("Show liquid staking tokens (LSTs) held at Endur and their value")
			.option("-a, --asset <symbol>", "Only this asset, such as STRK or WBTC")
			.option("--address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lst-position
  $ starkfi lst-position -a WBTC --json`
			),
		async ({ app, options, status }) => {
			status("Reading LST positions...");
			const ctx = await app.openWallet("account", { address: options.address });
			const positions = await app.getLstPositions(ctx, options.asset);
			return {
				data: {
					address: ctx.wallet.address,
					network: ctx.network,
					positions: positions.map(app.presentLstPosition),
				},
				text:
					heading("Liquid staking") +
					(positions.length > 0
						? formatTable(
								["Asset", "Shares", "Value"],
								positions.map(({ asset, shares, value }) => [
									asset.symbol,
									formatAmountShort(shares),
									formatAmountShort(value),
								])
							)
						: "  No positions."),
			};
		}
	);

	queryCommand<[], { asset?: string }>(
		program
			.command("lst-stats")
			.description("Show yield and size of Endur liquid staking")
			.option("-a, --asset <symbol>", "Only this asset, such as STRK or WBTC")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lst-stats
  $ starkfi lst-stats -a WBTC --json`
			),
		async ({ app, options, status }) => {
			status("Reading Endur figures...");
			const { stats, unavailable } = await app.getLstStats(
				await app.openWallet("public"),
				options.asset
			);
			return {
				data: {
					stats: stats.map(app.presentLstStats),
					...(unavailable.length > 0 ? { unavailable } : {}),
				},
				text: [
					heading("Endur liquid staking"),
					formatTable(
						["Asset", "LST", "APY", "TVL", "1 LST is worth", "New stakes"],
						stats.map((row) => [
							row.asset.symbol,
							row.lst.symbol,
							`${row.apyPercent}%`,
							formatUsd(row.tvlUsd),
							row.exchangeRate === null
								? "-"
								: `${row.exchangeRate.toFixed(6)} ${row.asset.symbol}`,
							row.open === null ? "-" : row.open ? "open" : "closed",
						])
					),
					...(unavailable.length > 0
						? ["", `  No figures from Endur for: ${unavailable.join(", ")}`]
						: []),
				].join("\n"),
			};
		}
	);

	transactionCommand<[amount: string], { asset: string }>(
		program
			.command("lst-stake")
			.description("Stake with Endur and receive a liquid staking token, such as xSTRK")
			.argument("<amount>", 'Amount of the asset, or "max"')
			.option(...ASSET_OPTION, "STRK")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lst-stake 100 --simulate
  $ starkfi lst-stake 0.5 -a WBTC`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareLstStake(ctx, { amount, asset: options.asset })
	);

	transactionCommand<[amount: string], { asset: string }>(
		program
			.command("lst-redeem")
			.description("Request the asset back for LST shares; Endur pays out later")
			.argument("<amount>", 'Amount of LST shares, such as xSTRK, or "max"')
			.option(...ASSET_OPTION, "STRK")
			.addHelpText(
				"after",
				`
The shares are given up at once. The asset follows when Endur pays the withdrawal
request; see 'starkfi lst-withdrawals'. To get the asset at once, sell the shares
with 'starkfi trade', at the market price.

Examples:
  $ starkfi lst-redeem 50 --simulate
  $ starkfi lst-redeem 0.25 -a WBTC`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareLstRedeem(ctx, { amount, asset: options.asset })
	);

	transactionCommand<[], { asset: string }>(
		program
			.command("lst-exit-all")
			.description("Request the asset back for all LST shares; Endur pays out later")
			.option(...ASSET_OPTION, "STRK")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lst-exit-all --simulate
  $ starkfi lst-exit-all -a WBTC`
			),
		({ app, ctx, options }) => app.prepareLstExit(ctx, { asset: options.asset })
	);

	queryCommand<[], { asset?: string; address?: string }>(
		program
			.command("lst-withdrawals")
			.description("List LST redemptions that Endur has not paid out yet")
			.option("-a, --asset <symbol>", "Only this asset, such as STRK or WBTC")
			.option("--address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Endur normally pays requests out by itself, and they disappear from this list. Collect
one that is claimable but unpaid with 'starkfi lst-claim'.

Examples:
  $ starkfi lst-withdrawals
  $ starkfi lst-withdrawals -a STRK --json`
			),
		async ({ app, options, status }) => {
			status("Reading withdrawal requests...");
			const ctx = await app.openWallet("account", { address: options.address });
			const withdrawals = await app.getLstWithdrawals(ctx, options.asset);
			return {
				data: {
					address: ctx.wallet.address,
					network: ctx.network,
					withdrawals: withdrawals.map(app.presentLstWithdrawal),
				},
				text:
					heading("Open LST withdrawals") +
					(withdrawals.length > 0
						? formatTable(
								["Request", "Amount", "Requested", "Claimable"],
								withdrawals.map((row) => [
									row.requestId.toString(),
									formatAmountShort(row.amount),
									formatTime(row.requestedAt),
									row.claimable ? "now" : `by ${formatTime(row.claimableBy)}`,
								])
							)
						: "  No open withdrawals."),
			};
		}
	);

	transactionCommand<[requestId?: string], { asset: string }>(
		program
			.command("lst-claim")
			.description("Collect LST redemptions that are ready but not paid out")
			.argument(
				"[request-id]",
				"One request from lst-withdrawals; default: all that are ready"
			)
			.option(...ASSET_OPTION, "STRK")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lst-claim --simulate
  $ starkfi lst-claim 10809
  $ starkfi lst-claim -a WBTC`
			),
		({ app, ctx, args: [requestId], options }) =>
			app.prepareLstClaim(ctx, { asset: options.asset, requestId })
	);
}
