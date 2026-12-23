import type { Command } from "commander";
import { queryCommand, transactionCommand } from "../../cli/run.js";
import { formatAmount, formatAmountShort } from "../../lib/amounts.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";

const PROVIDER_OPTION = ["--provider <name>", "avnu or ekubo"] as const;

export function registerDcaCommands(program: Command): void {
	queryCommand<[amount: string, sell: string, buy: string], { provider?: string }>(
		program
			.command("dca-preview")
			.description("Quote one cycle of a recurring buy at the current price")
			.argument("<amount>", "Amount to sell per cycle")
			.argument("<sell_token>", "Token to sell, such as STRK")
			.argument("<buy_token>", "Token to buy, such as USDC")
			.option(PROVIDER_OPTION[0], `${PROVIDER_OPTION[1]} (default: avnu)`)
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi dca-preview 10 STRK USDC
  $ starkfi dca-preview 100 STRK ETH --provider ekubo --json`
			),
		async ({ app, args: [amountPerCycle, sellToken, buyToken], options, status }) => {
			status("Getting a quote...");
			const preview = await app.previewDca(await app.openWallet("public"), {
				amountPerCycle,
				sellToken,
				buyToken,
				provider: options.provider,
			});
			const { provider, sell, buy, priceImpactPercent, poolFeePercent } = preview;
			return {
				data: app.presentDcaPreview(preview),
				text: formatFields({
					provider,
					sellAmountPerCycle: formatAmount(sell),
					expectedOutput: formatAmount(buy),
					priceImpact: priceImpactPercent === null ? "unknown" : `${priceImpactPercent}%`,
					poolFee: poolFeePercent === null ? null : `${poolFeePercent}%, included above`,
				}),
			};
		}
	);

	transactionCommand<
		[amount: string, sell: string, buy: string],
		{ perCycle: string; frequency: string; provider?: string; maxPriceImpact?: string }
	>(
		program
			.command("dca-create")
			.description("Buy a token at regular intervals")
			.argument("<amount>", "Total to sell; a multiple of the amount per cycle")
			.argument("<sell_token>", "Token to sell, such as STRK")
			.argument("<buy_token>", "Token to buy, such as USDC")
			.requiredOption("--per-cycle <amount>", "Amount to sell per cycle")
			.option(
				"--frequency <duration>",
				"Time between cycles: PT1H (hourly), P1D (daily), P1W (weekly), ...",
				"P1D"
			)
			.option(PROVIDER_OPTION[0], `${PROVIDER_OPTION[1]} (default: avnu)`)
			.option(
				"--max-price-impact <percent>",
				"Refuse an order whose cycles lose this much of their value or more (default: 15)"
			)
			.addHelpText(
				"after",
				`
Providers:
  avnu   Buys once per cycle, 2 to 1000 times, every hour (PT1H) to every 30 days (P30D).
         The tokens stay in your wallet until each purchase.
  ekubo  Takes the total now and sells it evenly over cycles x frequency; any frequency.
         Bought tokens stay in the order until you collect them with dca-cancel.

Examples:
  $ starkfi dca-create 100 STRK USDC --per-cycle 10
  $ starkfi dca-create 1200 USDC ETH --per-cycle 100 --frequency P1W --simulate`
			),
		({ app, ctx, args: [sellAmount, sellToken, buyToken], options }) =>
			app.prepareDcaCreate(ctx, {
				sellAmount,
				sellToken,
				buyToken,
				amountPerCycle: options.perCycle,
				frequency: options.frequency,
				provider: options.provider,
				maxPriceImpact: options.maxPriceImpact,
			})
	);

	queryCommand<
		[],
		{ status?: string; provider?: string; page: string; size: string; address?: string }
	>(
		program
			.command("dca-list")
			.description("List recurring buys")
			.option("--status <status>", "Only ACTIVE, CLOSED or INDEXING orders")
			.option(PROVIDER_OPTION[0], `${PROVIDER_OPTION[1]} (default: both)`)
			.option("--page <number>", "Page, starting at 0", "0")
			.option("--size <number>", "Orders per page and provider, up to 25", "20")
			.option("-a, --address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Status:
  ACTIVE    Still buying
  ENDED     Over, but the bought tokens wait in the order; collect them with dca-cancel
  CLOSED    Completed or cancelled
  INDEXING  Just created

Ekubo orders have no cycles; that column shows the fee of their pool instead.

Examples:
  $ starkfi dca-list
  $ starkfi dca-list --status ACTIVE --provider avnu --json`
			),
		async ({ app, options, status }) => {
			status("Reading orders...");
			const { address, ...request } = options;
			const ctx = await app.openWallet("account", { address });
			const list = await app.getDcaOrders(ctx, request);
			const { orders, unavailable, more } = list;
			return {
				data: app.presentDcaOrders(list),
				text: [
					heading("Recurring buys"),
					orders.length > 0
						? formatTable(
								["ID", "Sold", "Of", "Bought", "Cycles", "Ends", "Status"],
								orders.map((order) => [
									// The start of a UUID is enough for dca-cancel.
									order.nftId ?? order.id.slice(0, 13),
									formatAmountShort(order.sold, ""),
									formatAmountShort(order.sellAmount),
									formatAmountShort(order.bought),
									order.cycles
										? `${order.cycles.done}/${order.cycles.total}`
										: `ekubo ${order.poolFeePercent}%`,
									order.endDate.toISOString().slice(0, 10),
									order.status,
								])
							)
						: "  No orders.",
					...(more ? ["", `  More orders: --page ${Number(options.page) + 1}`] : []),
					...(unavailable.length > 0
						? ["", `  Could not be read: ${unavailable.join(", ")}`]
						: []),
				].join("\n"),
			};
		}
	);

	transactionCommand<[orderId: string], { provider?: string }>(
		program
			.command("dca-cancel")
			.description("Cancel a recurring buy; at Ekubo this also pays out what it holds")
			.argument("<order_id>", "ID from dca-list, or the order address (AVNU)")
			.option(PROVIDER_OPTION[0], `${PROVIDER_OPTION[1]} (default: told by the ID)`)
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi dca-cancel 8c0d0035-da51-4c92-9700-72bf0c5bdaed
  $ starkfi dca-cancel 0x04f8... --simulate
  $ starkfi dca-cancel 2292471`
			),
		({ app, ctx, args: [order], options }) =>
			app.prepareDcaCancel(ctx, { order, provider: options.provider })
	);
}
