import type { Command } from "commander";
import { queryCommand, type App, type Output } from "../../cli/run.js";
import { formatUsd } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { formatFields, heading } from "../../lib/format.js";
import { canPrompt, confirm } from "../../lib/prompt.js";
import { parseNumber } from "../../lib/validation.js";
import type { Limits } from "../../services/limits/limits.js";

const LIMIT_OPTIONS = ["perTxUsd", "dailyUsd", "approvalAboveUsd"] as const;

/** Whether `next` allows anything that `current` does not. */
function loosens(current: Limits, next: Limits): boolean {
	const raised = LIMIT_OPTIONS.some(
		(name) => (next[name] ?? Infinity) > (current[name] ?? Infinity)
	);
	const added =
		current.recipients !== undefined &&
		(next.recipients === undefined ||
			next.recipients.some((address) => !current.recipients?.includes(address)));
	return raised || added;
}

/**
 * An agent that runs commands in a shell has no terminal to answer on, so it can
 * tighten the limits but not lift them.
 */
async function store(app: App, next: Limits): Promise<Output> {
	if (loosens(app.readStoredLimits(), next)) {
		const approved =
			canPrompt() && (await confirm("This loosens your spending limits. Continue?"));
		if (!approved) {
			throw new StarkfiError(
				ErrorCode.APPROVAL_REQUIRED,
				"The limits were not changed. Loosening them needs your confirmation in a terminal."
			);
		}
	}
	app.storeLimits(next);
	return show(app);
}

function show(app: App): Output {
	const limits = app.readLimits();
	const spent = limits.dailyUsd === undefined ? undefined : app.spentToday();
	return {
		data: { ...limits, ...(spent === undefined ? {} : { spentLast24hUsd: spent }) },
		text: `${heading("Spending limits")}${formatFields({
			perTransaction: limits.perTxUsd === undefined ? "none" : formatUsd(limits.perTxUsd),
			"per 24 hours":
				limits.dailyUsd === undefined
					? "none"
					: `${formatUsd(limits.dailyUsd)} (${formatUsd(spent ?? 0)} used)`,
			"your approval needed":
				limits.approvalAboveUsd === undefined
					? "never"
					: `above ${formatUsd(limits.approvalAboveUsd)}`,
			allowedRecipients: limits.recipients?.join(", ") ?? "any",
		})}`,
	};
}

export function registerLimitsCommands(program: Command): void {
	const limits = program
		.command("limits")
		.description("Cap what any transaction, yours or an agent's, can spend");

	queryCommand(limits.command("show").description("Show the limits in effect"), async ({ app }) =>
		show(app)
	);

	queryCommand<
		[],
		{
			perTx?: string;
			daily?: string;
			approvalAbove?: string;
			allowRecipient?: string[];
			removeRecipient?: string[];
		}
	>(
		limits
			.command("set")
			.description("Set or change limits")
			.option("--per-tx <usd>", 'Most one transaction may spend, or "none"')
			.option("--daily <usd>", 'Most all transactions may spend in 24 hours, or "none"')
			.option("--approval-above <usd>", 'Ask you in person above this value, or "none"')
			.option(
				"--allow-recipient <address...>",
				"Allow sending to this address, and only to listed ones"
			)
			.option("--remove-recipient <address...>", "Take an address off the list")
			.addHelpText(
				"after",
				`
Limits apply to every transaction from the CLI and the MCP server. Loosening them
asks for confirmation in a terminal. They can also be set for one MCP client with
STARKFI_MAX_TX_USD, STARKFI_MAX_DAILY_USD, STARKFI_APPROVAL_ABOVE_USD and
STARKFI_ALLOWED_RECIPIENTS; the stricter value wins.

They guard against mistakes and misled agents. They cannot stop a program that
can edit your files.

Examples:
  $ starkfi limits set --per-tx 100 --daily 500
  $ starkfi limits set --approval-above 50
  $ starkfi limits set --allow-recipient 0x04a3...`
			),
		async ({ app, options }) => {
			const current = app.readStoredLimits();
			const usd = (
				value: string | undefined,
				name: (typeof LIMIT_OPTIONS)[number],
				min: number
			) =>
				value === undefined
					? current[name]
					: value.toLowerCase() === "none"
						? undefined
						: parseNumber(value, "limit", { min });

			const removed = (options.removeRecipient ?? []).map(app.parseRecipient);
			const recipients = [
				...(current.recipients ?? []),
				...(options.allowRecipient ?? []).map(app.parseRecipient),
			].filter((address) => !removed.includes(address));

			return store(app, {
				perTxUsd: usd(options.perTx, "perTxUsd", 0.01),
				dailyUsd: usd(options.daily, "dailyUsd", 0.01),
				approvalAboveUsd: usd(options.approvalAbove, "approvalAboveUsd", 0),
				...(recipients.length ? { recipients: [...new Set(recipients)] } : {}),
			});
		}
	);

	queryCommand(
		limits.command("clear").description("Remove all limits stored on this machine"),
		async ({ app }) => {
			try {
				return await store(app, {});
			} catch (error) {
				if (!(error instanceof StarkfiError && error.code === ErrorCode.INVALID_CONFIG))
					throw error;
				// A damaged file blocks every transaction; removing it is the way out.
				if (!canPrompt() || !(await confirm("The limits file is damaged. Remove it?")))
					throw error;
				app.storeLimits({});
				return show(app);
			}
		}
	);
}
