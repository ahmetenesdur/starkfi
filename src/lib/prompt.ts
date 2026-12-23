import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { ErrorCode, StarkfiError } from "./errors.js";

let allowed = true;

/** The MCP server owns stdin, so it must never read an answer from it. */
export function disablePrompts(): void {
	allowed = false;
}

let beforeQuestion: () => void = () => undefined;

/** Registers what must stop before a question is shown, such as a spinner on the same line. */
export function onQuestion(callback: () => void): void {
	beforeQuestion = callback;
}

/** Questions go to stderr: stdout carries only the command's result. */
export function canPrompt(): boolean {
	return allowed && process.stdin.isTTY === true && process.stderr.isTTY === true;
}

async function ask(question: string, hidden: boolean): Promise<string> {
	beforeQuestion();
	const output = hidden
		? new Writable({ write: (_chunk, _encoding, done) => done() })
		: process.stderr;
	const terminal = createInterface({ input: process.stdin, output, terminal: true });
	// Without a listener readline swallows Ctrl+C and the question hangs.
	terminal.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
	try {
		if (hidden) process.stderr.write(question);
		return await terminal.question(hidden ? "" : question);
	} finally {
		terminal.close();
		if (hidden) process.stderr.write("\n");
	}
}

/** Reads a line without echoing it. */
export function promptSecret(question: string): Promise<string> {
	return ask(question, true);
}

export async function promptNewPassword(): Promise<string> {
	const password = await promptSecret("New keystore password (at least 8 characters): ");
	if (password.length < 8) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"The password needs at least 8 characters."
		);
	}
	if ((await promptSecret("Repeat the password: ")) !== password) {
		throw new StarkfiError(ErrorCode.INVALID_INPUT, "The passwords do not match.");
	}
	return password;
}

/** Yes/no question; anything but an explicit yes is a no. */
export async function confirm(question: string): Promise<boolean> {
	return /^y(es)?$/i.test((await ask(`${question} [y/N] `, false)).trim());
}
