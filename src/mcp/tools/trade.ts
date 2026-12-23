import { z } from "zod";
import { prepareRebalance } from "../../services/rebalance/rebalance.js";
import { SWAP_PROVIDERS } from "../../services/swap/providers.js";
import { getMultiSwapQuotes, getSwapQuotes, presentSwapQuotes } from "../../services/swap/quote.js";
import { prepareMultiSwap, prepareSwap } from "../../services/swap/swap.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";

const pairInput = {
	from_token: z.string().describe("Token to sell: a symbol such as 'USDC', or an address"),
	to_token: z.string().describe("Token to buy: a symbol such as 'ETH', or an address"),
};

const swapOptions = (auto: string) => ({
	provider: z
		.enum([...SWAP_PROVIDERS, "auto"])
		.optional()
		.describe(`Where to swap. 'auto' ${auto}. Default: auto`),
	// Only a person can accept more, in a terminal: a misled agent must not be able to trade
	// at any price. The same goes for the price impact, which is not an input at all.
	slippage: z
		.number()
		.max(5)
		.optional()
		.describe("Percent the output may fall short of the quote. Default: 1, at most 5"),
});
const quoteOptions = swapOptions("asks all; their network fees differ too, and are not included");
const tradeOptions = swapOptions("asks all and takes the best result after network fees");

const swapsInput = (amount: string) =>
	z
		.array(z.strictObject({ amount: z.string().describe(amount), ...pairInput }))
		.min(2)
		.max(3)
		.describe("2 or 3 swaps");

interface SwapItem {
	amount: string;
	from_token: string;
	to_token: string;
}

const toPair = ({ amount, from_token, to_token }: SwapItem) => ({
	amount,
	from: from_token,
	to: to_token,
});

export function registerTradeTools(tools: ToolRegistry): void {
	tools.query(
		"trade",
		"get_swap_quote",
		{
			title: "Swap quote",
			description:
				"Show what a swap would return: the expected and the least output, and the price impact, which is the value lost against market prices. Needs no wallet. Call it before swap_tokens and show the user the result.",
			input: {
				amount: z.string().describe("Amount to sell, such as '0.1'"),
				...pairInput,
				...quoteOptions,
			},
		},
		async ({ provider, slippage, ...pair }) =>
			presentSwapQuotes(
				await getSwapQuotes(await openWallet("public"), {
					...toPair(pair),
					provider,
					slippage,
				})
			)
	);

	tools.transaction(
		"trade",
		"swap_tokens",
		{
			title: "Swap tokens",
			description:
				"Swap one token for another. Simulate it first. A swap that loses 15% of its value or more is refused with PRICE_IMPACT_TOO_HIGH; only the user can make such a swap, in a terminal.",
			input: {
				amount: z.string().describe("Amount to sell, such as '0.1', or 'max'"),
				...pairInput,
				...tradeOptions,
			},
		},
		(ctx, { provider, slippage, ...pair }) =>
			prepareSwap(ctx, { ...toPair(pair), provider, slippage })
	);

	tools.query(
		"trade",
		"get_multi_swap_quote",
		{
			title: "Quotes for several swaps",
			description:
				"Quote 2 or 3 swaps at once, each on its own. Needs no wallet. Call it before multi_swap and show the user the result.",
			input: { swaps: swapsInput("Amount to sell, such as '0.1'"), ...quoteOptions },
		},
		async ({ swaps, ...options }) => {
			const quotes = await getMultiSwapQuotes(await openWallet("public"), {
				swaps: swaps.map(toPair),
				...options,
			});
			return { swaps: quotes.map(presentSwapQuotes) };
		}
	);

	tools.transaction(
		"trade",
		"multi_swap",
		{
			title: "Several swaps in one transaction",
			description:
				"Make 2 or 3 swaps in one transaction: either all of them happen or none. For a single swap use swap_tokens. Simulate it first.",
			input: {
				swaps: swapsInput("Amount to sell, such as '0.1', or 'max'"),
				...tradeOptions,
			},
		},
		(ctx, { swaps, ...options }) =>
			prepareMultiSwap(ctx, { swaps: swaps.map(toPair), ...options })
	);

	tools.transaction(
		"trade",
		"rebalance_portfolio",
		{
			title: "Rebalance the wallet",
			description:
				"Swap the wallet's tokens in one transaction so that each has its target share of the total value. Tokens the target does not name are sold completely, liquid staking tokens such as xSTRK included; to keep one, give it a share. Staked and supplied funds are not touched. Check get_balance first, simulate, and show the user every swap.",
			input: {
				target: z
					.string()
					.describe("Percent per token, 100 in total: '50 ETH, 30 USDC, 20 STRK'"),
				...tradeOptions,
			},
		},
		prepareRebalance
	);
}
