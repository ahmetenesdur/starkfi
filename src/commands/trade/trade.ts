import type { Command } from "commander";
import { queryCommand, transactionCommand } from "../../cli/run.js";
import { truncateDecimals } from "../../lib/amounts.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";

const PROVIDER = [
	"-p, --provider <name>",
	"fibrous, avnu, ekubo, or auto for the best of them (default: auto)",
] as const;
const SLIPPAGE = [
	"-s, --slippage <percent>",
	"How far the output may fall short of the quote (default: 1)",
] as const;
const MAX_PRICE_IMPACT = [
	"--max-price-impact <percent>",
	"Refuse a swap that loses this much of its value or more (default: 15)",
] as const;

interface QuoteFlags {
	provider?: string;
	slippage?: string;
}

interface SwapFlags extends QuoteFlags {
	maxPriceImpact?: string;
}

export function registerTradeCommands(program: Command): void {
	queryCommand<[amount: string, from: string, to: string], QuoteFlags>(
		program
			.command("quote")
			.description("Show what a swap would return; needs no wallet")
			.argument("<amount>", "Amount to sell")
			.argument("<from>", "Token to sell, such as USDC")
			.argument("<to>", "Token to buy, such as ETH")
			.option(...PROVIDER)
			.option(...SLIPPAGE)
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi quote 0.1 ETH USDC
  $ starkfi quote 100 USDC STRK --provider avnu --json`
			),
		async ({ app, args: [amount, from, to], options, status }) => {
			status("Getting quotes...");
			const quotes = await app.getSwapQuotes(await app.openWallet("public"), {
				amount,
				from,
				to,
				...options,
			});
			const data = app.presentSwapQuotes(quotes);
			return {
				data,
				text: [
					heading(`${data.amountIn} ${data.tokenIn} to ${data.tokenOut}`),
					formatTable(
						["Provider", "Returns", "At least", "Price impact"],
						data.quotes.map((quote) => [
							quote.provider,
							`${truncateDecimals(quote.amountOut)} ${data.tokenOut}`,
							`${truncateDecimals(quote.minReceived)} ${data.tokenOut}`,
							quote.priceImpactPercent === null
								? "unknown"
								: `${quote.priceImpactPercent}%`,
						])
					),
					"",
					formatFields({
						slippage: `${data.slippagePercent}%`,
						noQuote: data.failedProviders?.join(" "),
						note: data.note,
					}),
				].join("\n"),
			};
		}
	);

	transactionCommand<[amount: string, from: string, to: string], SwapFlags>(
		program
			.command("trade")
			.description("Swap one token for another")
			.argument("<amount>", 'Amount to sell, or "max"')
			.argument("<from>", "Token to sell, such as USDC")
			.argument("<to>", "Token to buy, such as ETH")
			.option(...PROVIDER)
			.option(...SLIPPAGE)
			.option(...MAX_PRICE_IMPACT)
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi trade 0.1 ETH USDC --simulate
  $ starkfi trade 100 USDC STRK --provider avnu
  $ starkfi trade max USDC ETH --slippage 0.5`
			),
		({ app, ctx, args: [amount, from, to], options }) =>
			app.prepareSwap(ctx, { amount, from, to, ...swapOptions(options) })
	);

	transactionCommand<[pairs: string], SwapFlags>(
		program
			.command("multi-swap")
			.description("Make 2 or 3 swaps in one transaction")
			.argument("<pairs>", 'Swaps in quotes: "100 USDC>ETH, 50 USDC>STRK"')
			.option(...PROVIDER)
			.option(...SLIPPAGE)
			.option(...MAX_PRICE_IMPACT)
			.addHelpText(
				"after",
				`
Write each swap as "100 USDC>ETH" and separate them with commas. The quotes keep the shell
from taking > as a redirection. Either all swaps happen or none.

Examples:
  $ starkfi multi-swap "100 USDC>ETH, 50 USDC>STRK" --simulate
  $ starkfi multi-swap "0.1 ETH>USDC, 500 STRK>USDC" --slippage 0.5`
			),
		({ app, ctx, args: [pairs], options }) =>
			app.prepareMultiSwap(ctx, {
				swaps: app.parseSwapPairs(pairs),
				...swapOptions(options),
			})
	);

	transactionCommand<[], SwapFlags & { target: string }>(
		program
			.command("portfolio-rebalance")
			.description("Swap the wallet's tokens to reach a target allocation")
			.requiredOption(
				"--target <allocation>",
				'Percent per token, 100 in total: "50 ETH, 30 USDC, 20 STRK"'
			)
			.option(...PROVIDER)
			.option(...SLIPPAGE)
			.option(...MAX_PRICE_IMPACT)
			.addHelpText(
				"after",
				`
Every token in the wallet counts, and tokens that the target does not name are sold,
liquid staking tokens such as xSTRK included. To keep a token, give it a share.
Staked and supplied funds are not touched. All swaps happen in one transaction.
Differences below $1 are left alone. Of the token that pays network fees, about $1 per swap
is kept.

Examples:
  $ starkfi portfolio-rebalance --target "50 ETH, 30 USDC, 20 STRK" --simulate
  $ starkfi portfolio-rebalance --target "60 ETH, 40 STRK" --slippage 0.5`
			),
		({ app, ctx, options }) =>
			app.prepareRebalance(ctx, { target: options.target, ...swapOptions(options) })
	);
}

/** The options of a swap without the command's other flags, such as --simulate. */
function swapOptions({ provider, slippage, maxPriceImpact }: SwapFlags): SwapFlags {
	return { provider, slippage, maxPriceImpact };
}
