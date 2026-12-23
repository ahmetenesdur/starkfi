import { checkAuthServerHealth, sessionServerUrl, type AuthServerHealth } from "../api/client.js";
import { describeFees, resolveSettings } from "../config/settings.js";
import { checkFibrousHealth } from "../fibrous/health.js";
import { readLimits, spentToday, type Limits } from "../limits/limits.js";
import { isLocked } from "../wallet/local.js";
import { getSession, isExpired } from "./active.js";
import { sessionTokenExpiry, type Session } from "./session.js";

export interface Status {
	/** Whether a wallet is connected. That is enough to read and simulate. */
	authenticated: boolean;
	/** Whether it can sign transactions right now. */
	canSign: boolean;
	/** "local": the key is on this machine. "privy": an auth server signs. */
	type?: "privy" | "local";
	address?: string;
	network: string;
	feeMode: string;
	sessionExpires?: string;
	message?: string;
	authServer?: { url: string; ok: boolean; message?: string };
	fibrous: { ok: boolean; message?: string };
	limits?: Limits & { spentLast24hUsd?: number };
}

export async function getStatus(): Promise<Status> {
	const session = getSession();
	const { network, fees } = resolveSettings(session);
	const limits = readLimits();
	const hasLimits = Object.values(limits).some((value) => value !== undefined);

	const authServerUrl = session?.type === "privy" ? sessionServerUrl(session) : null;
	const [fibrous, authServer] = await Promise.all([
		checkFibrousHealth(),
		authServerUrl === null ? null : checkAuthServerHealth(authServerUrl),
	]);

	const expiry = session?.type === "privy" ? sessionTokenExpiry(session.token) : null;
	const message = problemWith(session, authServer);
	return {
		authenticated: session !== null && !isExpired(session),
		canSign: message === undefined,
		...(session ? { type: session.type, address: session.address } : {}),
		network,
		feeMode: describeFees(fees),
		...(expiry ? { sessionExpires: expiry.toISOString() } : {}),
		...(message === undefined ? {} : { message }),
		...(authServer && authServerUrl
			? { authServer: { url: authServerUrl, ...authServer } }
			: {}),
		fibrous,
		...(hasLimits
			? {
					limits: {
						...limits,
						...(limits.dailyUsd === undefined
							? {}
							: { spentLast24hUsd: Math.round(spentToday() * 100) / 100 }),
					},
				}
			: {}),
	};
}

/** Why no transaction can be signed right now. */
function problemWith(
	session: Session | null,
	authServer: AuthServerHealth | null
): string | undefined {
	if (!session) {
		return "No wallet connected. 'starkfi auth create' makes one on this machine; 'starkfi auth login <email>' uses an auth server.";
	}
	if (isExpired(session)) {
		return "The session expired. Log in again with 'starkfi auth login <email>'.";
	}
	if (isLocked(session)) {
		return "The wallet is locked: it can simulate transactions, but not sign them. The user can set STARKFI_KEYSTORE_PASSWORD in the environment StarkFi runs in, or run the command in a terminal.";
	}
	if (authServer?.ok === false) {
		return "The auth server does not answer, and nothing can be signed without it.";
	}
	return undefined;
}
