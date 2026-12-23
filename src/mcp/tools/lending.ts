import { z } from "zod";
import { prepareLendAuto } from "../../services/vesu/auto-rebalance.js";
import {
	prepareLendBorrow,
	prepareLendClose,
	prepareLendRepay,
	prepareLendSupply,
	prepareLendWithdraw,
} from "../../services/vesu/lending.js";
import { monitorPositions, presentLendingMonitor } from "../../services/vesu/monitor.js";
import { listLendingPools, presentLendingPools } from "../../services/vesu/pools.js";
import { getLendingPositions, presentLendingPositions } from "../../services/vesu/positions.js";
import {
	LENDING_QUOTE_ACTIONS,
	presentLendingQuote,
	quoteLendingHealth,
} from "../../services/vesu/quote.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";
import { addressInput } from "./wallet.js";

const HEALTH_FACTOR =
	"Health factor = collateral value × the pair's max LTV / debt value; Vesu can liquidate a loan below 1.";

const pool = z.string().describe("Pool name, such as 'Prime', or its address (0x...)");
const collateralToken = z.string().describe("Collateral token of the loan, such as 'ETH'");
const borrowToken = z.string().describe("Borrowed token, such as 'USDC'");

const filter = {
	pool: z.string().optional().describe("Only this pool, by name or address"),
	collateral_token: z.string().optional().describe("Only this supplied or collateral token"),
	borrow_token: z.string().optional().describe("Only loans of this token"),
};

