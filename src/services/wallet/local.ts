import { readdirSync } from "node:fs";
import { join } from "node:path";
import { CallData, ec, hash, type Calldata, type RpcProvider } from "starknet";
import {
	accountPresets,
	fromAddress,
	StarkSigner,
	type Address,
	type SignerInterface,
} from "starkzap";
import { DATA_DIR } from "../../lib/config.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { readPrivateFile, writePrivateFile } from "../../lib/private-file.js";
import { canPrompt, promptSecret } from "../../lib/prompt.js";
import { ACCOUNT_CLASSES, NETWORKS, type AccountClass } from "../../lib/types.js";
import { parseAddress, sameAddress } from "../../lib/validation.js";
import type { LocalSession, Session } from "../auth/session.js";
import { isDeployed } from "../rpc/view.js";
import type { WalletContext } from "./context.js";
import { decryptKey, encryptKey, parseKeystore } from "./keystore.js";

/** Wallets whose key stays on this machine: no auth server, no third party that can sign. */

const KEYSTORE_DIR = join(DATA_DIR, "keystores");

/** Same class Privy wallets use; it supports outside execution, which the paymaster needs. */
export const DEFAULT_ACCOUNT_CLASS: AccountClass = "argentXV050";

export function generatePrivateKey(): string {
	return `0x${Buffer.from(ec.starkCurve.utils.randomPrivateKey()).toString("hex")}`;
}

/** Validates a Stark private key and returns it as 0x-hex. */
export function parsePrivateKey(input: string): string {
	const value = input.trim();
	const key = /^(0x)?[0-9a-fA-F]{1,64}$/.test(value)
		? BigInt(`0x${value.replace(/^0x/, "")}`)
		: 0n;
	if (key === 0n || key >= ec.starkCurve.CURVE.n) {
		// The input is never echoed: it is a secret, even when malformed.
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"Invalid private key. Expected a Stark private key: 0x followed by up to 64 hex digits."
		);
	}
	return `0x${key.toString(16)}`;
}

export function publicKeyOf(privateKey: string): string {
	return ec.starkCurve.getStarkKey(privateKey);
}

export interface AccountDeployment {
	classHash: string;
	addressSalt: string;
	constructorCalldata: Calldata;
	contractAddress: Address;
}

/** What deploys the account of this class with this key, and where. */
export function accountDeployment(
	publicKey: string,
	accountClass: AccountClass
): AccountDeployment {
	const { classHash, getSalt, buildConstructorCalldata } = accountPresets[accountClass];
	const addressSalt = getSalt?.(publicKey) ?? publicKey;
	const constructorCalldata = CallData.compile(buildConstructorCalldata(publicKey));
	return {
		classHash,
		addressSalt,
		constructorCalldata,
		contractAddress: fromAddress(
			hash.calculateContractAddressFromHash(addressSalt, classHash, constructorCalldata, 0)
		),
	};
}

/**
 * What puts the account of the session on chain: `alone`, or with its first transaction.
 * Throws when StarkFi cannot do that.
 */
export function deploymentOf(
	{ wallet, session, fees }: Pick<WalletContext, "wallet" | "session" | "fees">,
	{ alone = false } = {}
): AccountDeployment {
	const accountClass = session?.type === "local" ? session.accountClass : DEFAULT_ACCOUNT_CLASS;
	const deployment = session && accountDeployment(session.publicKey, accountClass);
	if (!deployment || !sameAddress(deployment.contractAddress, wallet.address)) {
		throw new StarkfiError(
			ErrorCode.WALLET_NOT_DEPLOYED,
			`The account ${wallet.address} is not deployed yet, and its address does not follow from ` +
				"this key. Deploy it with the wallet it comes from."
		);
	}
	// Its constructor reads the signature, which neither a simulation nor a paymaster has.
	if (accountClass === "braavos" && !(alone && fees.mode === "direct")) {
		throw new StarkfiError(
			ErrorCode.WALLET_NOT_DEPLOYED,
			"A Braavos account has to be deployed before anything else, and without a paymaster. Send it some STRK, then run " +
				`${fees.mode === "direct" ? "" : "'starkfi config set-gas-token direct' and "}'starkfi deploy'.`
		);
	}
	return deployment;
}

/** The address at which an account of this class with this key is (or would be) deployed. */
export function accountAddress(publicKey: string, accountClass: AccountClass): Address {
	return accountDeployment(publicKey, accountClass).contractAddress;
}

/** A session for STARKFI_PRIVATE_KEY, or null when it is not set. */
export function sessionFromEnvironment(): LocalSession | null {
	const { STARKFI_PRIVATE_KEY, STARKFI_ACCOUNT_ADDRESS, STARKFI_NETWORK } = process.env;
	if (!STARKFI_PRIVATE_KEY) return null;
	const publicKey = publicKeyOf(parsePrivateKey(STARKFI_PRIVATE_KEY));
	return {
		type: "local",
		network: NETWORKS.find((network) => network === STARKFI_NETWORK) ?? "mainnet",
		address: STARKFI_ACCOUNT_ADDRESS
			? parseAddress(STARKFI_ACCOUNT_ADDRESS, "STARKFI_ACCOUNT_ADDRESS")
			: accountAddress(publicKey, DEFAULT_ACCOUNT_CLASS),
		publicKey,
		accountClass: DEFAULT_ACCOUNT_CLASS,
	};
}

/** Addresses are padded, so one account has one file name. */
function keystorePath(address: string): string {
	return join(KEYSTORE_DIR, `${fromAddress(address)}.json`);
}

