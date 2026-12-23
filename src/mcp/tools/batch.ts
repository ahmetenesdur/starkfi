import { z } from "zod";
import { batchItemSchema, prepareBatch } from "../../services/batch/batch.js";
import { MAX_OPERATIONS } from "../../services/batch/combine.js";
import type { ToolRegistry } from "../registry.js";

export function registerBatchTools(tools: ToolRegistry): void {
	tools.transaction(
		"trade",
		"batch_execute",
		{
			title: "Run several operations at once",
			description:
				"Run several operations in one transaction: all of them happen, or none. They run in the given order, and a later one can use what an earlier one returns, such as withdrawing from a pool and swapping the tokens. Cheaper and safer than separate transactions. Each loan, and each token supplied to a pool, can change only once per batch, and a Troves withdrawal cannot follow another operation on the same strategy.",
			input: {
				operations: z
					.array(batchItemSchema)
					.min(2)
					.max(MAX_OPERATIONS)
					.describe(
						"Parameters mean the same as in the tools for single operations. Amounts are decimal strings or 'max', tokens are symbols, 'pool' of supply, withdraw, borrow and repay is a Vesu pool name"
					),
			},
		},
		(ctx, { operations }) => prepareBatch(ctx, operations)
	);
}
