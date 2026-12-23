import type { Command } from "commander";
import { transactionCommand } from "../../cli/run.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { BatchItem } from "../../services/batch/batch.js";

interface Entry {
	type: BatchItem["type"];
	/** Words of the option's value in order; names in brackets may be left out. */
	format: string;
	description: string;
}

/** The option names are the batch item types; `format` maps the words to their parameters. */
const ENTRIES: Entry[] = [
	{ type: "swap", format: "amount from_token to_token", description: 'Swap: "100 USDC ETH"' },
	{ type: "send", format: "amount token to", description: 'Send: "10 STRK 0x04a3..."' },
	{
		type: "stake",
		format: "amount token validator",
		description: 'Stake: "50 STRK karnot", or a pool address',
	},
	{ type: "lst-stake", format: "amount [asset]", description: 'Liquid stake: "50 STRK"' },
	{ type: "lst-redeem", format: "amount [asset]", description: 'Redeem LST shares: "50 STRK"' },
	{
		type: "supply",
		format: "amount token pool",
		description: 'Supply to Vesu: "200 USDC Prime"',
	},
	{
		type: "withdraw",
		format: "amount token pool",
		description: 'Withdraw from Vesu: "200 USDC Prime"',
	},
	{
		type: "borrow",
		format: "collateral_amount collateral_token borrow_amount borrow_token pool",
		description: 'Borrow from Vesu: "0.5 ETH 500 USDC Prime"',
	},
	{
		type: "repay",
		format: "amount token collateral_token pool",
		description: 'Repay Vesu debt: "100 USDC ETH Prime"',
	},
	{
		type: "dca-create",
		format: "sell_amount sell_token buy_token amount_per_cycle [frequency]",
		description: 'Recurring buy: "100 STRK USDC 10 P1D"',
	},
	{
		type: "dca-cancel",
		format: "order_id [provider]",
		description: 'Cancel a recurring buy: "<order id>"',
	},
	{
		type: "troves-deposit",
		format: "amount token strategy_id [amount2] [token2]",
		description: 'Deposit into Troves: "100 STRK <strategy id>"',
	},
	{
		type: "troves-withdraw",
		format: "amount token strategy_id [amount2] [token2]",
		description: 'Withdraw from Troves: "100 STRK <strategy id>"',
	},
];

export function parseBatchEntry({ type, format }: Entry, value: string): BatchItem {
	const words = value.trim().split(/\s+/);
	const names = format.split(" ");
	const required = names.filter((name) => !name.startsWith("["));
	if (words.length < required.length || words.length > names.length || words[0] === "") {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Invalid --${type} "${value}". Expected: "${names.map((name) => (name.startsWith("[") ? name : `<${name}>`)).join(" ")}".`
		);
	}
	const params: Record<string, string> = Object.fromEntries(
		words.map((word, index) => [names[index]!.replace(/[[\]]/g, ""), word])
	);
	// A stake names its pool by validator or by address.
	if (type === "stake" && params.validator?.startsWith("0x")) {
		params.pool = params.validator;
		delete params.validator;
	}
	// The format of each type lists exactly the parameters of its schema.
	return { type, params } as BatchItem;
}

export function registerBatchCommand(program: Command): void {
	const command = program
		.command("batch")
		.description("Run several operations in one transaction: all of them, or none")
		.addHelpText(
			"after",
			`
Operations run in the order you write them, and a later one can use what an
earlier one returns. Every option can be repeated.

Examples:
  $ starkfi batch --swap "0.1 ETH USDC" --stake "50 STRK karnot"
  $ starkfi batch --withdraw "200 USDC Prime" --swap "200 USDC ETH" --simulate`
		);

	// One list for all options keeps the order of the command line.
	const items: BatchItem[] = [];
	for (const entry of ENTRIES) {
		command.option(
			`--${entry.type} <${entry.type === "dca-cancel" ? "order" : "operation"}>`,
			entry.description,
			(value: string) => {
				items.push(parseBatchEntry(entry, value));
			}
		);
	}

	transactionCommand(command, ({ app, ctx }) => app.prepareBatch(ctx, items));
}
