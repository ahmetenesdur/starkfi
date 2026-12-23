import { text as readAll } from "node:stream/consumers";
import type { Command } from "commander";
import { queryCommand, transactionCommand } from "../../cli/run.js";
import { formatAmount } from "../../lib/amounts.js";
import { formatFields, heading } from "../../lib/format.js";
import { canPrompt, promptSecret } from "../../lib/prompt.js";

const TOKEN_OPTION = [
	"--token <symbol>",
	"Fail unless your Tongo contract holds this token",
] as const;

const SETUP_TITLES = {
	created: "Tongo key created",
	imported: "Tongo key stored",
	encrypted: "Tongo key encrypted",
	unchanged: "Confidential transfers are set up",
};

export function registerConfidentialCommands(program: Command): void {
	queryCommand<[], { keyStdin?: boolean; generate?: boolean; contract?: string }>(
		program
			.command("conf-setup")
			.description("Store your Tongo key, encrypted, for confidential transfers")
			.option("--generate", "Create a new key")
			.option("--key-stdin", "Read the key from standard input")
			.option("--contract <address>", "Tongo v1 contract (default: the one for USDC)")
			.addHelpText(
				"after",
				`
Without --generate or --key-stdin the key is asked for without showing it. If a key is
stored already it is kept: a key that an earlier version stored unencrypted is encrypted,
and --contract changes the contract it is used with.

The key controls your confidential balance and nobody can restore it: back up the file
and the password. STARKFI_TONGO_KEY, if set, is used instead of the file.

Each Tongo contract holds one token. Contracts for other tokens are listed under v1 at
https://docs.tongo.cash/protocol/contracts.html

Examples:
  $ starkfi conf-setup --generate
  $ pass show tongo/key | starkfi conf-setup --key-stdin`
			),
		async ({ app, options, status }) => {
			let key: string | undefined;
			if (options.keyStdin) key = await readAll(process.stdin);
			else if (!options.generate && !app.hasTongoKey() && canPrompt()) {
				key = await promptSecret("Tongo private key (hidden): ");
			}
			status("Checking the Tongo contract...");
			const setup = await app.setupConfidential(await app.openWallet("public"), {
				key,
				generate: options.generate,
				contract: options.contract,
			});
			const data = {
				address: setup.address,
				token: setup.contract.token.symbol,
				contract: setup.contract.address,
				keyFile: setup.file,
				key: setup.key,
				audited: setup.contract.audited,
			};
			const { key: outcome, audited, ...fields } = data;
			return {
				data,
				text: [
					heading(SETUP_TITLES[outcome]),
					formatFields(fields),
					"",
					...(outcome === "created"
						? [
								"  Back up the key file and remember its password. Nobody can restore them.",
							]
						: []),
					"  Others send confidential transfers to the address above.",
					...(audited
						? ["  The contract has an auditor, who can decrypt balances and transfers."]
						: []),
				].join("\n"),
			};
		}
	);

	queryCommand(
		program
			.command("conf-balance")
			.description("Show your confidential balance, decrypted on this machine")
			.addHelpText("after", "\nExample:\n  $ starkfi conf-balance --json"),
		async ({ app, status }) => {
			status("Reading the balance...");
			const result = await app.getConfidentialBalance(await app.openWallet("public"));
			const data = app.presentConfidentialBalance(result);
			return {
				data,
				text: result
					? [
							heading("Confidential balance"),
							formatFields({
								address: result.address,
								balance: formatAmount(result.balance),
								pending: formatAmount(result.pending),
							}),
							...(result.pending.isZero()
								? []
								: [
										"",
										"  'starkfi conf-rollover' makes the pending part spendable.",
									]),
						].join("\n")
					: undefined,
			};
		}
	);

	transactionCommand<[amount: string], { token?: string }>(
		program
			.command("conf-fund")
			.description("Move public tokens into your confidential balance")
			.argument("<amount>", 'Amount, or "max"')
			.option(...TOKEN_OPTION)
			.addHelpText(
				"after",
				`
The amount is public; only later transfers hide it.

Examples:
  $ starkfi conf-fund 100
  $ starkfi conf-fund 50 --token USDC --simulate`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareConfidentialFund(ctx, { amount, token: options.token })
	);

	transactionCommand<
		[amount: string],
		{ recipient?: string; recipientX?: string; recipientY?: string; token?: string }
	>(
		program
			.command("conf-transfer")
			.description("Send tokens to another Tongo account without revealing the amount")
			.argument("<amount>", 'Amount, or "max"')
			.option("--recipient <address>", "Recipient's Tongo address (not a Starknet address)")
			.option("--recipient-x <x>", "Recipient's public key, x coordinate")
			.option("--recipient-y <y>", "Recipient's public key, y coordinate")
			.option(...TOKEN_OPTION)
			.addHelpText(
				"after",
				`
Name the recipient by --recipient, or by both coordinates. They must use the same Tongo
contract, and see their address with 'starkfi conf-balance'.

Example:
  $ starkfi conf-transfer 50 --recipient ttow72yFrUNWPjLtiaMCdsWHmxxJdEaS5uziZBUxTqju`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareConfidentialTransfer(ctx, { amount, ...options })
	);

	transactionCommand<[amount: string], { to?: string; token?: string }>(
		program
			.command("conf-withdraw")
			.description("Turn confidential balance back into public tokens")
			.argument("<amount>", 'Amount, or "max"')
			.option("--to <address>", "Starknet address to pay (default: your account)")
			.option(...TOKEN_OPTION)
			.addHelpText(
				"after",
				`
The amount and the receiving address are public.

Examples:
  $ starkfi conf-withdraw 100
  $ starkfi conf-withdraw 50 --to 0x04a3... --simulate`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareConfidentialWithdraw(ctx, { amount, to: options.to, token: options.token })
	);

	transactionCommand<[], { to?: string }>(
		program
			.command("conf-ragequit")
			.description("Withdraw the entire spendable confidential balance")
			.option("--to <address>", "Starknet address to pay (default: your account)")
			.addHelpText(
				"after",
				`
A pending balance is not included; run 'starkfi conf-rollover' first.

Example:
  $ starkfi conf-ragequit --simulate`
			),
		({ app, ctx, options }) => app.prepareConfidentialRagequit(ctx, { to: options.to })
	);

	transactionCommand(
		program
			.command("conf-rollover")
			.description("Make received confidential transfers spendable")
			.addHelpText("after", "\nExample:\n  $ starkfi conf-rollover"),
		({ app, ctx }) => app.prepareConfidentialRollover(ctx)
	);
}
