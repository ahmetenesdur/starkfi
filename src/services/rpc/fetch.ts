import { setTimeout as sleep } from "node:timers/promises";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { rpcCandidates } from "./endpoints.js";
import { isSubmission, submitOnce } from "./submission.js";

/**
 * The fetch behind every Starknet RPC call.
 *
 * Reads that start in the same event-loop turn travel as one JSON-RPC batch, and
 * identical reads are sent once: a balance check is 1 request instead of 73, a
 * staking scan about 30 instead of 700. When a public endpoint fails, the next one
 * for the same network answers.
 */

const MAX_BATCH = 100;
const TIMEOUT_MS = 20_000;
const ROUNDS = 2;
const BACKOFF_MS = 400;
/** Parallel requests when an endpoint does not accept batches. */
const SINGLE_CONCURRENCY = 8;

interface RpcRequest {
	id: string | number;
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

interface RpcReply {
	id: string | number | null;
	jsonrpc: "2.0";
	result?: unknown;
	error?: unknown;
}

interface Waiter {
	id: RpcRequest["id"];
	resolve: (response: Response) => void;
	reject: (error: unknown) => void;
}

interface Pending {
	request: RpcRequest;
	waiters: Waiter[];
}

/** Reads waiting for the end of the current event-loop turn, keyed by endpoint, then by call. */
const queues = new Map<string, Map<string, Pending>>();
/** Endpoints that answered last, so one outage does not cost a failed attempt on every call. */
const preferred = new Map<string, string>();
const batchUnsupported = new Set<string>();

function isRpcRequest(value: unknown): value is RpcRequest {
	return (
		typeof value === "object" &&
		value !== null &&
		"method" in value &&
		typeof value.method === "string" &&
		"id" in value
	);
}

export const rpcFetch: typeof fetch = (input, init) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const body = typeof init?.body === "string" ? init.body : "";
	const request: unknown = body === "" ? undefined : JSON.parse(body);

	if (!isRpcRequest(request)) return post(preferred.get(url) ?? url, body);
	// Submissions go out alone and once: a repeated one could be a second transaction.
	if (isSubmission(request.method)) {
		return submit(url, body);
	}

	let queue = queues.get(url);
	if (!queue) {
		queue = new Map();
		queues.set(url, queue);
		setImmediate(() => void flush(url));
	}

	const { promise, resolve, reject } = Promise.withResolvers<Response>();
	const waiter = { id: request.id, resolve, reject };
	const key = `${request.method}:${JSON.stringify(request.params ?? null)}`;
	const pending = queue.get(key);
	if (pending) pending.waiters.push(waiter);
	else queue.set(key, { request, waiters: [waiter] });
	return promise;
};

async function submit(url: string, body: string): Promise<Response> {
	const endpoint = preferred.get(url) ?? url;
	try {
		const response = await submitOnce(() => post(endpoint, body), "at any time");
		const answer: unknown = await response
			.clone()
			.json()
			.catch(() => undefined);
		if (!isReply(answer) || response.status === 429) {
			throw new Error(`HTTP ${response.status}`);
		}
		return response;
	} catch (error) {
		if (error instanceof StarkfiError) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		throw unavailable(url, [`${new URL(endpoint).host}: ${reason}`]);
	}
}

async function flush(url: string): Promise<void> {
	const pending = [...(queues.get(url)?.values() ?? [])];
	queues.delete(url);

	const batches: Pending[][] = [];
	for (let i = 0; i < pending.length; i += MAX_BATCH)
		batches.push(pending.slice(i, i + MAX_BATCH));

	await Promise.all(
		batches.map(async (batch) => {
			try {
				const replies = await send(
					url,
					// Ids are renumbered: callers number their own requests, so ids repeat in a batch.
					batch.map(({ request }, index) => ({ ...request, id: index }))
				);
				for (const [index, { waiters }] of batch.entries()) {
					const reply = replies[index];
					for (const { id, resolve, reject } of waiters) {
						if (reply) resolve(Response.json({ ...reply, id }));
						else reject(unavailable(url, ["the endpoint left a call unanswered"]));
					}
				}
			} catch (error) {
				for (const { waiters } of batch) for (const { reject } of waiters) reject(error);
			}
		})
	);
}

