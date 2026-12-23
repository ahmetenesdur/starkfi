import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Amount, ChainId, mainnetTokens } from "starkzap";
import { CONFIG_DIR, DATA_DIR } from "../lib/config.js";
import { StarkfiError, ErrorCode } from "../lib/errors.js";
import { submitOnce } from "../services/rpc/submission.js";
import type * as Context from "../services/wallet/context.js";
import type * as Transfer from "../services/tokens/transfer.js";
import { TOOLSETS, type ToolSelection } from "./registry.js";
import { createServer, resolveSelection } from "./server.js";

vi.mock("../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const directory = () => mkdtempSync(path.join(tmpdir(), "starkfi-mcp-"));
	return { DATA_DIR: directory(), CONFIG_DIR: directory() };
});

// The answer that comes in place of a late one waits for this, and no other pause takes time.
const late = vi.hoisted(() => ({ is: Promise.withResolvers<void>(), after: 0 }));
vi.mock("node:timers/promises", () => ({
	setTimeout: (ms: number, value: unknown, options?: { signal: AbortSignal }) => {
		if (!options) return Promise.resolve(value);
		late.after = ms;
		return late.is.promise;
	},
}));

const { USDC } = mainnetTokens;
/** Called for every operation that is prepared. A test can make it wait. */
const prepared = vi.fn<(amount: string) => Promise<void> | void>();
/** Runs where the executor would sign and send. */
const signed = vi.fn<() => Promise<void> | void>();
/** Gets every transaction that is sent. */
const network = vi.fn<() => Promise<Response>>();

// The wallet is replaced at its edge; limits, approval and the executor are the real ones.
vi.mock("../services/wallet/context.js", async (original) => ({
	...(await original<typeof Context>()),
	openWallet: vi.fn(() =>
		Promise.resolve({
			network: "mainnet",
			chainId: ChainId.MAINNET,
			fees: { mode: "gasless", token: "STRK" },
			wallet: { address: "0x123" },
		})
	),
}));
vi.mock("../services/tokens/transfer.js", (): Partial<typeof Transfer> => ({
	prepareSend: async (_ctx, { amount }) => {
		await prepared(amount);
		return {
			action: "send",
			// Reached only after the user approved. Sends, and then ends with an error of its own.
			builder: {
				calls: async () => {
					await signed();
					await submitOnce(network, "for a while");
					throw new StarkfiError(ErrorCode.TX_FAILED, "went on");
				},
			} as never,
			spends: [{ token: USDC, amount: Amount.parse(amount, USDC) }],
			details: { amount: `${amount} USDC` },
			done: "",
		};
	},
}));

const everything: ToolSelection = { readOnly: false, toolsets: new Set(TOOLSETS) };

async function connect(
	selection: ToolSelection,
	answer?: { action: "accept" | "decline"; content?: Record<string, boolean> },
	mode: "legacy" | { pin: string } = "legacy"
) {
	const client = new Client(
		{ name: "test", version: "1" },
		{
			capabilities: answer ? { elicitation: { form: {} } } : {},
			versionNegotiation: { mode },
		}
	);
	const asked = vi.fn(() => Promise.resolve(answer ?? { action: "cancel" as const }));
	if (answer) client.setRequestHandler("elicitation/create", asked);
	const [a, b] = InMemoryTransport.createLinkedPair();
	serveStdio(() => createServer(selection).server, { transport: a });
	await client.connect(b);
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
		const [content] = result.content;
		const text = content?.type === "text" ? content.text : "";
		return { isError: result.isError === true, text };
	};
	return { client, call, asked };
}

const send = { amount: "100", token: "USDC", recipient: "0x456" };

