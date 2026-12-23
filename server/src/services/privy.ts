import { AsyncLocalStorage } from "node:async_hooks";
import {
	APIConnectionTimeoutError,
	NotFoundError,
	PrivyClient,
	type User,
	type Wallet,
} from "@privy-io/node";
import { z } from "zod";
import { accountAddress, feltSchema } from "../lib/account.js";
import { config } from "../lib/config.js";
import { ApiError } from "../lib/errors.js";
import { log } from "../lib/logger.js";
import { isTimeoutError, withTimeout } from "../lib/timeout.js";
import { createTtlCache } from "../lib/ttl-cache.js";

const PRIVY_TIMEOUT_MS = 10_000;

/** Aborts the HTTP requests of the SDK call that is running. */
const sdkCallSignal = new AsyncLocalStorage<AbortSignal>();

let privyInstance: PrivyClient | null = null;

function getPrivyClient(): PrivyClient {
	privyInstance ??= new PrivyClient({
		appId: config.PRIVY_APP_ID,
		appSecret: config.PRIVY_APP_SECRET,
		fetch: (url, init) => fetch(url, { ...init, signal: sdkCallSignal.getStore() }),
		// Set here so that PRIVY_API_LOG cannot turn on SDK logging, which prints request bodies.
		logLevel: "warn",
	});
	return privyInstance;
}

/**
 * Runs one SDK call with a limit of PRIVY_TIMEOUT_MS for all of it. The SDK's own `timeout` option
 * restarts with each of its retries and ends at the response headers. Aborting the requests also
 * keeps a retry from writing to Privy after the caller was told that the call failed.
 */
function callPrivy<T>(call: (privy: PrivyClient) => Promise<T>): Promise<T> {
	return withTimeout(PRIVY_TIMEOUT_MS, (signal) =>
		sdkCallSignal.run(signal, () => call(getPrivyClient()))
	);
}

/**
 * Logs why a Privy request failed and returns the error for the client. The client learns which
 * step failed, not what Privy answered, and never sees Privy's status as its own: a 401 or 403
 * from Privy is about the server's credentials, not about the user's.
 */
function privyFailure(
	code: string,
	message: string,
	error: unknown,
	fields: Record<string, unknown> = {}
): ApiError {
	log.error(code, { ...fields, error });
	if (isTimeoutError(error) || error instanceof APIConnectionTimeoutError) {
		const seconds = PRIVY_TIMEOUT_MS / 1000;
		return new ApiError(
			504,
			`Privy did not respond within ${seconds} seconds. ${message}`,
			code
		);
	}
	return new ApiError(502, message, code);
}

interface OtpReply {
	ok: boolean;
	status: number;
	/** Privy's machine-readable error code, if the body has one. */
	errorCode: string | undefined;
	body: string;
}

/** Calls Privy's passwordless login API, which the server SDK has no methods for. */
function postOtp(step: "init" | "authenticate", body: Record<string, string>): Promise<OtpReply> {
	const { PRIVY_APP_ID, PRIVY_APP_SECRET } = config;
	const credentials = Buffer.from(`${PRIVY_APP_ID}:${PRIVY_APP_SECRET}`).toString("base64");

	return withTimeout(PRIVY_TIMEOUT_MS, async (signal) => {
		const res = await fetch(`https://auth.privy.io/api/v1/passwordless/${step}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Basic ${credentials}`,
				"privy-app-id": PRIVY_APP_ID,
				Origin: config.PUBLIC_URL ?? `http://localhost:${config.PORT}`,
			},
			body: JSON.stringify(body),
			signal,
		});
		const text = await res.text();
		return {
			ok: res.ok,
			status: res.status,
			errorCode: parseJson(text, z.object({ code: z.string() }))?.code,
			body: text,
		};
	});
}

function parseJson<T>(text: string, schema: z.ZodType<T>): T | undefined {
	try {
		return schema.safeParse(JSON.parse(text)).data;
	} catch {
		return undefined;
	}
}

export async function sendOtp(email: string): Promise<void> {
	const code = "OTP_INIT_FAILED";
	let reply: OtpReply;
	try {
		reply = await postOtp("init", { email });
	} catch (error) {
		throw privyFailure(code, "Failed to send OTP. Please try again.", error, { email });
	}
	if (reply.ok) return;

	log.error(code, { email, status: reply.status, response: reply.body });

	if (reply.status === 429) {
		throw new ApiError(429, "Too many OTP requests. Please try again later.", code);
	}
	// Privy reports a wrong PRIVY_APP_ID or PRIVY_APP_SECRET as 400 with this code, not as 401.
	const badCredentials = reply.errorCode === "missing_or_invalid_privy_app_id";
	if ((reply.status === 400 || reply.status === 422) && !badCredentials) {
		throw new ApiError(400, "Privy cannot send an OTP to this email address.", code);
	}
	throw new ApiError(502, "Failed to send OTP. The server log has the reason.", code);
}

