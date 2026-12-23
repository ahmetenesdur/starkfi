import { z } from "zod";
import {
	prepareTrovesDeposit,
	prepareTrovesWithdraw,
	type TrovesAmounts,
} from "../../services/troves/operations.js";
import { getTrovesPositions } from "../../services/troves/positions.js";
import { presentTrovesPosition, presentTrovesStrategy } from "../../services/troves/present.js";
import { listTrovesStrategies } from "../../services/troves/strategies.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";
import { addressInput } from "./wallet.js";

const secondAmount = {
	amount2: z
		.string()
		.optional()
		.describe("Amount of the second token. Required when the strategy has two deposit tokens"),
	token2: z
		.string()
		.optional()
		.describe("Second token, such as 'ETH'. Required when the strategy has two deposit tokens"),
};

const toAmounts = ({
	strategy_id,
	...amounts
}: Omit<TrovesAmounts, "strategyId"> & { strategy_id: string }): TrovesAmounts => ({
	strategyId: strategy_id,
	...amounts,
});

export function registerTrovesTools(tools: ToolRegistry): void {
	tools.query(
		"troves",
		"list_troves_strategies",
		{
			title: "Troves strategies",
			description:
				"List the vault strategies of Troves (mainnet only) with APY, TVL, deposit tokens, status and Troves' own risk rating (higher is riskier). open: false means StarkFi makes no deposits into it: Troves takes none, or this version does not know its vault. Use it to find a strategy id before a deposit.",
			input: {},
		},
		async () => ({
			strategies: (await listTrovesStrategies(await openWallet("public"))).map(
				presentTrovesStrategy
			),
		})
	);

	tools.query(
		"troves",
		"get_troves_position",
		{
			title: "Troves positions",
			description:
				"Get an account's positions in Troves strategies and what they are worth in the deposit tokens. Strategies listed under 'unavailable' could not be read; do not treat them as empty.",
			input: {
				strategy_id: z
					.string()
					.optional()
					.describe("One strategy, such as 'evergreen_strk'. Default: all of them"),
				address: addressInput,
			},
		},
		async ({ strategy_id, address }) => {
			const ctx = await openWallet("account", { address });
			const { positions, unavailable } = await getTrovesPositions(ctx, strategy_id);
			return {
				address: ctx.wallet.address,
				network: ctx.network,
				positions: positions.map(presentTrovesPosition),
				...(unavailable.length > 0 ? { unavailable } : {}),
			};
		}
	);

	tools.transaction(
		"troves",
		"troves_deposit",
		{
			title: "Deposit into a Troves strategy",
			description:
				"Deposit tokens into a Troves strategy. Call list_troves_strategies first for the id and the deposit tokens. A strategy with two deposit tokens needs amount2 and token2; it takes both in its current ratio, up to the amounts given.",
			input: {
				strategy_id: z.string().describe("Strategy id from list_troves_strategies"),
				amount: z.string().describe("Amount, such as '100', or 'max'"),
				token: z
					.string()
					.optional()
					.describe(
						"Token of 'amount'; one of the strategy's deposit tokens. Default: STRK"
					),
				...secondAmount,
			},
		},
		(ctx, input) => prepareTrovesDeposit(ctx, toAmounts(input))
	);

	tools.transaction(
		"troves",
		"troves_withdraw",
		{
			title: "Withdraw from a Troves strategy",
			description:
				"Withdraw tokens from a Troves strategy. Call get_troves_position first for what is there. Some strategies pay out later instead of in the transaction; the result's note says so. A strategy with two tokens needs amount2 and token2, unless amount is 'max'.",
			input: {
				strategy_id: z.string().describe("Strategy id from get_troves_position"),
				amount: z
					.string()
					.describe(
						"Amount of the token (not of shares), such as '50', or 'max' for everything"
					),
				token: z
					.string()
					.optional()
					.describe(
						"Token of 'amount'; one of the strategy's deposit tokens. Default: STRK"
					),
				...secondAmount,
			},
		},
		(ctx, input) => prepareTrovesWithdraw(ctx, toAmounts(input))
	);
}
