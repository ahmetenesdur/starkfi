import { rmSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcProvider } from "starknet";
import { CONFIG_DIR, DATA_DIR } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { setNetwork } from "../config/actions.js";
import { resolveSettings } from "../config/settings.js";
import { accountAddress, listWallets, unlockWallet } from "../wallet/local.js";
import { getSession } from "./active.js";
import { saveSession } from "./session.js";
import {
	createLocalWallet,
	importLocalWallet,
	sessionNetwork,
	useLocalWallet,
} from "./accounts.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	const directory = () => mkdtempSync(path.join(tmpdir(), "starkfi-accounts-"));
	return { DATA_DIR: directory(), CONFIG_DIR: directory() };
});

const PASSWORD = "correct horse";

/** A node that knows the given contracts and accepts or rejects signatures. */
const node = ({ deployed = [] as string[], accepts = true } = {}) =>
	({
		getClassHashAt: (address: string) =>
			deployed.some((known) => BigInt(known) === BigInt(address))
				? Promise.resolve("0x1")
				: Promise.reject(new Error("20: Contract not found")),
		callContract: () => Promise.resolve([accepts ? "0x56414c4944" : "0x0"]),
	}) as unknown as RpcProvider;

beforeEach(() => {
	vi.unstubAllEnvs();
	vi.stubEnv("STARKFI_PRIVATE_KEY", undefined);
	vi.stubEnv("STARKFI_KEYSTORE_PASSWORD", PASSWORD);
});

afterAll(() => {
	vi.unstubAllEnvs();
	for (const directory of [DATA_DIR, CONFIG_DIR])
		rmSync(directory, { recursive: true, force: true });
});

// Encrypting a key is slow on purpose, and much slower on a busy machine.
describe("local wallets", { timeout: 30_000 }, () => {
	it("creates a wallet that is active and can be unlocked with its password only", async () => {
		const { session } = await createLocalWallet("mainnet", PASSWORD);
		expect(getSession()).toEqual(session);
		await expect(unlockWallet(session)).resolves.toMatch(/^0x[0-9a-f]+$/);

		vi.stubEnv("STARKFI_KEYSTORE_PASSWORD", "wrong");
		await expect(unlockWallet(session)).rejects.toMatchObject({
			code: ErrorCode.KEYSTORE_LOCKED,
		});
	});

	it("uses the network chosen for the wallet, even when the settings name another one", async () => {
		setNetwork("mainnet");
		await createLocalWallet(sessionNetwork("sepolia"), PASSWORD);
		expect(resolveSettings(getSession()).network).toBe("sepolia");
		expect(sessionNetwork(undefined)).toBe("sepolia");
	});

	it("imports a key as the account that is deployed for it", async () => {
		const key = { privateKey: "0x1234", password: PASSWORD, network: "mainnet" as const };
		const fallback = await importLocalWallet(node(), key);
		expect(fallback).toMatchObject({
			deployed: false,
			session: { accountClass: "argentXV050" },
		});

		const braavos = await importLocalWallet(node(), { ...key, accountClass: "braavos" });
		const found = await importLocalWallet(node({ deployed: [braavos.session.address] }), key);
		expect(found).toMatchObject({
			deployed: true,
			session: { accountClass: "braavos", address: braavos.session.address },
		});
	});

	it("refuses an address the key does not control", async () => {
		const key = { privateKey: "0x1234", password: PASSWORD, network: "mainnet" as const };
		const before = listWallets().length;
		await expect(
			importLocalWallet(node({ deployed: ["0xabc"], accepts: false }), {
				...key,
				address: "0xabc",
			})
		).rejects.toMatchObject({ code: ErrorCode.AUTH_FAILED });
		await expect(importLocalWallet(node(), { ...key, address: "0xabc" })).rejects.toMatchObject(
			{
				code: ErrorCode.WALLET_NOT_FOUND,
			}
		);
		expect(listWallets()).toHaveLength(before);
	});

	it("signs for the account of the session's key, whatever address was stored with it", () => {
		saveSession({
			type: "privy",
			network: "mainnet",
			address: "0x123",
			userId: "did:privy:abc",
			walletId: "wallet-1",
			publicKey: "0x456",
			token: "header.payload.signature",
			serverUrl: "https://example.invalid/sign/hash",
		});
		expect(getSession()?.address).toBe(accountAddress("0x456", "argentXV050"));
	});

	it("switches between the wallets of this machine", async () => {
		const first = await createLocalWallet("mainnet", PASSWORD);
		await createLocalWallet("mainnet", PASSWORD);
		useLocalWallet(first.session.address, "mainnet");
		expect(getSession()?.address).toBe(first.session.address);
		expect(() => useLocalWallet("0xdead", "mainnet")).toThrow(/No keystore for/);
	});
});
