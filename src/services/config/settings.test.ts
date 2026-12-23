import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { CONFIG_DIR } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import type { Session } from "../auth/session.js";
import { resetSettings, setGasToken, setNetwork } from "./actions.js";
import { updateConfig } from "./config.js";
import { resolveSettings } from "./settings.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const directory = () => mkdtempSync(path.join(tmpdir(), "starkfi-settings-"));
	return { DATA_DIR: directory(), CONFIG_DIR: directory() };
});

const session = { network: "sepolia" } as Session;

beforeEach(() => {
	vi.stubEnv("STARKFI_NETWORK", undefined);
	vi.stubEnv("STARKFI_RPC_URL", undefined);
	vi.stubEnv("STARKFI_PRIVATE_KEY", undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(CONFIG_DIR, { recursive: true, force: true });
});

describe("resolveSettings", () => {
	it("takes the environment before the settings, and those before the session", () => {
		expect(resolveSettings(null).network).toBe("mainnet");
		expect(resolveSettings(session).network).toBe("sepolia");
		setNetwork("mainnet");
		expect(resolveSettings(session).network).toBe("mainnet");
		vi.stubEnv("STARKFI_NETWORK", "sepolia");
		expect(resolveSettings(null).network).toBe("sepolia");
	});

	it("names the environment variable that is wrong", () => {
		vi.stubEnv("STARKFI_RPC_URL", "x");
		expect(() => resolveSettings(null)).toThrow(
			expect.objectContaining({
				code: ErrorCode.INVALID_CONFIG,
				message: expect.stringContaining("STARKFI_RPC_URL") as string,
			})
		);
		vi.stubEnv("STARKFI_RPC_URL", undefined);
		vi.stubEnv("STARKFI_NETWORK", "testnet");
		expect(() => resolveSettings(null)).toThrow(/STARKFI_NETWORK is "testnet"/);
	});

	it("marks the user's own endpoint, which no public one may replace", () => {
		expect(resolveSettings(null).customRpc).toBe(false);
		vi.stubEnv("STARKFI_RPC_URL", "http://localhost:5050/rpc");
		expect(resolveSettings(null)).toMatchObject({
			customRpc: true,
			rpcUrl: "http://localhost:5050/rpc",
		});
	});
});

describe("changing settings", () => {
	it("does not let an agent drop the user's RPC endpoint", () => {
		updateConfig({ rpcUrl: "https://mainnet.example/key" });
		const forAgents = { keepRpc: true };
		expect(() => setNetwork("sepolia", forAgents)).toThrow(/only they can do that/i);
		expect(() => resetSettings(forAgents)).toThrow(/only they can do that/i);
		setNetwork("mainnet");
		expect(resolveSettings(null).rpcUrl).toBe("https://mainnet.example/key");
	});

	it("drops what belonged to the other network", () => {
		updateConfig({ rpcUrl: "https://mainnet.example/key", gasToken: "USDT" });
		setNetwork("sepolia");
		expect(resolveSettings(null)).toMatchObject({
			customRpc: false,
			fees: { mode: "gasless", token: "STRK" },
		});
	});

	it("keeps one way to pay fees at a time", () => {
		setGasToken("usdc");
		expect(resolveSettings(null).fees).toEqual({ mode: "gasless", token: "USDC" });
		setGasToken("direct");
		expect(resolveSettings(null).fees).toEqual({ mode: "direct" });
		setGasToken("ETH");
		expect(resolveSettings(null).fees).toEqual({ mode: "gasless", token: "ETH" });
	});
});
