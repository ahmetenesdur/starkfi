import { z } from "zod";
import { prepareDcaCancel, prepareDcaCreate } from "../dca/operations.js";
import { prepareLstRedeem, prepareLstStake } from "../lst/lst.js";
import { prepareStake } from "../staking/operations.js";
import { prepareSwap } from "../swap/swap.js";
import { prepareSend } from "../tokens/transfer.js";
import { prepareTrovesDeposit, prepareTrovesWithdraw } from "../troves/operations.js";
import type { Operation } from "../tx/operation.js";
import {
	prepareLendBorrow,
	prepareLendRepay,
	prepareLendSupply,
	prepareLendWithdraw,
} from "../vesu/lending.js";
import type { WalletContext } from "../wallet/context.js";
import { assertBatchSize, combineOperations } from "./combine.js";

// Descriptions are repeated in every tool listing a model reads, so only names that do
// not explain themselves have one. The batch_execute tool describes the common ones.
const amount = z.string();
const token = z.string();
const pool = z.string();
const strategy_id = z.string();

/** One entry of a batch. The parameters are those of the tool or command of the same name. */
export const batchItemSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("swap"),
		params: z.strictObject({
			amount,
			from_token: token,
			to_token: token,
			// As in the swap tools: only a person can accept more, in a terminal.
			slippage: z.number().max(5).optional(),
		}),
	}),
	z.strictObject({
		type: z.literal("send"),
		params: z.strictObject({ amount, token, to: z.string() }),
	}),
	z.strictObject({
		type: z.literal("stake"),
		params: z.strictObject({
			amount,
			token: token.optional(),
			validator: z.string().optional(),
			pool: z.string().optional().describe("Staking pool address, instead of validator"),
		}),
	}),
	z.strictObject({
		type: z.literal("lst-stake"),
		params: z.strictObject({ amount, asset: token.optional() }),
	}),
	z.strictObject({
		type: z.literal("lst-redeem"),
		params: z.strictObject({ amount, asset: token.optional() }),
	}),
	z.strictObject({
		type: z.literal("supply"),
		params: z.strictObject({ amount, token, pool }),
	}),
	z.strictObject({
		type: z.literal("withdraw"),
		params: z.strictObject({ amount, token, pool }),
	}),
	z.strictObject({
		type: z.literal("borrow"),
		params: z.strictObject({
			collateral_amount: amount,
			collateral_token: token,
			borrow_amount: z.string(),
			borrow_token: token,
			pool,
		}),
	}),
	z.strictObject({
		type: z.literal("repay"),
		params: z.strictObject({ amount, token, collateral_token: token, pool }),
	}),
	z.strictObject({
		type: z.literal("dca-create"),
		params: z.strictObject({
			sell_amount: amount,
			sell_token: token,
			buy_token: token,
			amount_per_cycle: z.string(),
			frequency: z.string().optional(),
			provider: z.string().optional(),
		}),
	}),
	z.strictObject({
		type: z.literal("dca-cancel"),
		params: z.strictObject({
			order_id: z.string(),
			provider: z.string().optional(),
		}),
	}),
	z.strictObject({
		type: z.literal("troves-deposit"),
		params: z.strictObject({
			strategy_id,
			amount,
			token: token.optional(),
			amount2: z.string().optional(),
			token2: token.optional(),
		}),
	}),
	z.strictObject({
		type: z.literal("troves-withdraw"),
		params: z.strictObject({
			strategy_id,
			amount,
			token: token.optional(),
			amount2: z.string().optional(),
			token2: token.optional(),
		}),
	}),
]);

export type BatchItem = z.infer<typeof batchItemSchema>;

export async function prepareBatch(
	ctx: WalletContext,
	items: readonly BatchItem[]
): Promise<Operation> {
	assertBatchSize(items.length);
	return combineOperations(
		ctx,
		items.map((item) => (stepCtx) => prepareItem(stepCtx, item))
	);
}

function prepareItem(ctx: WalletContext, { type, params }: BatchItem): Promise<Operation> {
	switch (type) {
		case "swap":
			return prepareSwap(ctx, {
				amount: params.amount,
				from: params.from_token,
				to: params.to_token,
				slippage: params.slippage,
			});
		case "send":
			return prepareSend(ctx, { ...params, recipient: params.to });
		case "stake":
			return prepareStake(ctx, params);
		case "lst-stake":
			return prepareLstStake(ctx, params);
		case "lst-redeem":
			return prepareLstRedeem(ctx, params);
		case "supply":
			return prepareLendSupply(ctx, params);
		case "withdraw":
			return prepareLendWithdraw(ctx, params);
		case "borrow":
			return prepareLendBorrow(ctx, {
				pool: params.pool,
				collateralAmount: params.collateral_amount,
				collateralToken: params.collateral_token,
				borrowAmount: params.borrow_amount,
				borrowToken: params.borrow_token,
			});
		case "repay":
			return prepareLendRepay(ctx, {
				pool: params.pool,
				amount: params.amount,
				token: params.token,
				collateralToken: params.collateral_token,
			});
		case "dca-create":
			return prepareDcaCreate(ctx, {
				sellAmount: params.sell_amount,
				sellToken: params.sell_token,
				buyToken: params.buy_token,
				amountPerCycle: params.amount_per_cycle,
				frequency: params.frequency,
				provider: params.provider,
			});
		case "dca-cancel":
			return prepareDcaCancel(ctx, { order: params.order_id, provider: params.provider });
		case "troves-deposit":
			return prepareTrovesDeposit(ctx, { strategyId: params.strategy_id, ...params });
		case "troves-withdraw":
			return prepareTrovesWithdraw(ctx, { strategyId: params.strategy_id, ...params });
	}
}
