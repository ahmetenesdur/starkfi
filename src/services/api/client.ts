import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseHttpUrl } from "../../lib/validation.js";

/**
 * Client for the StarkFi auth server (`server/`): email OTP login, transaction
 * signing and the paymaster proxy all go through it.
 *
 * Any failure to reach a working starkfi-server becomes AUTH_SERVER_UNAVAILABLE
 * with the same actionable message: connection errors, timeouts, and responses
 * that did not come from starkfi-server, such as a hosting platform's
 * `404 {"message":"Application not found"}` or an HTML error page. Errors that
 * starkfi-server itself reports (`{ error: { code, message } }`) keep their message.
 */

const API_REQUEST_TIMEOUT_MS = 30_000;
/** The server asks Privy twice, with up to 10 s each. */
const SIGN_TIMEOUT_MS = 25_000;

export const SELF_HOSTING_GUIDE_URL =
	"https://docs.starkfi.app/docs/authentication#self-hosting-the-auth-server";

/**
 * The auth server that new logins use. There is no default: whoever runs the server can
 * sign for its users, so they have to choose it.
 */
export function authServerUrl(): string {
	const { STARKFI_API_URL } = process.env;
	if (!STARKFI_API_URL) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			"A login needs an auth server, and none is set. For a wallet on this machine, which " +
				"needs none, run 'starkfi auth create'. To use a server that you or someone you trust " +
				`runs, set STARKFI_API_URL to its address: ${SELF_HOSTING_GUIDE_URL}`
		);
	}
	return parseHttpUrl(STARKFI_API_URL, "STARKFI_API_URL");
}

/**
 * The auth server that issued a session. Sessions store its signing endpoint
 * (`<server>/sign/hash`), and the session token is only valid there.
 */
export function sessionServerUrl(session: { serverUrl: string }): string {
	return session.serverUrl.replace(/\/sign\/hash\/?$/, "").replace(/\/+$/, "");
}

export function authServerUnavailable(
	baseUrl: string,
	reason: string,
	cause?: unknown
): StarkfiError {
	return new StarkfiError(
		ErrorCode.AUTH_SERVER_UNAVAILABLE,
		`StarkFi auth server unavailable at ${baseUrl} (${reason}). Login, transaction signing ` +
			"and gas sponsorship depend on it. Check that this server is running and reachable. To " +
			"use another one, set STARKFI_API_URL to its address and log in again with 'starkfi auth " +
			"login'. A wallet on this machine needs none: 'starkfi auth create'.",
		{ serverUrl: baseUrl, reason },
		{ cause }
	);
}

/** The error body starkfi-server sends from its REST routes. */
const serverErrorSchema = z.object({
	error: z.object({ code: z.string().optional(), message: z.string() }),
});
/** Paymaster proxy responses, passed through from the upstream JSON-RPC server. */
const jsonRpcSchema = z.object({ jsonrpc: z.literal("2.0") });
const foreignErrorSchema = z.object({ message: z.string() });

/** An error that starkfi-server reports itself, in its own words. */
function serverError(status: number, { code, message }: { code?: string; message: string }) {
	let kind = ErrorCode.AUTH_FAILED;
	if (code === "UNAUTHORIZED" || code === "SESSION_REVOKED") kind = ErrorCode.SESSION_EXPIRED;
	// Too many requests, or Privy or the paymaster behind the server does not answer.
	else if (status === 429 || status >= 500) kind = ErrorCode.AUTH_SERVER_UNAVAILABLE;
	return new StarkfiError(kind, message, { status, code });
}

/**
 * fetch() against a StarkFi auth server. Throws the errors that starkfi-server reports,
 * and AUTH_SERVER_UNAVAILABLE for a response that did not come from it. Also used as the
 * paymaster RPC's fetch, so JSON-RPC error bodies pass through.
 */
