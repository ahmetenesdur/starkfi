import { setTimeout as sleep } from "node:timers/promises";
import { ErrorCode, StarkfiError } from "./errors.js";
import { plainText } from "./text.js";

/** HTTP helpers for protocol APIs (Vesu, Troves, Endur, AVNU, Fibrous). RPC calls use services/rpc. */

const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const BACKOFF_MS = 400;

/** GET/POST JSON with a timeout. Retries connection failures, 429 and 5xx; never a 4xx. */
export async function fetchJson(
	url: string,
	{
		service,
		timeoutMs = TIMEOUT_MS,
		...init
	}: RequestInit & { service: string; timeoutMs?: number }
): Promise<unknown> {
	let reason = "";
	for (let attempt = 0; attempt <= RETRIES; attempt++) {
		if (attempt > 0) await sleep(BACKOFF_MS * 2 ** (attempt - 1));
		let response: Response;
		try {
			response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
		} catch (error) {
			reason =
				error instanceof DOMException && error.name === "TimeoutError"
					? `no response within ${timeoutMs / 1000}s`
					: "connection failed";
			continue;
		}
		if (response.ok) {
			try {
				return await response.json();
			} catch {
				reason = "the response was not JSON";
				continue;
			}
		}
		reason = `HTTP ${response.status}`;
		if (response.status !== 429 && response.status < 500) {
			const body = await response.text().catch(() => "");
			// A web page explains nothing.
			const detail = /^\s*</.test(body) ? "" : plainText(body, 200);
			throw new StarkfiError(
				ErrorCode.PROVIDER_UNAVAILABLE,
				`${service} rejected the request (${reason})${detail ? `: ${detail}` : "."}`,
				{ service, status: response.status }
			);
		}
	}
	throw new StarkfiError(
		ErrorCode.PROVIDER_UNAVAILABLE,
		`${service} is unavailable (${reason}).`,
		{
			service,
		}
	);
}

/** Asks a protocol through its SDK, for the SDKs that would wait forever for an answer. */
export async function answerInTime<Answer>(
	service: string,
	ask: () => Promise<Answer>,
	timeoutMs = 10_000
): Promise<Answer> {
	const timer = new AbortController();
	try {
		return await Promise.race([
			ask(),
			sleep(timeoutMs, null, { signal: timer.signal }).then(() => {
				throw new StarkfiError(
					ErrorCode.PROVIDER_UNAVAILABLE,
					`${service} did not answer within ${timeoutMs / 1000}s.`,
					{ service }
				);
			}),
		]);
	} finally {
		timer.abort();
	}
}

/**
 * A fetch that answers repeated GETs from memory for `ttlMs` and shares requests
 * in flight. Starkzap's clients refetch the same document for every item they
 * look up (one Troves strategy list per vault, one Vesu market list per pool).
 */
export function cachedFetch(ttlMs: number, timeoutMs = 30_000): typeof fetch {
	const cache = new Map<
		string,
		{ at: number; reply: Promise<{ body: string; status: number }> }
	>();

	return async (input, init) => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (init?.method && init.method !== "GET") {
			return fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
		}

		let entry = cache.get(url);
		if (!entry || Date.now() - entry.at >= ttlMs) {
			// The caller's abort signal is not forwarded: the reply is shared with other callers.
			const reply = fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).then(
				async (response) => {
					if (!response.ok) cache.delete(url);
					return { body: await response.text(), status: response.status };
				}
			);
			reply.catch(() => cache.delete(url));
			entry = { at: Date.now(), reply };
			cache.set(url, entry);
		}
		const { body, status } = await entry.reply;
		return new Response(body, { status, headers: { "Content-Type": "application/json" } });
	};
}
