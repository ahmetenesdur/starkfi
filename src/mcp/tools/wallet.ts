import { z } from "zod";
import { getBalances } from "../../services/tokens/balances.js";
import { listTokens, resolveToken } from "../../services/tokens/tokens.js";
import { prepareSend } from "../../services/tokens/transfer.js";
import { getTransactionStatus } from "../../services/tx/status.js";
import { openWallet } from "../../services/wallet/context.js";
import { deployAccount } from "../../services/wallet/deploy.js";
import type { ToolRegistry } from "../registry.js";

/** Reused by every tool that can read another account. */
export const addressInput = z
	.string()
	.optional()
	.describe("Another account to read (0x...). Default: the connected wallet");

export function registerWalletTools(tools: ToolRegistry): void {
	tools.query(
		"wallet",
		"get_balance",
		{
			title: "Token balances",
			description:
				"Get token balances of the connected wallet, or of any other account. Tokens StarkFi does not list are missing. Tokens listed under 'unavailable' could not be read; do not treat them as zero.",
			input: {
				token: z
					.string()
					.optional()
					.describe(
						"One token symbol, such as 'STRK'. Default: all tokens StarkFi lists that have a balance"
					),
				address: addressInput,
			},
		},
		async ({ token, address }) => {
			const ctx = await openWallet("account", { address });
			const tokens = token ? [resolveToken(token, ctx.chainId)] : listTokens(ctx.chainId);
			const { amounts, unavailable } = await getBalances(ctx, tokens);
			return {
				network: ctx.network,
				address: ctx.wallet.address,
				balances: tokens.flatMap(({ address: contract, symbol, name }) => {
					const amount = amounts.get(contract);
					return amount && (token || !amount.isZero())
						? [{ symbol, name, balance: amount.toUnit() }]
						: [];
				}),
				...(unavailable.length
					? { unavailable: unavailable.map(({ symbol }) => symbol) }
					: {}),
			};
		}
	);

	tools.query(
		"wallet",
		"get_tx_status",
		{
			title: "Transaction status",
			description:
				"Check whether a transaction is confirmed, reverted or still pending. Use it after a TX_PENDING error, before sending anything again.",
			input: { hash: z.string().describe("Transaction hash (0x...)") },
		},
		async ({ hash }) => getTransactionStatus(await openWallet("public"), hash)
	);

	tools.command(
		"wallet",
		"deploy_account",
		{
			title: "Deploy the account",
			description:
				"Deploy the wallet's account contract without doing anything else. Rarely needed: the first transaction deploys the account on its own, and simulations work before.",
			input: {},
		},
		async (_input, until) => deployAccount(await openWallet("sign"), { until })
	);

	tools.transaction(
		"wallet",
		"send_tokens",
		{
			title: "Send tokens",
			description: "Transfer tokens to a Starknet address. Transfers cannot be undone.",
			input: {
				amount: z.string().describe("Amount, such as '0.1', or 'max'"),
				token: z.string().describe("Token symbol, such as 'STRK'"),
				recipient: z.string().describe("Recipient address (0x...)"),
			},
		},
		prepareSend
	);
}
