import chalk from "chalk";
import type { Command } from "commander";
import ora from "ora";
import { formatUsd } from "../lib/amounts.js";
import { mint } from "../lib/brand.js";
import { EXIT, exitCodeFor } from "../lib/errors.js";
import { reportError } from "../lib/explain-error.js";
import { formatFields } from "../lib/format.js";
import { canPrompt, confirm, onQuestion } from "../lib/prompt.js";
import type { ApprovalRequest } from "../services/tx/execute.js";
import type { Operation } from "../services/tx/operation.js";
import type { WalletContext } from "../services/wallet/context.js";
import type * as Runtime from "./runtime.js";

/** Wallet, protocol services and SDKs, handed to every command. */
export type App = typeof Runtime;

/**
 * Loading the SDKs behind the runtime more than doubles the start-up time. A static
 * import would make `--help`, `--version` and usage errors wait for them too.
 */
const loadApp = (): Promise<App> => import("./runtime.js");

export interface Invocation<Args extends unknown[], Options> {
	app: App;
	args: Args;
	options: Options;
	/** Shows what the command is doing, on stderr. */
	status: (text: string) => void;
}

/** The result of a command: `data` for --json, `text` for people (default: the fields of `data`). */
export interface Output {
	data: object;
	text?: string;
	/** Set when the command ran but its answer is a failure, such as a simulation that reverts. */
	exitCode?: number;
}

/** Declares --json and the action of a command that sends no transaction. */
export function queryCommand<Args extends unknown[] = [], Options = object>(
	command: Command,
	read: (invocation: Invocation<Args, Options>) => Promise<Output>
): void {
	command
		.option("--json", "Print the result as one JSON document")
		.action(() => run<Args, Options>(command, read));
}

/**
 * Declares --simulate, --json and the action of a command that sends one
 * transaction. The command only prepares the operation; limits, approval,
 * simulation, sending and confirmation are the same for all of them.
 *
 * `read` answers without a transaction when the options ask for none, such as
 * `rewards` without --claim; it returns undefined to go on with the transaction.
 */
export function transactionCommand<Args extends unknown[] = [], Options = object>(
	command: Command,
	prepare: (invocation: Invocation<Args, Options> & { ctx: WalletContext }) => Promise<Operation>,
	read?: (invocation: Invocation<Args, Options>) => Promise<Output | undefined>
): void {
	command.option("--simulate", "Show the outcome and the fee without sending anything");
	queryCommand<Args, Options & { simulate?: boolean }>(command, async (invocation) => {
		const answer = await read?.(invocation);
		if (answer) return answer;

		const { app, status } = invocation;
		const simulate = invocation.options.simulate === true;
		status("Preparing...");
		const ctx = await app.openWallet(simulate ? "own" : "sign");
		const operation = await prepare({ ...invocation, ctx });
		if (simulate) status("Simulating...");
		const result = await app.runOperation(ctx, operation, {
			simulate,
			onStatus: status,
			onSubmitted: ({ explorerUrl }) => process.stderr.write(`Submitted: ${explorerUrl}\n`),
			approve: askOnTerminal,
		});

		const { success, status: outcome, action: _action, ...fields } = app.presentResult(result);
		const title =
			outcome === "confirmed"
				? operation.done
				: success
					? "Simulation passed; nothing was sent"
					: "Simulation failed; nothing was sent";
		return {
			data: app.presentResult(result),
			text: `${success ? mint("✔") : chalk.red("✖")} ${chalk.bold(title)}\n${formatFields(fields)}`,
			...(success ? {} : { exitCode: EXIT.TRANSACTION }),
		};
	});
}

/** Without a terminal nobody can answer, so the transaction is refused. */
async function askOnTerminal({ action, details, usd }: ApprovalRequest): Promise<boolean> {
	if (!canPrompt()) return false;
	return confirm(
		`\n${chalk.bold(`Approve "${action}" for ${formatUsd(usd)}?`)}\n${formatFields(details)}\n`
	);
}

async function run<Args extends unknown[], Options>(
	command: Command,
	body: (invocation: Invocation<Args, Options>) => Promise<Output>
): Promise<void> {
	const json = command.opts<{ json?: boolean }>().json === true;
	const spinner = ora({ stream: process.stderr, isSilent: json || !process.stderr.isTTY });
	onQuestion(() => spinner.stop());

	try {
		const { data, text, exitCode } = await body({
			app: await loadApp(),
			args: command.processedArgs as Args,
			options: command.opts() as Options,
			status: (message) => spinner.start(message),
		});
		spinner.stop();
		console.log(json ? JSON.stringify(data, null, 2) : (text ?? formatFields({ ...data })));
		if (exitCode !== undefined) process.exitCode = exitCode;
	} catch (error) {
		spinner.stop();
		printError(error, json);
	}
}

/** Errors go to stderr; with --json they are the command's one JSON document on stdout instead. */
export function printError(error: unknown, json: boolean): void {
	const report = reportError(error);
	if (json) console.log(JSON.stringify(report, null, 2));
	else console.error(`${chalk.red("✖")} ${report.error}`);
	if (process.env.STARKFI_DEBUG) console.error(error);
	process.exitCode = exitCodeFor(error);
}