/** The public half of a local wallet; with a network it is a LocalSession. */
export interface StoredWallet {
	address: Address;
	publicKey: string;
	accountClass: AccountClass;
}

/** Encrypts the key and stores it. The metadata next to it is public. */
export async function storeWallet(
	wallet: StoredWallet,
	privateKey: string,
	password: string
): Promise<string> {
	const path = keystorePath(wallet.address);
	const keystore = await encryptKey(privateKey, password);
	writePrivateFile(path, JSON.stringify({ ...keystore, starkfi: wallet }, null, 2));
	return path;
}

export function listWallets(): StoredWallet[] {
	let files: string[];
	try {
		files = readdirSync(KEYSTORE_DIR);
	} catch {
		return [];
	}
	return files
		.filter((file) => file.endsWith(".json"))
		.flatMap((file) => {
			const contents = readPrivateFile(join(KEYSTORE_DIR, file));
			const wallet = contents === null ? null : readMetadata(contents);
			return wallet ? [wallet] : [];
		});
}

/** null when the file is not a wallet of StarkFi, or damaged. The others still work. */
function readMetadata(contents: string): StoredWallet | null {
	let parsed: { starkfi?: Partial<StoredWallet> } | null;
	try {
		parsed = JSON.parse(contents) as typeof parsed;
	} catch {
		return null;
	}
	const { address, publicKey, accountClass } = parsed?.starkfi ?? {};
	return address && publicKey && accountClass && ACCOUNT_CLASSES.includes(accountClass)
		? { address, publicKey, accountClass }
		: null;
}

/** Whether signing needs a password that nobody is there to type. */
export function isLocked(session: Session): boolean {
	const { STARKFI_PRIVATE_KEY, STARKFI_KEYSTORE_PASSWORD } = process.env;
	return (
		session.type === "local" &&
		!STARKFI_PRIVATE_KEY &&
		!STARKFI_KEYSTORE_PASSWORD &&
		!canPrompt()
	);
}

/** Reads and decrypts a local wallet's key. Asks for the password only on a terminal. */
export async function unlockWallet(session: LocalSession): Promise<string> {
	if (process.env.STARKFI_PRIVATE_KEY) return parsePrivateKey(process.env.STARKFI_PRIVATE_KEY);

	const contents = readPrivateFile(keystorePath(session.address));
	if (contents === null) {
		throw new StarkfiError(
			ErrorCode.WALLET_NOT_FOUND,
			`No keystore for ${session.address} on this machine. Import the key with 'starkfi auth import'.`
		);
	}
	const password =
		process.env.STARKFI_KEYSTORE_PASSWORD ||
		(canPrompt() ? await promptSecret(`Keystore password for ${session.address}: `) : "");
	if (!password) {
		throw new StarkfiError(
			ErrorCode.KEYSTORE_LOCKED,
			"The wallet is locked. Set STARKFI_KEYSTORE_PASSWORD in the environment StarkFi runs in."
		);
	}

	const privateKey = await decryptKey(parseKeystore(contents), password);
	if (BigInt(publicKeyOf(privateKey)) !== BigInt(session.publicKey)) {
		throw new StarkfiError(
			ErrorCode.WALLET_NOT_FOUND,
			`The keystore for ${session.address} holds a different key. Import the right one with 'starkfi auth import'.`
		);
	}
	return privateKey;
}

/** Signs with a local key that is decrypted on the first signature, so reads never ask for it. */
export class LocalSigner implements SignerInterface {
	#signer: Promise<StarkSigner> | null = null;

	constructor(private readonly session: LocalSession) {}

	getPubKey(): Promise<string> {
		return Promise.resolve(this.session.publicKey);
	}

	async signRaw(messageHash: string) {
		this.#signer ??= unlockWallet(this.session).then((key) => new StarkSigner(key));
		try {
			return (await this.#signer).signRaw(messageHash);
		} catch (error) {
			// A mistyped password must not lock the wallet for the rest of the process.
			this.#signer = null;
			throw error;
		}
	}
}

/**
 * Finds the deployed account that belongs to a key. Every known class gives the
 * key a different address, so an imported key alone does not say which is in use.
 */
export async function findDeployedAccount(
	provider: RpcProvider,
	publicKey: string
): Promise<StoredWallet | null> {
	const candidates = ACCOUNT_CLASSES.map((accountClass) => ({
		address: accountAddress(publicKey, accountClass),
		publicKey,
		accountClass,
	}));
	const deployed = await Promise.all(
		candidates.map(async ({ address }) => isDeployed(provider, address))
	);
	return candidates.find((_, index) => deployed[index]) ?? null;
}

/** Asks a deployed account whether it accepts this key's signature. */
export async function controlsAccount(
	provider: RpcProvider,
	address: Address,
	privateKey: string
): Promise<boolean> {
	const message = `0x${hash.starknetKeccak(`starkfi:${address}`).toString(16)}`;
	const { r, s } = ec.starkCurve.sign(message, privateKey);
	try {
		const [verdict] = await provider.callContract({
			contractAddress: address,
			entrypoint: "is_valid_signature",
			calldata: CallData.compile([message, [`0x${r.toString(16)}`, `0x${s.toString(16)}`]]),
		});
		// 'VALID' as a short string; accounts from before SRC-6 answer 1.
		return verdict !== undefined && [0x56414c4944n, 1n].includes(BigInt(verdict));
	} catch (error) {
		if (error instanceof StarkfiError) throw error;
		// The account rejects the signature by reverting.
		return false;
	}
}
