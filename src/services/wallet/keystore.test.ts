import { decryptKeystoreJson, encryptKeystoreJson } from "ethers";
import { describe, expect, it } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { decryptKey, encryptKey, parseKeystore } from "./keystore.js";

/** Fast scrypt parameters; the format is the same. */
const FAST = { n: 2 ** 10, r: 8, p: 1 };
const SECP_KEY = `0x${"11".repeat(32)}`;

describe("keystore", () => {
	// ethers is an independent implementation of the format; it only spells one field differently.
	it("exchanges keystores with other tools in both directions", async () => {
		const key = `0x0${"4d2".repeat(21)}`;
		const account = { address: "0x000000000000000000000000000000000000dEaD", privateKey: key };
		const theirs = await encryptKeystoreJson(account, "secret", {
			scrypt: { N: 2 ** 10, r: 8, p: 1 },
		});
		await expect(
			decryptKey(parseKeystore(theirs.replace('"Crypto"', '"crypto"')), "secret")
		).resolves.toBe(`0x${BigInt(key).toString(16)}`);

		const ours = await encryptKey(SECP_KEY, "secret", FAST);
		const read = await decryptKeystoreJson(JSON.stringify(ours), "secret");
		expect(read.privateKey).toBe(SECP_KEY);
	});

	it("restores a key after a round trip through JSON, short ones included", async () => {
		for (const key of [
			"0x1",
			"0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff0",
		]) {
			const stored = JSON.stringify(await encryptKey(key, "correct horse", FAST));
			await expect(decryptKey(parseKeystore(stored), "correct horse")).resolves.toBe(key);
		}
	});

	it("rejects a wrong password instead of returning a wrong key", async () => {
		const keystore = await encryptKey("0x123", "right", FAST);
		await expect(decryptKey(keystore, "wrong")).rejects.toMatchObject({
			code: ErrorCode.KEYSTORE_LOCKED,
		});
	});

	it("refuses files that would exhaust memory, and files of another format", async () => {
		const valid = JSON.stringify(await encryptKey("0x123", "right", FAST));
		const refused = [
			valid.replace('"n":1024', '"n":1073741824'),
			valid.replace('"scrypt"', '"pbkdf2"'),
			valid.replace('"version":3', '"version":4'),
			"{}",
			"not json",
		];
		for (const contents of refused) {
			expect(() => parseKeystore(contents)).toThrow(/not a supported keystore/);
		}
	});
});
