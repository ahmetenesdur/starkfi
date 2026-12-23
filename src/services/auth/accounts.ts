import type { RpcProvider } from "starknet";
import type { Address } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { NETWORKS, type AccountClass, type Network } from "../../lib/types.js";
import { parseAddress, parseChoice, sameAddress } from "../../lib/validation.js";
import { apiVerify, authServerUrl } from "../api/client.js";
import { setNetwork } from "../config/actions.js";
import { readConfig } from "../config/config.js";
import { resolveSettings } from "../config/settings.js";
import { isDeployed } from "../rpc/view.js";
import {
	accountAddress,
	controlsAccount,
	DEFAULT_ACCOUNT_CLASS,
	findDeployedAccount,
	generatePrivateKey,
	listWallets,
	publicKeyOf,
	storeWallet,
	type StoredWallet,
} from "../wallet/local.js";
import { saveSession, type LocalSession, type PrivySession, type Session } from "./session.js";

/** The network for a new session: the one the user names, else the one in the settings. */
export function sessionNetwork(input: string | undefined): Network {
	return input === undefined
		? resolveSettings(null).network
		: parseChoice(input, NETWORKS, "network");
}

/** The settings win over the session, so they must not name another network than the user just chose. */
function activateSession(session: Session): void {
	saveSession(session);
	const { network } = readConfig();
	if (network !== undefined && network !== session.network) setNetwork(session.network);
}

/** Exchanges the emailed code for a session on the auth server that sent it. */
export async function completeLogin(
	email: string,
	code: string,
	network: Network
): Promise<{ session: PrivySession; isExisting: boolean }> {
	const { userId, walletId, walletPublicKey, token, isExisting } = await apiVerify(email, code);
	const session: PrivySession = {
		type: "privy",
		network,
		address: accountAddress(walletPublicKey, DEFAULT_ACCOUNT_CLASS),
		userId,
		walletId,
		publicKey: walletPublicKey,
		token,
		// The token is only valid on the server that issued it.
		serverUrl: `${authServerUrl()}/sign/hash`,
	};
	activateSession(session);
	return { session, isExisting };
}

export interface LocalWallet {
	session: LocalSession;
	keystore: string;
}

/** Creates a key on this machine, encrypts it, and makes its account the active one. */
export async function createLocalWallet(network: Network, password: string): Promise<LocalWallet> {
	const privateKey = generatePrivateKey();
	const publicKey = publicKeyOf(privateKey);
	return storeAndActivate(
		{
			address: accountAddress(publicKey, DEFAULT_ACCOUNT_CLASS),
			publicKey,
			accountClass: DEFAULT_ACCOUNT_CLASS,
		},
		{ privateKey, password, network }
	);
}

/**
 * Imports an existing key. Without an address, the account is the deployed one
 * that belongs to the key, or the default account when none is deployed yet.
 */
export async function importLocalWallet(
	provider: RpcProvider,
	{
		address,
		accountClass = DEFAULT_ACCOUNT_CLASS,
		...key
	}: {
		privateKey: string;
		password: string;
		network: Network;
		address?: string;
		accountClass?: AccountClass;
	}
): Promise<LocalWallet & { deployed: boolean }> {
	const publicKey = publicKeyOf(key.privateKey);

	if (address === undefined) {
		const found = await findDeployedAccount(provider, publicKey);
		const wallet = found ?? {
			address: accountAddress(publicKey, accountClass),
			publicKey,
			accountClass,
		};
		return { ...(await storeAndActivate(wallet, key)), deployed: found !== null };
	}

	const account = parseAddress(address);
	await assertOwnsAccount(provider, account, key.privateKey, publicKey, accountClass);
	return {
		...(await storeAndActivate({ address: account, publicKey, accountClass }, key)),
		deployed: await isDeployed(provider, account),
	};
}

async function assertOwnsAccount(
	provider: RpcProvider,
	account: Address,
	privateKey: string,
	publicKey: string,
	accountClass: AccountClass
): Promise<void> {
	if (!(await isDeployed(provider, account))) {
		// Nothing on chain can confirm the key, so the address must follow from it.
		if (sameAddress(account, accountAddress(publicKey, accountClass))) return;
		throw new StarkfiError(
			ErrorCode.WALLET_NOT_FOUND,
			`${account} is not deployed, and it is not the ${accountClass} account of this key. Leave out --address to use the key's own account.`
		);
	}
	if (!(await controlsAccount(provider, account, privateKey))) {
		throw new StarkfiError(
			ErrorCode.AUTH_FAILED,
			`${account} does not accept signatures of this key. If the account has a guardian or several owners, StarkFi cannot sign for it.`
		);
	}
}

async function storeAndActivate(
	wallet: StoredWallet,
	{ privateKey, password, network }: { privateKey: string; password: string; network: Network }
): Promise<LocalWallet> {
	const keystore = await storeWallet(wallet, privateKey, password);
	const session: LocalSession = { type: "local", network, ...wallet };
	activateSession(session);
	return { session, keystore };
}

/** Makes a wallet that is already stored on this machine the active one. */
export function useLocalWallet(address: string, network: Network): LocalSession {
	const wanted = parseAddress(address);
	const wallet = listWallets().find((stored) => sameAddress(stored.address, wanted));
	if (!wallet) {
		throw new StarkfiError(
			ErrorCode.WALLET_NOT_FOUND,
			`No keystore for ${wanted} on this machine. 'starkfi auth use' lists the wallets it has.`
		);
	}
	const session: LocalSession = { type: "local", network, ...wallet };
	activateSession(session);
	return session;
}
