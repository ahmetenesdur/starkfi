import { rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ChainId } from "starkzap";
import { DATA_DIR } from "../../lib/config.js";
import { TONGO_KEY_FILE } from "../../services/confidential/key.js";
import type * as Context from "../../services/wallet/context.js";
import { createServer } from "../server.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const directory = mkdtempSync(path.join(tmpdir(), "starkfi-mcp-tongo-"));
	return { DATA_DIR: directory, CONFIG_DIR: directory };
});

vi.mock("../../services/wallet/context.js", async (original) => ({
	...(await original<typeof Context>()),
	openWallet: () =>
		Promise.resolve({
			network: "mainnet",
			chainId: ChainId.MAINNET,
			fees: { mode: "gasfree" },
			wallet: {
				address: "0x123",
				getProvider: () => ({
					getClassHashAt: () => Promise.reject(new Error("node down")),
					callContract: () => Promise.reject(new Error("node down")),
				}),
			},
		}),
}));

const KEY = "0x5ec2e7c0de5ec2e7c0de5ec2e7c0de5ec2e7c0de";

async function connect() {
	const { server } = createServer({ readOnly: false, toolsets: new Set(["confidential"]) });
	const client = new Client({ name: "test", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	return client;
}

afterEach(() => vi.unstubAllEnvs());
afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

describe("confidential tools", () => {
	it("offer no way to pass the Tongo key", async () => {
		const { tools } = await (await connect()).listTools();
		const confidential = tools.filter(({ name }) => name.startsWith("confidential_"));
		expect(confidential.map(({ name }) => name).sort()).toEqual([
			"confidential_balance",
			"confidential_fund",
			"confidential_ragequit",
			"confidential_rollover",
			"confidential_transfer",
			"confidential_withdraw",
		]);
		const inputs = confidential.flatMap(({ inputSchema }) =>
			Object.keys(inputSchema.properties ?? {})
		);
		expect(inputs.filter((name) => /key|secret|password/i.test(name))).toEqual([]);
	});

	it("do not reveal the key in errors, wherever it comes from", async () => {
		const client = await connect();
		const calls = [
			{ name: "confidential_balance", arguments: {} },
			{ name: "confidential_fund", arguments: { amount: "1", simulate: true } },
		];
		const outputs = async () =>
			JSON.stringify(await Promise.all(calls.map((call) => client.callTool(call))));

		expect(await outputs()).toContain("CONFIDENTIAL_NOT_CONFIGURED");
		const plain = JSON.stringify({ privateKey: KEY, contractAddress: "0x1" });
		for (const contents of [plain, plain.slice(0, -1), plain.replace(KEY, `${KEY}zz`)]) {
			writeFileSync(TONGO_KEY_FILE, contents);
			const output = await outputs();
			expect(output).toContain("conf-setup");
			expect(output).not.toContain(KEY.slice(2));
		}
		rmSync(TONGO_KEY_FILE);
		vi.stubEnv("STARKFI_TONGO_KEY", `${KEY}zz`);
		expect(await outputs()).not.toContain(KEY.slice(2));
	});
});