export function registerLendingTools(tools: ToolRegistry): void {
	tools.query(
		"lending",
		"list_lending_pools",
		{
			title: "Lending pools",
			description:
				"List the Vesu V2 lending pools with their tokens, supply APY, borrow APR and how much is lent out. Use it to find the exact name of a pool before supplying or borrowing; several names are similar. Tokens with canBeBorrowed=false only serve as collateral.",
			input: {
				name: z
					.string()
					.optional()
					.describe("Part of a pool name, or an address. Default: all pools"),
			},
		},
		async ({ name }) =>
			presentLendingPools(await listLendingPools(await openWallet("public"), name))
	);

	tools.query(
		"lending",
		"get_lending_position",
		{
			title: "Lending positions",
			description: `Get what an account has on Vesu: supplied tokens (type 'earn') and loans (type 'borrow') with health factor, LTV and liquidation price. Without inputs it returns everything; each input narrows the selection. A change can take a few seconds to show up; with pool, collateral_token and borrow_token all set, the loan is read from the chain and always current. ${HEALTH_FACTOR} healthFactor null means there is no debt.`,
			input: { ...filter, address: addressInput },
		},
		async ({ address, ...input }) => {
			const ctx = await openWallet("account", { address });
			return presentLendingPositions(ctx, await getLendingPositions(ctx, toFilter(input)));
		}
	);

	tools.transaction(
		"lending",
		"supply_assets",
		{
			title: "Supply to a pool",
			description:
				"Supply tokens to a Vesu pool to earn interest. Only pools from list_lending_pools take new funds; others are refused, because anyone can create a pool. It does not add collateral to a loan; borrow_assets with borrow_amount '0' does that.",
			input: {
				pool,
				amount: z.string().describe("Amount, such as '100', or 'max'"),
				token: z.string().describe("Token to supply, such as 'USDC'"),
			},
		},
		prepareLendSupply
	);

	tools.transaction(
		"lending",
		"withdraw_assets",
		{
			title: "Withdraw from a pool",
			description:
				"Withdraw supplied tokens (positions of type 'earn') from a Vesu pool. It does not touch the collateral of a loan; close_position returns that.",
			input: {
				pool,
				amount: z.string().describe("Amount, such as '50', or 'max' for everything"),
				token: z.string().describe("Token to withdraw, such as 'USDC'"),
			},
		},
		prepareLendWithdraw
	);

	tools.transaction(
		"lending",
		"borrow_assets",
		{
			title: "Borrow against collateral",
			description: `Add collateral to a Vesu pool from list_lending_pools and borrow against it in one transaction. ${HEALTH_FACTOR} A loan that would end at 1 or less is refused. Call it with simulate=true first and show the user the resulting healthFactor.`,
			input: {
				pool,
				collateral_amount: z
					.string()
					.describe(
						"Collateral to add, such as '0.5', or 'max'. '0' borrows against the collateral already in the loan"
					),
				collateral_token: z.string().describe("Collateral token, such as 'ETH'"),
				borrow_amount: z
					.string()
					.describe("Amount to borrow, such as '100'. '0' only adds collateral"),
				borrow_token: z.string().describe("Token to borrow, such as 'USDC'"),
				use_supplied: z
					.boolean()
					.optional()
					.describe(
						"true: take the collateral out of the tokens the user has supplied to this pool instead of the wallet. Only collateral_amount is moved"
					),
			},
		},
		(ctx, input) =>
			prepareLendBorrow(ctx, {
				pool: input.pool,
				collateralAmount: input.collateral_amount,
				collateralToken: input.collateral_token,
				borrowAmount: input.borrow_amount,
				borrowToken: input.borrow_token,
				useSupplied: input.use_supplied,
			})
	);

	tools.transaction(
		"lending",
		"repay_debt",
		{
			title: "Repay a loan",
			description:
				"Repay a Vesu loan in part, or with amount 'max' all of it including the latest interest. The collateral stays in the pool; close_position repays everything and returns it.",
			input: {
				pool,
				amount: z.string().describe("Amount, such as '50', or 'max' for all debt"),
				token: borrowToken,
				collateral_token: collateralToken,
			},
		},
		(ctx, { collateral_token, ...input }) =>
			prepareLendRepay(ctx, { ...input, collateralToken: collateral_token })
	);

	tools.transaction(
		"lending",
		"close_position",
		{
			title: "Close a loan",
			description:
				"Repay all debt of a Vesu loan and take out all its collateral in one transaction. The wallet must hold enough of the borrowed token. It also returns the collateral of a loan that is already repaid.",
			input: { pool, collateral_token: collateralToken, debt_token: borrowToken },
		},
		(ctx, input) =>
			prepareLendClose(ctx, {
				pool: input.pool,
				collateralToken: input.collateral_token,
				borrowToken: input.debt_token,
			})
	);

	tools.query(
		"lending",
		"monitor_lending_position",
		{
			title: "Liquidation risk",
			description: `Check loans on Vesu for liquidation risk, the riskiest first. ${HEALTH_FACTOR} A loan at or below the threshold gets an alert and a recommendation with the exact amount to repay or to add; auto_rebalance_lending carries it out. Without pool and tokens it checks every loan.`,
			input: {
				...filter,
				warning_threshold: z
					.number()
					.optional()
					.describe("Health factor that needs attention. Default: 1.3"),
				address: addressInput,
			},
		},
		async ({ address, warning_threshold, ...input }) => {
			const ctx = await openWallet("account", { address });
			const report = await monitorPositions(ctx, {
				...toFilter(input),
				warningThreshold: warning_threshold,
			});
			return presentLendingMonitor(ctx, report);
		}
	);

	tools.transaction(
		"lending",
		"auto_rebalance_lending",
		{
			title: "Raise a loan's health factor",
			description: `Bring a Vesu loan to a target health factor with the least that is enough: a repayment, or more collateral, both paid from the wallet. ${HEALTH_FACTOR} It is an error when the loan is at the target already.`,
			input: {
				pool,
				collateral_token: collateralToken,
				borrow_token: borrowToken,
				strategy: z
					.enum(["repay", "add-collateral", "auto"])
					.optional()
					.describe(
						"Default: auto, which repays if the wallet can, else adds collateral"
					),
				target_health_factor: z
					.number()
					.optional()
					.describe("Health factor to reach. Default: 1.3"),
			},
		},
		(ctx, input) =>
			prepareLendAuto(ctx, {
				pool: input.pool,
				collateralToken: input.collateral_token,
				borrowToken: input.borrow_token,
				strategy: input.strategy,
				targetHealthFactor: input.target_health_factor,
			})
	);

	tools.query(
		"lending",
		"lending_quote_health",
		{
			title: "Preview a loan's health",
			description: `Show what one change would do to the health factor and LTV of a loan on Vesu, at current prices and without a transaction. It works before the wallet holds the tokens. ${HEALTH_FACTOR} To preview new collateral and a loan together, call borrow_assets with simulate=true.`,
			input: {
				pool,
				collateral_token: collateralToken,
				debt_token: borrowToken,
				action: z
					.enum(LENDING_QUOTE_ACTIONS)
					.describe(
						"borrow or repay the debt token; deposit or withdraw collateral of this loan"
					),
				amount: z.string().describe("Amount of the action, such as '100'"),
				address: addressInput,
			},
		},
		async ({ address, ...input }) =>
			presentLendingQuote(
				await quoteLendingHealth(await openWallet("account", { address }), {
					pool: input.pool,
					collateralToken: input.collateral_token,
					borrowToken: input.debt_token,
					action: input.action,
					amount: input.amount,
				})
			)
	);
}

const toFilter = (input: { pool?: string; collateral_token?: string; borrow_token?: string }) => ({
	pool: input.pool,
	collateralToken: input.collateral_token,
	borrowToken: input.borrow_token,
});
