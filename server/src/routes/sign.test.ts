import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InternalServerError } from "@privy-io/node";
import type * as PrivyNode from "@privy-io/node";
import app from "../index.js";
import { generateToken } from "../middleware/auth.js";

const rawSign = vi.hoisted(() => vi.fn());

vi.mock("@privy-io/node", async (importOriginal) => ({
	...(await importOriginal<typeof PrivyNode>()),
	PrivyClient: class {
		users = () => ({ _get: async (id: string) => ({ id, custom_metadata: {} }) });
		wallets = () => ({ rawSign });
	},
}));

// Each test gets its own user and each request its own IP, so that only the tests about limits
// run into them.
let users = 0;
let peer = 0;

async function newUser() {
	users++;
	const walletId = `wallet-${users}`;
	const token = await generateToken({
		userId: `did:privy:signer-${users}`,
		walletId,
		walletAddress: "0x1",
		sessionEpoch: 0,
	});
	const sign = (body: unknown = { walletId, hash: "0xabc" }, ip = `203.0.113.${++peer}`) =>
		app.request(
			"/sign/hash",
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
			},
			{ incoming: { socket: { remoteAddress: ip } } }
		);
	return { walletId, sign };
}

beforeEach(() => {
	rawSign.mockReset();
	rawSign.mockResolvedValue({ signature: "0xsig" });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("POST /sign/hash", () => {
	it("signs a hash with the user's own wallet", async () => {
		const { walletId, sign } = await newUser();

		const res = await sign();

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ signature: "0xsig" });
		expect(rawSign).toHaveBeenCalledWith(walletId, { params: { hash: "0xabc" } });
	});

	it("refuses to sign with another user's wallet", async () => {
		const { sign } = await newUser();

		const res = await sign({ walletId: "wallet-of-somebody-else", hash: "0xabc" });

		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: { code: "WALLET_MISMATCH" } });
		expect(rawSign).not.toHaveBeenCalled();
	});

	it.each([
		[{ hash: "0x1" }, "walletId is required."],
		[{ walletId: "", hash: "0x1" }, "walletId is required."],
		[{ walletId: "w" }, "hash is required."],
		[{ walletId: "w", hash: "xyz" }, "hash must be 0x followed by 1 to 64 hexadecimal digits."],
		[
			{ walletId: "w", hash: `0x${"a".repeat(65)}` },
			"hash must be 0x followed by 1 to 64 hexadecimal digits.",
		],
	])("refuses %j with a sentence that names the problem", async (body, message) => {
		const { sign } = await newUser();

		const res = await sign(body);

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: { code: "VALIDATION_ERROR", message } });
		expect(rawSign).not.toHaveBeenCalled();
	});

	it("keeps Privy's error out of the response and logs it under the request id", async () => {
		const { sign } = await newUser();
		rawSign.mockRejectedValue(
			new InternalServerError(
				500,
				{ error: "quorum kq-42 is down" },
				undefined,
				new Headers()
			)
		);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});

		const res = await sign();

		expect(res.status).toBe(502);
		const body = await res.text();
		expect(JSON.parse(body)).toMatchObject({ error: { code: "SIGN_HASH_FAILED" } });
		expect(body).not.toContain("kq-42");
		const [line] = errors.mock.calls.map((args) => args.join(" "));
		expect(line).toContain("kq-42");
		expect(line).toContain(res.headers.get("X-Request-Id"));
	});

	it("limits a user to 30 signatures per minute, whichever IPs they use", async () => {
		const { sign } = await newUser();
		const statuses: number[] = [];
		for (let i = 0; i < 31; i++) statuses.push((await sign()).status);

		expect(statuses).toEqual([...Array<number>(30).fill(200), 429]);
		expect(rawSign).toHaveBeenCalledTimes(30);
		expect((await (await newUser()).sign()).status).toBe(200);
	});

	it("limits an IP to 30 requests per minute, whichever users they are for", async () => {
		const ip = "198.51.100.77";
		const statuses: number[] = [];
		for (let i = 0; i < 31; i++) {
			const { sign } = await newUser();
			statuses.push((await sign(undefined, ip)).status);
		}

		expect(statuses).toEqual([...Array<number>(30).fill(200), 429]);
	});
});