export async function authServerFetch(
	baseUrl: string,
	url: string | URL | Request,
	init: RequestInit & { timeoutMs?: number; send?: typeof fetch } = {}
): Promise<Response> {
	const { timeoutMs = API_REQUEST_TIMEOUT_MS, send = fetch, ...fetchInit } = init;

	let res: Response;
	try {
		res = await send(url, { ...fetchInit, signal: AbortSignal.timeout(timeoutMs) });
	} catch (error) {
		// The transaction in this request may be on its way.
		if (error instanceof StarkfiError) throw error;
		const reason =
			error instanceof DOMException && error.name === "TimeoutError"
				? `no response within ${timeoutMs / 1000}s`
				: "connection failed";
		throw authServerUnavailable(baseUrl, reason, error);
	}

	if (res.ok) return res;

	const body: unknown = await res
		.clone()
		.json()
		.catch(() => undefined);
	if (jsonRpcSchema.safeParse(body).success) return res;
	const reported = serverErrorSchema.safeParse(body);
	if (reported.success) throw serverError(res.status, reported.data.error);

	const detail = foreignErrorSchema.safeParse(body).data?.message ?? res.statusText;
	throw authServerUnavailable(
		baseUrl,
		detail ? `HTTP ${res.status} "${detail}"` : `HTTP ${res.status}`
	);
}

interface ApiOptions {
	token?: string;
	timeoutMs?: number;
	baseUrl?: string;
}

async function request<T>(
	path: string,
	body: Record<string, unknown>,
	responseSchema: z.ZodType<T>,
	options: ApiOptions = {}
): Promise<T> {
	const baseUrl = options.baseUrl ?? authServerUrl();
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (options.token) headers.Authorization = `Bearer ${options.token}`;

	const res = await authServerFetch(baseUrl, `${baseUrl}${path}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		timeoutMs: options.timeoutMs,
	});

	const parsed = responseSchema.safeParse(await res.json().catch(() => undefined));
	if (!parsed.success) {
		throw authServerUnavailable(baseUrl, `unexpected response from ${path}`);
	}
	return parsed.data;
}

export async function apiLogin(email: string): Promise<void> {
	await request("/auth/login", { email }, z.object({ success: z.literal(true) }));
}

const verifyResponseSchema = z.object({
	userId: z.string(),
	walletId: z.string(),
	walletAddress: z.string(),
	walletPublicKey: z.string(),
	token: z.string(),
	isExisting: z.boolean(),
});

export type VerifyResponse = z.infer<typeof verifyResponseSchema>;

export async function apiVerify(email: string, code: string): Promise<VerifyResponse> {
	return request("/auth/verify", { email, code }, verifyResponseSchema);
}

/** Signs a Starknet hash with the session's Privy wallet through the auth server. */
export async function apiSignHash(
	session: { serverUrl: string; token: string },
	walletId: string,
	hash: string
): Promise<string> {
	const { signature } = await request(
		"/sign/hash",
		{ walletId, hash },
		z.object({ signature: z.string() }),
		{ baseUrl: sessionServerUrl(session), token: session.token, timeoutMs: SIGN_TIMEOUT_MS }
	);
	return signature;
}

/** Revokes every session of the token's user on the server that issued it. */
export async function apiLogout(session: { serverUrl: string; token: string }): Promise<void> {
	await request("/auth/logout", {}, z.object({ success: z.literal(true) }), {
		baseUrl: sessionServerUrl(session),
		token: session.token,
		timeoutMs: 10_000,
	});
}

export type AuthServerHealth = { ok: true } | { ok: false; message: string };

/** GET /health on the auth server; never throws. */
export async function checkAuthServerHealth(baseUrl: string): Promise<AuthServerHealth> {
	try {
		const res = await authServerFetch(baseUrl, `${baseUrl}/health`, {
			method: "GET",
			timeoutMs: 5_000,
		});
		const body: unknown = await res.json().catch(() => undefined);
		if (!z.object({ status: z.literal("ok") }).safeParse(body).success) {
			throw authServerUnavailable(baseUrl, "unexpected response from /health");
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}
