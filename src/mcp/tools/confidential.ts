import { z } from "zod";
import {
	getConfidentialBalance,
	prepareConfidentialFund,
	prepareConfidentialRagequit,
	prepareConfidentialRollover,
	prepareConfidentialTransfer,
	prepareConfidentialWithdraw,
	presentConfidentialBalance,
} from "../../services/confidential/confidential.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";

const token = z
	.string()
	.optional()
	.describe(
		"Only a check: fails unless the configured contract holds this token. Leave it out to use the contract's token"
	);
const to = z
	.string()
	.optional()
	.describe("Starknet address to pay (0x...). Default: the connected wallet");

/**
 * No tool takes, returns or sets up the Tongo key: whatever passes through a tool call
 * reaches the model and its provider. Setup happens in a terminal, with conf-setup.
 */
export function registerConfidentialTools(tools: ToolRegistry): void {
	tools.query(
		"confidential",
		"confidential_balance",
		{
			title: "Confidential balance",
			description:
				"Get the user's confidential (Tongo) balance, their Tongo address and the token. 'pending' was received but is spendable only after confidential_rollover. " +
				"If this fails with CONFIDENTIAL_NOT_CONFIGURED, the user has to run 'starkfi conf-setup' in a terminal; never ask them for the Tongo key.",
			input: {},
		},
		async () =>
			presentConfidentialBalance(await getConfidentialBalance(await openWallet("public")))
	);

	tools.transaction(
		"confidential",
		"confidential_fund",
		{
			title: "Fund the confidential account",
			description:
				"Move public tokens from the wallet into the user's confidential balance. The amount is public. Check the token with confidential_balance first.",
			input: { amount: z.string().describe("Amount, such as '100', or 'max'"), token },
		},
		prepareConfidentialFund
	);

	tools.transaction(
		"confidential",
		"confidential_transfer",
		{
			title: "Confidential transfer",
			description:
				"Send tokens from the confidential balance to another Tongo account; the amount is encrypted on chain. " +
				"The recipient is a Tongo address or public key, not a Starknet address, and must use the same Tongo contract. Transfers cannot be undone.",
			input: {
				amount: z.string().describe("Amount, such as '50', or 'max'"),
				recipient: z.string().optional().describe("Recipient's Tongo address (base58)"),
				recipient_x: z
					.string()
					.optional()
					.describe("Instead of recipient: x coordinate of their public key"),
				recipient_y: z
					.string()
					.optional()
					.describe("y coordinate, together with recipient_x"),
				token,
			},
		},
		(ctx, { recipient_x, recipient_y, ...input }) =>
			prepareConfidentialTransfer(ctx, {
				...input,
				recipientX: recipient_x,
				recipientY: recipient_y,
			})
	);

	tools.transaction(
		"confidential",
		"confidential_withdraw",
		{
			title: "Withdraw from the confidential account",
			description:
				"Turn confidential balance back into public tokens. The amount and the receiving address are public. A pending balance needs confidential_rollover first.",
			input: { amount: z.string().describe("Amount, such as '100', or 'max'"), to, token },
		},
		prepareConfidentialWithdraw
	);

	tools.transaction(
		"confidential",
		"confidential_ragequit",
		{
			title: "Withdraw everything confidential",
			description:
				"Withdraw the entire spendable confidential balance to a public address. A pending balance is not included; run confidential_rollover first.",
			input: { to },
		},
		prepareConfidentialRagequit
	);

	tools.transaction(
		"confidential",
		"confidential_rollover",
		{
			title: "Roll over pending balance",
			description:
				"Make received confidential transfers (the 'pending' part of confidential_balance) spendable.",
			input: {},
		},
		prepareConfidentialRollover
	);
}
