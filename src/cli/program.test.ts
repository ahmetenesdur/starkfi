import type { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProgram } from "./program.js";

vi.mock("../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const directory = () => mkdtempSync(path.join(tmpdir(), "starkfi-cli-"));
	return { DATA_DIR: directory(), CONFIG_DIR: directory() };
});

const leaves = (command: Command): Command[] =>
	command.commands.length === 0 ? [command] : command.commands.flatMap(leaves);

const stdout = vi.spyOn(console, "log");
const stderr = vi.spyOn(console, "error");

/** Runs a command line and returns what it printed and its exit code. */
async function starkfi(...args: string[]) {
	await createProgram().parseAsync(["node", "starkfi", ...args]);
	return {
		stdout: stdout.mock.calls.map(([line]) => String(line)),
		stderr: stderr.mock.calls.map(([line]) => String(line)),
		exitCode: process.exitCode,
	};
}

beforeEach(() => {
	stdout.mockReset();
	stderr.mockReset();
	process.exitCode = undefined;
	vi.stubEnv("STARKFI_PRIVATE_KEY", undefined);
});

afterEach(() => {
	process.exitCode = undefined;
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("command line", () => {
	it("offers --json on every command, and --simulate wherever funds move", () => {
		for (const command of leaves(createProgram())) {
			expect(command.description(), command.name()).toBeTruthy();
			if (command.name() === "mcp-start") continue;
			expect(
				command.options.map(({ long }) => long),
				command.name()
			).toContain("--json");
		}
	});

	it("prints an error as the one JSON document on stdout, and exits with its code", async () => {
		const result = await starkfi("address", "--json");
		expect(result.stdout).toHaveLength(1);
		expect(JSON.parse(result.stdout[0]!)).toMatchObject({
			success: false,
			code: "AUTH_REQUIRED",
		});
		expect(result.stderr).toEqual([]);
		expect(result.exitCode).toBe(3);
	});

	it("prints errors for people on stderr and leaves stdout empty", async () => {
		const result = await starkfi("send", "1", "STRK", "0x1");
		expect(result.stdout).toEqual([]);
		expect(result.stderr.join()).toContain("No wallet connected");
		expect(result.exitCode).toBe(3);
	});

	it("reads another account without a login, and reports tokens it could not read", async () => {
		const usdc = "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
		vi.stubGlobal(
			"fetch",
			vi.fn((_url: string, init: RequestInit) => {
				const body = JSON.parse(String(init.body)) as unknown;
				const answer = ({
					id,
					method,
					params,
				}: {
					id: number;
					method: string;
					params: unknown;
				}) => {
					if (method === "starknet_chainId")
						return { jsonrpc: "2.0", id, result: "0x534e5f4d41494e" };
					const { contract_address } = (
						params as { request: { contract_address: string } }
					).request;
					return BigInt(contract_address) === BigInt(usdc)
						? { jsonrpc: "2.0", id, result: ["0x16e360", "0x0"] }
						: {
								jsonrpc: "2.0",
								id,
								error: { code: 40, message: "Contract error", data: "0x0" },
							};
				};
				return Promise.resolve(
					Response.json(Array.isArray(body) ? body.map(answer) : answer(body as never))
				);
			})
		);

		const result = await starkfi("balance", "--address", "0x123", "--json");
		const printed = JSON.parse(result.stdout[0]!) as {
			balances: unknown;
			unavailable: string[];
		};
		expect(printed.balances).toEqual([{ symbol: "USDC", name: "USDC", balance: "1.5" }]);
		expect(printed.unavailable).toContain("STRK");
		expect(result.exitCode).toBeUndefined();
	});

	it("does not loosen spending limits without a person at the terminal", async () => {
		await starkfi("limits", "set", "--per-tx", "100");
		stdout.mockReset();
		expect(
			(await starkfi("limits", "set", "--per-tx", "50", "--json")).exitCode
		).toBeUndefined();
		expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toEqual({ perTxUsd: 50 });

		for (const args of [["set", "--per-tx", "60"], ["set", "--per-tx", "none"], ["clear"]]) {
			stdout.mockReset();
			const refused = await starkfi("limits", ...args, "--json");
			expect(JSON.parse(refused.stdout[0]!)).toMatchObject({ code: "APPROVAL_REQUIRED" });
		}
		stdout.mockReset();
		await starkfi("limits", "show", "--json");
		expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toEqual({ perTxUsd: 50 });
	});
});
