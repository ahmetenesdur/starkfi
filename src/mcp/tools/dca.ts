import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import {
	prepareDcaCancel,
	prepareDcaCreate,
	presentDcaPreview,
	previewDca,
} from "../../services/dca/operations.js";
import { DCA_STATUSES, getDcaOrders, presentDcaOrders } from "../../services/dca/orders.js";
import { DCA_PROVIDERS } from "../../services/dca/providers.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";
import { addressInput } from "./wallet.js";

const sellToken = z.string().describe("Token to sell, such as 'STRK'");
const buyToken = z.string().describe("Token to buy, such as 'USDC'");
const provider = z.enum(DCA_PROVIDERS).optional();

// Only a person can accept a higher price impact, in a terminal, so it is not an input.
export function registerDcaTools(tools: ToolRegistry): void {
	tools.query(
		"dca",
		"dca_preview",
		{
			title: "Preview a recurring buy",
			description:
				"Quote one cycle of a recurring buy (DCA) at the current price: expected output and price impact, and for ekubo the fee of the pool, which the impact includes. Use it before dca_create. Needs no wallet.",
			input: {
				sell_amount_per_cycle: z
					.string()
					.describe("Amount to sell per cycle, such as '10'"),
				sell_token: sellToken,
				buy_token: buyToken,
				provider: provider.describe("Default: avnu"),
			},
		},
		async (input) =>
			presentDcaPreview(
				await previewDca(await openWallet("public"), {
					amountPerCycle: input.sell_amount_per_cycle,
					sellToken: input.sell_token,
					buyToken: input.buy_token,
					provider: input.provider,
				})
			)
	);

	tools.transaction(
		"dca",
		"dca_create",
		{
			title: "Create a recurring buy",
			description:
				"Create a recurring buy (DCA): sell a fixed amount of one token for another at regular intervals. " +
				"avnu buys once per cycle, 2 to 1000 times, every hour (PT1H) to every 30 days (P30D); the tokens stay in the wallet until each purchase and must be kept there. " +
				"ekubo takes the total now and sells it evenly over cycles x frequency; bought tokens stay in the order until dca_cancel collects them, and only some pairs have a pool for it. " +
				"Call dca_preview first. An order whose cycles lose 15% of their value or more is refused with PRICE_IMPACT_TOO_HIGH, and one without a known price with PRICE_UNAVAILABLE; only the user can create such an order, in a terminal.",
			input: {
				sell_amount: z
					.string()
					.describe("Total to sell, a multiple of amount_per_cycle, such as '100'"),
				sell_token: sellToken,
				buy_token: buyToken,
				amount_per_cycle: z.string().describe("Amount to sell per cycle, such as '10'"),
				frequency: z
					.string()
					.optional()
					.describe(
						"Time between cycles as an ISO 8601 duration: 'PT1H' (hourly), 'P1D' (daily, the default), 'P1W' (weekly). Months and years are not accepted"
					),
				provider: provider.describe("Default: avnu"),
			},
		},
		(ctx, input) =>
			prepareDcaCreate(ctx, {
				sellAmount: input.sell_amount,
				sellToken: input.sell_token,
				buyToken: input.buy_token,
				amountPerCycle: input.amount_per_cycle,
				frequency: input.frequency,
				provider: input.provider,
			})
	);

	tools.query(
		"dca",
		"dca_list",
		{
			title: "List recurring buys",
			description:
				"List the recurring buys (DCA orders) of the connected wallet, or of any other account. " +
				"Status ENDED means an Ekubo order is over and the tokens under 'returnable' wait to be collected with dca_cancel. " +
				"Orders of providers listed under 'unavailable' could not be read; do not conclude there are none.",
			input: {
				status: z.enum(DCA_STATUSES).optional().describe("Default: all orders"),
				provider: provider.describe("Default: both"),
				page: z.number().optional().describe("Page, starting at 0"),
				size: z
					.number()
					.optional()
					.describe("Orders per page and provider, 1 to 25. Default: 20"),
				address: addressInput,
			},
		},
		async ({ address, ...request }) =>
			presentDcaOrders(await getDcaOrders(await openWallet("account", { address }), request))
	);

	tools.transaction(
		"dca",
		"dca_cancel",
		{
			title: "Cancel a recurring buy",
			description:
				"Cancel an open recurring buy (DCA order) of the connected wallet. At AVNU the unsold tokens are still in the wallet. At Ekubo this pays out the bought and the unsold tokens, and it is also how the proceeds of an ENDED order are collected.",
			input: {
				order_id: z.string().optional().describe("'id' or 'nftId' from dca_list"),
				order_address: z
					.string()
					.optional()
					.describe("AVNU only: 'orderAddress' from dca_list, instead of order_id"),
				provider: provider.describe("Default: told by the ID"),
			},
		},
		(ctx, { order_id, order_address, provider: requested }) => {
			const order = order_id ?? order_address;
			if (order === undefined || (order_id !== undefined && order_address !== undefined)) {
				throw new StarkfiError(
					ErrorCode.INVALID_INPUT,
					"Pass either order_id or order_address."
				);
			}
			return prepareDcaCancel(ctx, { order, provider: requested });
		}
	);
}
