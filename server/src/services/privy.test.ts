import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../index.js";
import { generateToken } from "../middleware/auth.js";
import { silentUpstream, stalledUpstream } from "../testing/upstreams.js";

// These tests run the real Privy SDK. Only the network behind fetch is fake.
const privyServer = vi.fn<typeof fetch>();

beforeEach(() => {
	privyServer.mockReset();
	vi.stubGlobal("fetch", (async (url, init) => {
		// fetch sends nothing when its signal is already aborted.
		init?.signal?.throwIfAborted();
		return privyServer(url, init);
	}) satisfies typeof fetch);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});

let users = 0;

/** Sends a request of a user and an IP that no other test has used. */
async function post(path: string, body: object) {
	users++;
	const token = await generateToken({
		userId: `did:privy:user-${users}`,
		walletId: "wallet-1",
		walletAddress: "0x1",
		sessionEpoch: 0,
	});
	return app.request(
		path,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify({ email: `user-${users}@example.com`, ...body }),
		},
		{ incoming: { socket: { remoteAddress: `203.0.113.${users}` } } }
	);
}

const login = () => post("/auth/login", {});
const verify = () => post("/auth/verify", { code: "123456" });
const sign = () => post("/sign/hash", { walletId: "wallet-1", hash: "0xabc" });

describe("a Privy request that gets no answer", () => {
	it.each([
		["sending the OTP", login, []],
		["checking the OTP", verify, []],
		["looking up the user", verify, [{ user: { id: "did:privy:x" } }]],
		["checking the session", sign, []],
		["signing", sign, [{ id: "did:privy:x" }]],
	])("%s ends in a 504 after 10 seconds", async (_step, send, answers) => {
		privyServer.mockImplementation(silentUpstream);
		for (const answer of answers) privyServer.mockResolvedValueOnce(json(answer));
		const requests = answers.length + 1;
		const onReply = vi.fn((res: Response) => res);
		const reply = send().then(onReply);
		await vi.waitFor(() => expect(privyServer).toHaveBeenCalledTimes(requests), {
			interval: 1,
		});

		await vi.advanceTimersByTimeAsync(9_000);
		expect(onReply).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);

		const res = await reply;
		expect(res.status).toBe(504);
		expect(await res.json()).toMatchObject({
			error: { message: expect.stringContaining("Privy did not respond within 10 seconds") },
		});

		// The SDK retries failed requests, but not once the client has its answer.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(privyServer).toHaveBeenCalledTimes(requests);
	});

	it.each([
		["the OTP API", login],
		["the SDK", sign],
	])("ends in a 504 too when a response from %s never completes", async (_label, send) => {
		privyServer.mockImplementation(stalledUpstream);
		const reply = send();
		await vi.waitFor(() => expect(privyServer).toHaveBeenCalledOnce(), { interval: 1 });

		await vi.advanceTimersByTimeAsync(10_000);

		expect((await reply).status).toBe(504);
	});
});

describe("a Privy request that fails once", () => {
	it("is retried within the time limit", async () => {
		privyServer
			.mockResolvedValueOnce(json({ error: "overloaded" }, 503))
			.mockResolvedValueOnce(json({ id: "did:privy:x" }))
			.mockResolvedValueOnce(json({ data: { signature: "0xsig", encoding: "hex" } }));

		const reply = sign();
		await vi.waitFor(() => expect(privyServer).toHaveBeenCalledTimes(3));

		const res = await reply;
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ signature: "0xsig" });
	});
});
