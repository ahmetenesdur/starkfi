import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	randomUUID,
	scrypt,
	timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";

/**
 * Encrypted private keys in the Web3 Secret Storage format (version 3), the one
 * `starkli signer keystore` writes, so keystores move between the two tools.
 */

const hex = z.string().regex(/^(0x)?([0-9a-fA-F]{2})+$/);

const keystoreSchema = z.object({
	version: z.literal(3),
	id: z.string().optional(),
	crypto: z.object({
		cipher: z.literal("aes-128-ctr"),
		cipherparams: z.object({ iv: hex }),
		ciphertext: hex,
		kdf: z.literal("scrypt"),
		kdfparams: z
			.object({
				dklen: z.literal(32),
				// Bounds keep a crafted file from exhausting memory: 128 * n * r bytes.
				n: z
					.number()
					.int()
					.min(2)
					.max(2 ** 20),
				r: z.number().int().min(1).max(8),
				p: z.number().int().min(1).max(16),
				salt: hex,
			})
			// RFC 7914; OpenSSL refuses anything else with a misleading memory error.
			.refine(({ n, r }) => n < 2 ** (16 * r)),
		mac: hex,
	}),
});

export type Keystore = z.infer<typeof keystoreSchema>;

const SCRYPT = { n: 2 ** 17, r: 8, p: 1 };

const scryptAsync = promisify<string, Buffer, number, object, Buffer>(scrypt);

function bytes(value: string): Buffer {
	return Buffer.from(value.replace(/^0x/, ""), "hex");
}

function deriveKey(
	password: string,
	salt: Buffer,
	{ n, r, p }: { n: number; r: number; p: number }
): Promise<Buffer> {
	return scryptAsync(password, salt, 32, { N: n, r, p, maxmem: 256 * n * r });
}

function computeMac(derived: Buffer, ciphertext: Buffer): Buffer {
	return Buffer.from(keccak_256(Buffer.concat([derived.subarray(16, 32), ciphertext])));
}

export async function encryptKey(
	privateKey: string,
	password: string,
	params = SCRYPT
): Promise<Keystore> {
	const salt = randomBytes(32);
	const iv = randomBytes(16);
	const derived = await deriveKey(password, salt, params);
	const cipher = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
	const ciphertext = Buffer.concat([
		cipher.update(bytes(BigInt(privateKey).toString(16).padStart(64, "0"))),
		cipher.final(),
	]);
	return {
		version: 3,
		id: randomUUID(),
		crypto: {
			cipher: "aes-128-ctr",
			cipherparams: { iv: iv.toString("hex") },
			ciphertext: ciphertext.toString("hex"),
			kdf: "scrypt",
			kdfparams: { dklen: 32, ...params, salt: salt.toString("hex") },
			mac: computeMac(derived, ciphertext).toString("hex"),
		},
	};
}

export function parseKeystore(contents: string): Keystore {
	try {
		return keystoreSchema.parse(JSON.parse(contents));
	} catch {
		// Without the cause: the parser quotes the file, which could be a plain private key.
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			"The file is not a supported keystore. Expected version 3 with scrypt and aes-128-ctr, as starkli writes it."
		);
	}
}

/** Returns the private key as 0x-hex, or throws KEYSTORE_LOCKED for a wrong password. */
export async function decryptKey({ crypto }: Keystore, password: string): Promise<string> {
	const derived = await deriveKey(password, bytes(crypto.kdfparams.salt), crypto.kdfparams);
	const ciphertext = bytes(crypto.ciphertext);
	const expected = bytes(crypto.mac);
	const actual = computeMac(derived, ciphertext);
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
		throw new StarkfiError(ErrorCode.KEYSTORE_LOCKED, "Wrong keystore password.");
	}
	const decipher = createDecipheriv(
		"aes-128-ctr",
		derived.subarray(0, 16),
		bytes(crypto.cipherparams.iv)
	);
	const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	return `0x${key.toString("hex").replace(/^0+/, "")}`;
}