export async function verifyOtp(email: string, otp: string): Promise<{ userId: string }> {
	const code = "OTP_VERIFY_FAILED";
	let reply: OtpReply;
	try {
		reply = await postOtp("authenticate", { email, code: otp });
	} catch (error) {
		throw privyFailure(code, "OTP verification failed. Please try again.", error, { email });
	}

	// invalid_credentials (HTTP 422) is Privy's code for a wrong, expired or used OTP, invalid_data
	// the one for malformed input. Any other refusal, even a 401, is not about what the user typed.
	if (reply.errorCode === "invalid_credentials" || reply.errorCode === "invalid_data") {
		log.warn(code, { email, status: reply.status, response: reply.body });
		throw new ApiError(401, "Invalid OTP code", code);
	}

	const userId = reply.ok
		? parseJson(reply.body, z.object({ user: z.object({ id: z.string().min(1) }) }))?.user.id
		: undefined;
	if (userId === undefined) {
		// A successful reply holds the user's Privy tokens, so its body stays out of the log.
		const response = reply.ok ? "no user id" : reply.body;
		log.error(code, { email, status: reply.status, response });
		throw new ApiError(502, "OTP verification failed. The server log has the reason.", code);
	}
	return { userId };
}

export interface ServerWallet {
	id: string;
	/** The StarkFi account of the wallet's key, see accountAddress(). */
	address: string;
	publicKey: string;
	/**
	 * Key quorum that owns the wallet, or null for an app-owned wallet. Privy
	 * requires authorization signatures from the owner for every action with an
	 * owned wallet (POST /v1/wallets/{id}/rpc, which rawSign uses), so the server
	 * can sign with its app secret alone only when this is null.
	 * https://docs.privy.io/api-reference/authorization-signatures
	 */
	ownerId: string | null;
}

/** Throws without a public key. The account follows from it, so no other value can stand in. */
function toServerWallet(wallet: Wallet): ServerWallet {
	const publicKey = feltSchema.safeParse(wallet.public_key);
	if (!publicKey.success) {
		throw new Error(`Privy returned no Starknet public key for wallet ${wallet.id}`);
	}
	return {
		id: wallet.id,
		address: accountAddress(publicKey.data),
		publicKey: publicKey.data,
		ownerId: wallet.owner_id,
	};
}

