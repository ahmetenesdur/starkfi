#!/usr/bin/env node

import { CommanderError } from "commander";
import { printError } from "./cli/run.js";
import { createProgram } from "./cli/program.js";
import { ErrorCode, EXIT, StarkfiError } from "./lib/errors.js";
import { inFlight } from "./lib/in-flight.js";
import { assertNodeVersion } from "./lib/version.js";

for (const [signal, code] of [
	["SIGINT", EXIT.INTERRUPTED],
	["SIGTERM", 143],
] as const) {
	process.on(signal, () => {
		const { transaction, isPreparation } = inFlight;
		if (transaction && isPreparation) {
			console.error(
				"\nStopped while the account is being deployed. Your transaction was not sent."
			);
		} else if (transaction) {
			console.error(
				transaction === "sending"
					? "\nStopped while sending. The transaction may still go through: check your balances and recent transactions before you send it again."
					: `\nStopped waiting, but the transaction is already sent. Check it with: starkfi tx-status ${transaction.hash}`
			);
		}
		process.exit(code);
	});
}

// `starkfi ... | head` closes the pipe early; that is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EPIPE") process.exit();
	throw error;
});

try {
	assertNodeVersion();
	await createProgram().parseAsync();
} catch (error) {
	if (!(error instanceof CommanderError)) {
		printError(error, process.argv.includes("--json"));
	} else if (error.code === "commander.help" || error.exitCode !== 0) {
		// "commander.help" means a command group was called without a subcommand.
		const message =
			error.code === "commander.help"
				? "Name a subcommand; see the list above."
				: error.message.replace(/^error: /, "");
		printError(
			new StarkfiError(ErrorCode.INVALID_INPUT, message),
			process.argv.includes("--json")
		);
	}
}

// A request that was given up on, such as a slow quote, would keep the process alive
// until its server hangs up. Exit once the output is written.
process.stdout.write("", () => process.exit());
