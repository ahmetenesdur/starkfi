import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AccountProvider, accountPresets, StarkSigner } from "starkzap";
import { DATA_DIR } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { ACCOUNT_CLASSES } from "../../lib/types.js";
import {
	accountAddress,
	generatePrivateKey,
	listWallets,
	parsePrivateKey,
	publicKeyOf,
	sessionFromEnvironment,
	storeWallet,
} from "./local.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	return { DATA_DIR: mkdtempSync(path.join(tmpdir(), "starkfi-wallets-")) };
});

afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

afterEach(() => vi.unstubAllEnvs());

describe("local wallets", () => {
	it.each(ACCOUNT_CLASSES)(
		"derives the address Starkzap uses for %s accounts",
		async (accountClass) => {
			const key = generatePrivateKey();
			const starkzap = new AccountProvider(
				new StarkSigner(key),
				accountPresets[accountClass]
			);
			expect(accountAddress(publicKeyOf(key), accountClass)).toBe(
				await starkzap.getAddress()
			);
		}
	);

	it("builds a session from the environment", () => {
		vi.stubEnv("STARKFI_PRIVATE_KEY", "0x123");
		vi.stubEnv("STARKFI_NETWORK", "sepolia");
		expect(sessionFromEnvironment()).toMatchObject({
			type: "local",
			network: "sepolia",
			address: accountAddress(publicKeyOf("0x123"), "argentXV050"),
		});

		vi.stubEnv("STARKFI_ACCOUNT_ADDRESS", "0xabc");
		expect(BigInt(sessionFromEnvironment()!.address)).toBe(0xabcn);
	});

	it("lists the other wallets when one file is damaged", async () => {
		const key = generatePrivateKey();
		const publicKey = publicKeyOf(key);
		const wallet = {
			address: accountAddress(publicKey, "argentXV050"),
			publicKey,
			accountClass: "argentXV050" as const,
		};
		const file = await storeWallet(wallet, key, "a password");
		writeFileSync(join(dirname(file), "0xbad.json"), '{"crypto":');
		expect(listWallets()).toEqual([wallet]);
	});

	it("rejects keys outside the curve order without repeating them in the error", () => {
		const secret = `0x${"f".repeat(64)}`;
		for (const input of [secret, "0x0", "hunter2", `${secret}ff`]) {
			let message = "";
			try {
				parsePrivateKey(input);
			} catch (error) {
				expect(error).toMatchObject({ code: ErrorCode.INVALID_INPUT });
				message = String(error);
			}
			expect(message).toContain("Invalid private key");
			expect(message).not.toContain(input);
		}
	});
});