/** The id of the wallet that the server created for a user, if it has. */
function walletIdOf(metadata: User["custom_metadata"]): string | undefined {
	const id = metadata?.server_wallet_id;
	return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * Returns the user's recorded server wallet, or null only when the user has no
 * wallet on record. Any failure to load a recorded wallet is an error: callers
 * create a wallet on null, and that must never silently replace an existing one.
 *
 * `userId` has to be the user that Privy verified. Looking up the typed email
 * address instead can miss the user, because Privy may know another spelling.
 */
export async function findExistingWallet(userId: string): Promise<ServerWallet | null> {
	let recorded: string | undefined;
	try {
		const user = await callPrivy((privy) => privy.users()._get(userId));
		recorded = walletIdOf(user.custom_metadata);
	} catch (error) {
		throw privyFailure("WALLET_LOOKUP_FAILED", "Failed to look up wallet", error, { userId });
	}

	if (recorded === undefined) return null;

	const walletId = recorded;
	try {
		return toServerWallet(await callPrivy((privy) => privy.wallets().get(walletId)));
	} catch (error) {
		throw privyFailure(
			"WALLET_LOOKUP_FAILED",
			"Your account has a wallet on record that could not be loaded. No new wallet was created; please try again later.",
			error,
			{ userId, walletId }
		);
	}
}

export async function createAgentWallet(): Promise<ServerWallet> {
	try {
		return toServerWallet(
			await callPrivy((privy) => privy.wallets().create({ chain_type: "starknet" }))
		);
	} catch (error) {
		throw privyFailure("WALLET_CREATE_FAILED", "Failed to create Starknet wallet", error);
	}
}

/** Records the user's first wallet. Fails when there is one already: that is where the funds are. */
export async function saveWalletIdToUser(userId: string, walletId: string): Promise<void> {
	try {
		// setCustomMetadata replaces the whole object; keep the session epoch.
		const { custom_metadata } = await callPrivy((privy) => privy.users()._get(userId));
		const recorded = walletIdOf(custom_metadata);
		if (recorded !== undefined) {
			log.warn("WALLET_ALREADY_RECORDED", { userId, walletId, recorded });
			throw new ApiError(
				409,
				"Another login has just created a wallet for your account. Log in again to use it.",
				"WALLET_ALREADY_RECORDED"
			);
		}
		await callPrivy((privy) =>
			privy.users().setCustomMetadata(userId, {
				custom_metadata: { ...custom_metadata, server_wallet_id: walletId },
			})
		);
	} catch (error) {
		if (error instanceof ApiError) throw error;
		throw privyFailure("METADATA_SAVE_FAILED", "Failed to save wallet metadata", error, {
			userId,
			walletId,
		});
	}
}

/**
 * Session revocation. Each user's Privy custom metadata (where the server
 * already records `server_wallet_id`) holds a session epoch; every JWT carries
 * the epoch it was issued under. Logging out increments the epoch, which
 * invalidates every token issued before it.
 *
 * Every instance keeps the epochs it read for SESSION_EPOCH_TTL_MS, so that not
 * every signing request costs a Privy request. The instance that handles a
 * logout rejects the old tokens at once, any other within that time.
 */
const SESSION_EPOCH_KEY = "session_epoch";
const SESSION_EPOCH_TTL_MS = 15_000;

const sessionEpochs = createTtlCache<number>({ ttlMs: SESSION_EPOCH_TTL_MS, maxEntries: 10_000 });

function sessionEpochOf(metadata: User["custom_metadata"]): number {
	const epoch = metadata?.[SESSION_EPOCH_KEY];
	return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : 0;
}

async function getUserById(userId: string): Promise<User> {
	try {
		return await callPrivy((privy) => privy.users()._get(userId));
	} catch (error) {
		if (error instanceof NotFoundError) {
			throw new ApiError(401, "Unauthorized", "UNAUTHORIZED");
		}
		throw privyFailure(
			"SESSION_CHECK_FAILED",
			"Could not verify the session. Please try again.",
			error,
			{ userId }
		);
	}
}

/**
 * Reads the user's session epoch from Privy, for a token that is about to be issued. A cached
 * epoch will not do: if another instance has handled a logout since, the new token would stop
 * working as soon as the cached value expires.
 */
export async function getSessionEpoch(userId: string): Promise<number> {
	const readAt = Date.now();
	const epoch = sessionEpochOf((await getUserById(userId)).custom_metadata);
	const cached = sessionEpochs.get(userId);
	// Epochs only grow. A read that was under way during a logout must not undo it.
	if (cached !== undefined && cached > epoch) return cached;
	sessionEpochs.set(userId, epoch, readAt);
	return epoch;
}

/** Whether a token issued under `tokenEpoch` is still valid, i.e. no logout followed it. */
export async function isSessionCurrent(userId: string, tokenEpoch: number): Promise<boolean> {
	const cached = sessionEpochs.get(userId);
	// A token from a later epoch than the cached one was issued after a logout on another instance.
	const epoch =
		cached === undefined || cached < tokenEpoch ? await getSessionEpoch(userId) : cached;
	return epoch === tokenEpoch;
}

/** Revokes every token issued to the user so far. */
export async function revokeSessions(userId: string): Promise<void> {
	const { custom_metadata } = await getUserById(userId);
	const epoch = sessionEpochOf(custom_metadata) + 1;
	try {
		await callPrivy((privy) =>
			privy.users().setCustomMetadata(userId, {
				custom_metadata: { ...custom_metadata, [SESSION_EPOCH_KEY]: epoch },
			})
		);
	} catch (error) {
		// Privy may have stored the new epoch all the same, so the next request has to read it.
		sessionEpochs.delete(userId);
		throw privyFailure("SESSION_REVOKE_FAILED", "Failed to revoke the session", error, {
			userId,
		});
	}
	sessionEpochs.set(userId, epoch);
}

export async function signHash(walletId: string, hash: string): Promise<{ signature: string }> {
	try {
		const { signature } = await callPrivy((privy) =>
			privy.wallets().rawSign(walletId, { params: { hash } })
		);
		return { signature };
	} catch (error) {
		throw privyFailure(
			"SIGN_HASH_FAILED",
			"The hash could not be signed. Please try again later.",
			error,
			{ walletId }
		);
	}
}
