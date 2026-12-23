import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { PUBLIC_RPC_URLS } from "./endpoints.js";
import type * as Fetch from "./fetch.js";

const [first, second] = PUBLIC_RPC_URLS.mainnet as readonly [string, string];

interface Call {
	id: number;
	method: string;
	params: unknown;
}

const network = vi.fn<typeof fetch>();
let rpcFetch: typeof Fetch.rpcFetch;

const sent = (index: number) => {
	const [url, init] = network.mock.calls[index]!;
	return { url: String(url), body: JSON.parse(String(init?.body)) as Call | Call[] };
};

/** Answers every call with its own method and parameters. */
const echo = (init?: RequestInit): Response => {
	const body = JSON.parse(String(init?.body)) as Call | Call[];
	const answer = ({ id, method, params }: Call) => ({
		jsonrpc: "2.0",
		id,
		result: [method, params],
	});
	// Nodes may answer a batch in any order.
	return Response.json(Array.isArray(body) ? body.map(answer).reverse() : answer(body));
};

const request = (url: string, method: string, params: unknown, id = 7) =>
	rpcFetch(url, {
		method: "POST",
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	}).then((response) => response.json() as Promise<{ id: number; result: unknown }>);

beforeEach(async () => {
	network.mockReset();
	vi.stubGlobal("fetch", network);
	// The module remembers which endpoint answered last; every test starts without that memory.
	vi.resetModules();
	({ rpcFetch } = await import("./fetch.js"));
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("rpcFetch", () => {
	it("sends reads of one turn as one batch and gives every caller its own answer", async () => {
		network.mockImplementation((_url, init) => Promise.resolve(echo(init)));

		const answers = await Promise.all([
			request(first, "starknet_call", ["a"], 1),
			// starknet.js clients number their requests independently, so ids repeat.
			request(first, "starknet_call", ["b"], 1),
			request(first, "starknet_getNonce", ["a"], 2),
		]);

		expect(network).toHaveBeenCalledOnce();
		expect(answers).toMatchObject([
			{ id: 1, result: ["starknet_call", ["a"]] },
			{ id: 1, result: ["starknet_call", ["b"]] },
			{ id: 2, result: ["starknet_getNonce", ["a"]] },
		]);
	});

	it("asks identical reads once", async () => {
		network.mockImplementation((_url, init) => Promise.resolve(echo(init)));
		const answers = await Promise.all(
			[1, 2, 3].map((id) => request(first, "starknet_call", ["a"], id))
		);
		expect(sent(0).body).toMatchObject({ method: "starknet_call" });
		expect(answers.map(({ id }) => id)).toEqual([1, 2, 3]);
	});

	it("splits large batches", async () => {
		network.mockImplementation((_url, init) => Promise.resolve(echo(init)));
		await Promise.all(
			Array.from({ length: 250 }, (_, i) => request(first, "starknet_call", [i]))
		);
		expect(network.mock.calls.map((_, i) => (sent(i).body as Call[]).length)).toEqual([
			100, 100, 50,
		]);
	});

	it.each([
		["is unreachable", () => Promise.reject(new TypeError("fetch failed"))],
		["is rate limited", () => Promise.resolve(new Response("slow down", { status: 429 }))],
		["is gone", () => Promise.resolve(new Response("fault filter abort", { status: 410 }))],
	])(
		"uses the next public endpoint when the first one %s, and stays there",
		async (_, failure) => {
			network.mockImplementation((url, init) =>
				String(url) === first ? failure() : Promise.resolve(echo(init))
			);

			await expect(request(first, "starknet_call", ["a"])).resolves.toMatchObject({
				result: ["starknet_call", ["a"]],
			});
			expect(sent(network.mock.calls.length - 1).url).toBe(second);

			network.mockClear();
			await request(first, "starknet_call", ["b"]);
			expect(network).toHaveBeenCalledOnce();
			expect(sent(0).url).toBe(second);
		}
	);

	it("never sends the traffic of a custom endpoint anywhere else", async () => {
		network.mockRejectedValue(new TypeError("fetch failed"));
		await expect(
			request("https://mine.example.com/key", "starknet_call", [])
		).rejects.toMatchObject({
			code: ErrorCode.NETWORK_ERROR,
		});
		expect(new Set(network.mock.calls.map(([url]) => String(url)))).toEqual(
			new Set(["https://mine.example.com/key"])
		);
	});

	it("submits a transaction once, and says so when it may have arrived", async () => {
		network.mockRejectedValue(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }));
		await expect(request(first, "starknet_addInvokeTransaction", [{}])).rejects.toMatchObject({
			code: ErrorCode.TX_PENDING,
		});
		expect(network).toHaveBeenCalledOnce();
	});

	it("reports a submission that got nowhere as a failure that can be repeated", async () => {
		const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
		const limited = { jsonrpc: "2.0", id: null, error: { code: -32005, message: "" } };
		for (const [answer, reason] of [
			[() => Promise.reject(new TypeError("", { cause: refused })), "connection failed"],
			[() => Promise.resolve(new Response("slow down", { status: 429 })), "HTTP 429"],
			[() => Promise.resolve(Response.json(limited, { status: 429 })), "HTTP 429"],
		] as const) {
			network.mockImplementation(answer);
			await expect(
				request(first, "starknet_addInvokeTransaction", [{}])
			).rejects.toMatchObject({
				code: ErrorCode.NETWORK_ERROR,
				message: expect.stringContaining(reason) as string,
			});
		}
	});

	it("falls back to single requests on a node without batch support", async () => {
		network.mockImplementation((_url, init) => {
			const body: unknown = JSON.parse(String(init?.body));
			return Promise.resolve(
				Array.isArray(body)
					? Response.json({
							jsonrpc: "2.0",
							id: null,
							error: { code: -32600, message: "Invalid Request" },
						})
					: echo(init)
			);
		});
		const url = "https://no-batch.example.com";
		await expect(
			Promise.all([
				request(url, "starknet_call", ["a"]),
				request(url, "starknet_call", ["b"]),
			])
		).resolves.toMatchObject([
			{ result: ["starknet_call", ["a"]] },
			{ result: ["starknet_call", ["b"]] },
		]);
	});

	it("passes JSON-RPC errors through to the caller", async () => {
		network.mockImplementation(() =>
			Promise.resolve(
				Response.json({
					jsonrpc: "2.0",
					id: 0,
					error: { code: 20, message: "Contract not found" },
				})
			)
		);
		await expect(request(first, "starknet_call", [])).resolves.toMatchObject({
			id: 7,
			error: { code: 20 },
		});
	});
});