/** Sends the requests to the first endpoint that answers; replies are in request order. */
async function send(url: string, requests: RpcRequest[]): Promise<(RpcReply | undefined)[]> {
	const candidates = rpcCandidates(url);
	const failures: string[] = [];

	for (let round = 0; round < ROUNDS; round++) {
		if (round > 0) await sleep(BACKOFF_MS);

		const first = preferred.get(url);
		const ordered = first ? [first, ...candidates.filter((c) => c !== first)] : candidates;
		for (const endpoint of ordered) {
			try {
				const replies = await ask(endpoint, requests);
				preferred.set(url, endpoint);
				return replies;
			} catch (error) {
				failures.push(
					`${new URL(endpoint).host}: ${error instanceof Error ? error.message : String(error)}`
				);
			}
		}
	}

	throw unavailable(url, failures);
}

async function ask(endpoint: string, requests: RpcRequest[]): Promise<(RpcReply | undefined)[]> {
	const replies: (RpcReply | undefined)[] = new Array(requests.length);

	if (requests.length > 1 && !batchUnsupported.has(endpoint)) {
		const response = await post(endpoint, JSON.stringify(requests));
		const body: unknown = await response.json().catch(() => undefined);
		if (response.ok && Array.isArray(body)) {
			for (const reply of body as RpcReply[]) {
				if (typeof reply.id === "number") replies[reply.id] = reply;
			}
			return replies;
		}
		if (response.status === 429 || response.status >= 500)
			throw new Error(`HTTP ${response.status}`);
		// A node without batch support answers with one error object or a 4xx. It
		// counts as such only once it has answered a single request.
		replies[0] = await askOne(endpoint, requests[0]!);
		batchUnsupported.add(endpoint);
	}

	const missing = requests.keys().filter((index) => replies[index] === undefined);
	await Promise.all(
		Array.from({ length: Math.min(SINGLE_CONCURRENCY, requests.length) }, async () => {
			// The workers share one iterator, so each index is taken once.
			for (const index of missing) replies[index] = await askOne(endpoint, requests[index]!);
		})
	);
	return replies;
}

async function askOne(endpoint: string, request: RpcRequest): Promise<RpcReply> {
	const response = await post(endpoint, JSON.stringify(request));
	const body: unknown = await response.json().catch(() => undefined);
	// Some nodes send JSON-RPC errors with a 4xx status; those are answers. 429 never is.
	if (!isReply(body) || response.status === 429 || response.status >= 500) {
		throw new Error(`HTTP ${response.status}`);
	}
	return body;
}

function isReply(body: unknown): body is RpcReply {
	return typeof body === "object" && body !== null && ("result" in body || "error" in body);
}

async function post(endpoint: string, body: string): Promise<Response> {
	try {
		return await fetch(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch (error) {
		throw new Error(
			error instanceof DOMException && error.name === "TimeoutError"
				? `no response within ${TIMEOUT_MS / 1000}s`
				: "connection failed",
			{ cause: error }
		);
	}
}

function unavailable(url: string, failures: string[]): StarkfiError {
	const reasons = [...new Set(failures)];
	const advice =
		rpcCandidates(url).length === 1
			? "Check the URL, or run 'starkfi config set-rpc default' to use the public endpoints."
			: "The public endpoints may be rate limited: try again shortly, or set your own with 'starkfi config set-rpc <url>'.";
	return new StarkfiError(
		ErrorCode.NETWORK_ERROR,
		`Starknet RPC unavailable (${reasons.join("; ")}). ${advice}`,
		{ failures: reasons }
	);
}
