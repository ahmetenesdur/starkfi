import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { accountAddress, DEFAULT_ACCOUNT_CLASS, sessionFromEnvironment } from "../wallet/local.js";
import { loadSession, sessionTokenExpiry, type Session } from "./session.js";

/** A token that expires this soon counts as expired, so it never runs out between signing and sending. */
const EXPIRY_MARGIN_MS = 5 * 60_000;

/**
 * The active session: STARKFI_PRIVATE_KEY when set, else the one on disk.
 * It may be expired; reads do not need a valid token.
 */
export function getSession(): Session | null {
	const session = sessionFromEnvironment() ?? loadSession();
	// StarkFi signs for the account that follows from the public key. The stored address is
	// only a copy: the Telegram bot writes session files too, with what its server says.
	return session?.type === "privy"
		? { ...session, address: accountAddress(session.publicKey, DEFAULT_ACCOUNT_CLASS) }
		: session;
}

/** Whether the auth server has stopped to sign for this session, or is about to. */
export function isExpired(session: Session): boolean {
	const expiry = session.type === "privy" ? sessionTokenExpiry(session.token) : null;
	return expiry !== null && Date.now() >= expiry.getTime() - EXPIRY_MARGIN_MS;
}

/** The active session. Unless its token may be expired, it is able to sign. */
export function requireSession({ mayBeExpired = false } = {}): Session {
	const session = getSession();
	if (!session) {
		throw new StarkfiError(
			ErrorCode.AUTH_REQUIRED,
			"No wallet connected. Run 'starkfi auth create' for a wallet on this machine, or " +
				"'starkfi auth login <email>' to use an auth server."
		);
	}
	if (!mayBeExpired && isExpired(session)) {
		throw new StarkfiError(
			ErrorCode.SESSION_EXPIRED,
			"Session expired. Log in again with 'starkfi auth login <email>'."
		);
	}
	return session;
}