beforeEach(() => {
	late.is = Promise.withResolvers();
	prepared.mockReset();
	signed.mockReset();
	network
		.mockReset()
		.mockImplementation(() =>
			Promise.resolve(Response.json({ result: { transaction_hash: "0xabc" } }))
		);
	vi.stubGlobal(
		"fetch",
		vi.fn(() =>
			Promise.resolve(Response.json([{ address: USDC.address, starknetMarket: { usd: 1 } }]))
		)
	);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

afterAll(() => {
	for (const directory of [DATA_DIR, CONFIG_DIR])
		rmSync(directory, { recursive: true, force: true });
});

describe("tool selection", () => {
	it("offers no tool that changes anything in read-only mode", async () => {
		const { client, call } = await connect({ ...everything, readOnly: true });
		const { tools } = await client.listTools();
		expect(tools.filter((tool) => tool.annotations?.readOnlyHint !== true)).toEqual([]);
		expect(tools.map((tool) => tool.name)).toContain("get_balance");

		await expect(call("send_tokens", send)).rejects.toThrow(/not found/);
		await expect(call("config_action", { action: "reset" })).rejects.toThrow(/not found/);
	});

	it("limits the tools to the chosen groups, and keeps the wallet status", async () => {
		const { client } = await connect({ readOnly: false, toolsets: new Set(["wallet"]) });
		const names = (await client.listTools()).tools.map((tool) => tool.name);
		expect(names).toContain("get_auth_status");
		expect(names).toContain("send_tokens");
		expect(names).not.toContain("swap_tokens");
	});

	it("reads the selection from options, then from the environment", () => {
		vi.stubEnv("STARKFI_MCP_READ_ONLY", "true");
		vi.stubEnv("STARKFI_MCP_TOOLSETS", "wallet, trade");
		expect(resolveSelection({})).toEqual({
			readOnly: true,
			toolsets: new Set(["wallet", "trade"]),
		});
		expect(resolveSelection({ toolsets: "dca" }).toolsets).toEqual(new Set(["dca"]));

		for (const [value, readOnly] of [
			["false", false],
			["", false],
			["TRUE", true],
			["yes", true],
		] as const) {
			vi.stubEnv("STARKFI_MCP_READ_ONLY", value);
			expect(resolveSelection({}).readOnly).toBe(readOnly);
		}
		// Taking a typo for "off" would give an agent full access.
		vi.stubEnv("STARKFI_MCP_READ_ONLY", "ture");
		expect(() => resolveSelection({})).toThrow(/STARKFI_MCP_READ_ONLY/);
		vi.stubEnv("STARKFI_MCP_READ_ONLY", undefined);
		expect(() => resolveSelection({ toolsets: "walet" })).toThrow(
			/Choose one of: wallet, trade/
		);
	});
});

describe("tool contract", () => {
	it("gives every tool a title, a description and hints, and every write a simulation", async () => {
		const { client } = await connect(everything);
		const { tools } = await client.listTools();
		expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
		for (const tool of tools) {
			expect(tool.title, tool.name).toBeTruthy();
			expect(tool.description, tool.name).toBeTruthy();
			expect(tool.annotations?.readOnlyHint, tool.name).toBeDefined();
			if (tool.annotations?.destructiveHint) {
				expect(tool.inputSchema.properties, tool.name).toHaveProperty("simulate");
			}
		}
	});

	it("rejects a misspelled argument instead of ignoring it", async () => {
		const { call } = await connect(everything);
		// Dropping it would turn an intended simulation into a real transaction.
		const result = await call("send_tokens", { ...send, dry_run: true });
		expect(result.isError).toBe(true);
		expect(result.text).toContain("dry_run");
		expect(prepared).not.toHaveBeenCalled();
	});

	it("leaves a high slippage to the user, and drops no argument of a single swap", async () => {
		const { call } = await connect(everything);
		const swap = { amount: "100", from_token: "USDC", to_token: "ETH" };
		const batch = [50, 5].map((slippage) => ({ type: "swap", params: { ...swap, slippage } }));
		const refusals = [
			["swap_tokens", { ...swap, slippage: 50 }],
			["batch_execute", { operations: batch }],
			["multi_swap", { swaps: [swap, { ...swap, slippage: 0.1 }] }],
		] as const;
		for (const [tool, input] of refusals) {
			const { isError, text } = await call(tool, input);
			expect(isError, tool).toBe(true);
			expect(text, tool).toContain("slippage");
		}
		expect(network).not.toHaveBeenCalled();
	});

	it("marks failures as errors with a code", async () => {
		vi.stubEnv("STARKFI_MAX_TX_USD", "50");
		const { call } = await connect(everything);
		const result = await call("send_tokens", send);
		expect(result.isError).toBe(true);
		expect(JSON.parse(result.text)).toMatchObject({
			success: false,
			code: ErrorCode.LIMIT_EXCEEDED,
		});
	});
});

describe("a client that stops waiting", () => {
	it("gets nothing sent after it has cancelled or may have given up", async () => {
		const { client, call } = await connect(everything);
		const ready = Promise.withResolvers<void>();
		signed.mockReturnValueOnce(ready.promise);
		const controller = new AbortController();
		const cancelled = client.callTool(
			{ name: "send_tokens", arguments: send },
			{ signal: controller.signal }
		);
		await vi.waitFor(() => expect(signed).toHaveBeenCalled());
		controller.abort();
		await expect(cancelled).rejects.toThrow();
		ready.resolve();

		vi.useFakeTimers({ toFake: ["Date"] });
		signed.mockImplementationOnce(() => void vi.setSystemTime(Date.now() + 50_000));
		const result = await call("send_tokens", send);
		vi.useRealTimers();
		expect(result.text).toContain("was not sent");
		expect(network).not.toHaveBeenCalled();
	});

	it("learns in time that a transaction is on its way, or that it is not", async () => {
		const { call } = await connect(everything);
		const hanging = Promise.withResolvers<Response>();
		network.mockReturnValueOnce(hanging.promise);
		const sending = call("send_tokens", send);
		await vi.waitFor(() => expect(network).toHaveBeenCalled());
		// This one waits for its turn, so what is on its way is not its own.
		const waiting = call("send_tokens", send);
		late.is.resolve();
		expect(JSON.parse((await sending).text)).toMatchObject({ code: ErrorCode.TX_PENDING });
		expect(JSON.parse((await waiting).text)).toMatchObject({ code: ErrorCode.TX_FAILED });
		// The next one waits until this request has ended.
		hanging.reject(new TypeError("terminated"));
	});
});

describe("calls at the same time", () => {
	it("prepares one transaction after the other, and drops one the client gave up on", async () => {
		const { client, call } = await connect(everything);
		const first = Promise.withResolvers<void>();
		prepared.mockReturnValueOnce(first.promise);
		const running = call("send_tokens", { ...send, amount: "1" });
		const waiting = call("send_tokens", { ...send, amount: "2" });
		const controller = new AbortController();
		const cancelled = client.callTool(
			{ name: "send_tokens", arguments: { ...send, amount: "3" } },
			{ signal: controller.signal }
		);
		await vi.waitFor(() => expect(prepared).toHaveBeenCalled());
		controller.abort();
		await expect(cancelled).rejects.toThrow();
		expect(prepared.mock.calls).toEqual([["1"]]);

		first.resolve();
		await Promise.all([running, waiting]);
		await call("send_tokens", { ...send, amount: "4" });
		expect(prepared.mock.calls).toEqual([["1"], ["2"], ["4"]]);
	});
});

describe.each([
	["2025-11-25", "legacy"],
	["2026-07-28", { pin: "2026-07-28" }],
] as const)("approval in person, protocol version %s", (_version, mode) => {
	beforeEach(() => vi.stubEnv("STARKFI_APPROVAL_ABOVE_USD", "50"));

	it("asks the user through the client and goes on only after a yes", async () => {
		const yes = await connect(
			everything,
			{ action: "accept", content: { approve: true } },
			mode
		);
		expect(JSON.parse((await yes.call("send_tokens", send)).text)).toMatchObject({
			error: "went on",
		});
		expect(yes.asked).toHaveBeenCalledOnce();
		// The client repeats the call with the answer. Prepared again, "max" or a quote could
		// be something else than what the user saw.
		expect(prepared).toHaveBeenCalledOnce();

		for (const answer of [
			{ action: "decline" as const },
			{ action: "accept" as const, content: { approve: false } },
		]) {
			const no = await connect(everything, answer, mode);
			expect(JSON.parse((await no.call("send_tokens", send)).text)).toMatchObject({
				code: ErrorCode.APPROVAL_REQUIRED,
			});
		}
	});

	it("respects a no even if the price has fallen below the threshold since", async () => {
		const { call, asked } = await connect(everything, { action: "decline" }, mode);
		asked.mockImplementationOnce(() => {
			vi.stubEnv("STARKFI_APPROVAL_ABOVE_USD", "500");
			return Promise.resolve({ action: "decline" });
		});
		expect(JSON.parse((await call("send_tokens", send)).text)).toMatchObject({
			code: ErrorCode.APPROVAL_REQUIRED,
		});
		expect(network).not.toHaveBeenCalled();
	});

	it("answers before the client gives up, however long the user takes", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
		const yes = { action: "accept" as const, content: { approve: true } };
		const { call, asked } = await connect(everything, yes, mode);
		const approveAfter = async (ms: number) => {
			asked.mockImplementationOnce(() => {
				vi.setSystemTime(Date.now() + ms);
				return Promise.resolve(yes);
			});
			return (await call("send_tokens", send)).text;
		};
		// Only up to version 2025-11-25 the same call goes on while the user is asked.
		const isSameCall = mode === "legacy";
		expect(await approveAfter(20_000)).toContain("went on");
		expect(late.after).toBe(isSameCall ? 35_000 : 55_000);
		expect(await approveAfter(50_000)).toContain(isSameCall ? "was not sent" : "went on");
		// This client waits longer than a minute.
		expect(await approveAfter(90_000)).toContain("went on");
		expect(late.after).toBe(55_000);
		vi.useRealTimers();
	});

	it("does not count an answer after another transaction was sent", async () => {
		const yes = { action: "accept" as const, content: { approve: true } };
		const { call, asked } = await connect(everything, yes, mode);
		const both = Promise.withResolvers<typeof yes>();
		asked.mockImplementation(() => {
			if (asked.mock.calls.length === 2) both.resolve(yes);
			return both.promise;
		});
		const results = await Promise.all([call("send_tokens", send), call("send_tokens", send)]);
		expect(results.map(({ text }) => (JSON.parse(text) as { code: string }).code)).toEqual([
			ErrorCode.TX_FAILED,
			ErrorCode.APPROVAL_REQUIRED,
		]);
		expect(network).toHaveBeenCalledOnce();
	});

	it("refuses when the client cannot ask", async () => {
		const { call } = await connect(everything, undefined, mode);
		const result = await call("send_tokens", send);
		expect(result.isError).toBe(true);
		expect(JSON.parse(result.text)).toMatchObject({ code: ErrorCode.APPROVAL_REQUIRED });
	});

	it("does not accept an answer to a question it did not ask", async () => {
		const { client, asked } = await connect(everything, { action: "decline" }, mode);
		const forged = {
			inputResponses: { approval: { action: "accept", content: { approve: true } } },
		};
		const result = (await client.callTool({
			name: "send_tokens",
			arguments: send,
			...forged,
		})) as CallToolResult;
		expect(JSON.stringify(result.content)).toContain(ErrorCode.APPROVAL_REQUIRED);
		expect(asked).toHaveBeenCalledOnce();
	});

	it("does not ask for small amounts", async () => {
		const { call, asked } = await connect(everything, { action: "decline" }, mode);
		expect(
			JSON.parse((await call("send_tokens", { ...send, amount: "5" })).text)
		).toMatchObject({
			error: "went on",
		});
		expect(asked).not.toHaveBeenCalled();
	});
});
