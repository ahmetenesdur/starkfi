import { join } from "node:path";
import { fromAddress, type Address } from "starkzap";
import { z } from "zod";
import { DATA_DIR } from "../../lib/config.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { readPrivateFile, writePrivateFile } from "../../lib/private-file.js";
import { canPrompt, promptNewPassword, promptSecret } from "../../lib/prompt.js";
import { parseAddress } from "../../lib/validation.js";
import type { WalletContext } from "../wallet/context.js";
import { decryptKey, encryptKey, parseKeystore, type Keystore } from "../wallet/keystore.js";
import { generatePrivateKey, parsePrivateKey } from "../wallet/local.js";
import { tongoAddressOf } from "./address.js";
import { defaultTongoContract, readTongoContract, type TongoContract } from "./contract.js";

/**
 * The Tongo key controls the confidential balance and nobody can restore it, so the file
 * is only ever replaced by one that holds the same key.
 */

export const TONGO_KEY_FILE = join(DATA_DIR, "confidential.json");

const encryptedSchema = z.object({
	starkfi: z.object({ tongoAddress: z.string(), contractAddress: z.string() }),
});

/** How earlier versions stored it. */
const plainSchema = z.object({ privateKey: z.string().min(1), contractAddress: z.string() });

type StoredKey =
	| { encrypted: true; keystore: Keystore; tongoAddress: string; contractAddress: string }
	| { encrypted: false; privateKey: string; tongoAddress: string; contractAddress: string };

function readStoredKey(): StoredKey | null {
	const contents = readPrivateFile(TONGO_KEY_FILE);
	if (contents === null) return null;
	try {
		const json: unknown = JSON.parse(contents);
		const plain = plainSchema.safeParse(json);
		if (plain.success) {
			const privateKey = parseTongoKey(plain.data.privateKey);
			return {
				encrypted: false,
				privateKey,
				tongoAddress: tongoAddressOf(privateKey),
				contractAddress: plain.data.contractAddress,
			};
		}
		return {
			encrypted: true,
			keystore: parseKeystore(contents),
			...encryptedSchema.parse(json).starkfi,
		};
	} catch {
		// No cause: a JSON or schema error can quote the file, and with it the key.
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`${TONGO_KEY_FILE} is damaged. It may hold the only copy of your Tongo key: restore it from a backup, or move it away before you run 'starkfi conf-setup'.`
		);
	}
}

/** Accepts what the Tongo SDK accepts: hex, or a decimal number. */
export function parseTongoKey(input: string): string {
	const value = input.trim();
	return parsePrivateKey(/^\d{1,77}$/.test(value) ? `0x${BigInt(value).toString(16)}` : value);
}

/** Whether conf-setup has a key to work with, so the user need not enter one. */
export function hasTongoKey(): boolean {
	return readStoredKey() !== null;
}

function keystorePassword(purpose: "encrypt" | "unlock"): Promise<string> {
	const fromEnv = process.env.STARKFI_KEYSTORE_PASSWORD;
	if (fromEnv) return Promise.resolve(fromEnv);
	if (canPrompt()) {
		return purpose === "encrypt"
			? promptNewPassword()
			: promptSecret("Password of your Tongo key: ");
	}
	throw new StarkfiError(
		ErrorCode.KEYSTORE_LOCKED,
		purpose === "encrypt"
			? "A password is needed to encrypt the key. Run this in a terminal, or set STARKFI_KEYSTORE_PASSWORD."
			: "The Tongo key is locked. Set STARKFI_KEYSTORE_PASSWORD in the environment StarkFi runs in."
	);
}

export interface TongoKeySource {
	/** null when no contract was chosen: the key comes from the environment. */
	contractAddress: Address | null;
	/** Asks for the password when the key is encrypted, so call it after everything else is valid. */
	unlock: () => Promise<string>;
}

/** Finds the key in the environment or on disk; null when there is none. */
export function findTongoKey(): TongoKeySource | null {
	const stored = readStoredKey();
	const contractAddress =
		stored && parseAddress(stored.contractAddress, "Tongo contract address");

	const fromEnv = process.env.STARKFI_TONGO_KEY;
	if (fromEnv) {
		return { contractAddress, unlock: () => Promise.resolve(parseTongoKey(fromEnv)) };
	}
	if (!stored) return null;
	if (!stored.encrypted) {
		throw new StarkfiError(
			ErrorCode.CONFIDENTIAL_NOT_CONFIGURED,
			"Your Tongo key was stored without encryption by an earlier version. Run 'starkfi conf-setup' in a terminal to encrypt it; the key and the balance stay the same."
		);
	}
	const { keystore } = stored;
	return {
		contractAddress,
		unlock: async () => decryptKey(keystore, await keystorePassword("unlock")),
	};
}

export interface ConfidentialSetup {
	/** What happened to the key. */
	key: "created" | "imported" | "encrypted" | "unchanged";
	address: string;
	contract: TongoContract;
	file: string;
}

/**
 * Stores a Tongo key encrypted, together with the contract it is used with. Without a
 * key it keeps the stored one: encrypts it if it is not, and applies a new contract.
 */
export async function setupConfidential(
	ctx: WalletContext,
	input: { key?: string; generate?: boolean; contract?: string }
): Promise<ConfidentialSetup> {
	const stored = readStoredKey();
	if (input.generate && input.key !== undefined) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"Either enter a key or generate a new one, not both."
		);
	}
	const key = input.generate
		? generatePrivateKey()
		: input.key === undefined
			? undefined
			: parseTongoKey(input.key);
	if (!stored && key === undefined) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"There is no Tongo key yet. Create one with --generate, pass yours with --key-stdin, or run this in a terminal to enter it."
		);
	}
	const address = key === undefined ? stored!.tongoAddress : tongoAddressOf(key);
	if (stored && stored.tongoAddress !== address) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`${TONGO_KEY_FILE} already holds the key of ${stored.tongoAddress}, and replacing it could lose that account's balance. Move the file to a safe place first, then run this again.`
		);
	}

	const contract = await readTongoContract(
		ctx,
		input.contract !== undefined
			? parseAddress(input.contract, "Tongo contract address")
			: stored
				? fromAddress(stored.contractAddress)
				: defaultTongoContract(ctx)
	);
	const result = { address, contract, file: TONGO_KEY_FILE };
	const metadata = { starkfi: { tongoAddress: address, contractAddress: contract.address } };

	const secret = key ?? (stored?.encrypted === false ? stored.privateKey : undefined);
	if (secret === undefined) {
		const { keystore } = stored as Extract<StoredKey, { encrypted: true }>;
		writePrivateFile(TONGO_KEY_FILE, JSON.stringify({ ...keystore, ...metadata }, null, 2));
		return { key: "unchanged", ...result };
	}

	const password = await keystorePassword("encrypt");
	const keystore = await encryptKey(secret, password);
	// The next line replaces what may be the only copy, so prove the new one can be read.
	if (BigInt(await decryptKey(keystore, password)) !== BigInt(secret)) {
		throw new StarkfiError(
			ErrorCode.CONFIDENTIAL_FAILED,
			"The key could not be encrypted. Nothing was changed."
		);
	}
	writePrivateFile(TONGO_KEY_FILE, JSON.stringify({ ...keystore, ...metadata }, null, 2));
	return {
		key: input.generate ? "created" : key === undefined ? "encrypted" : "imported",
		...result,
	};
}
