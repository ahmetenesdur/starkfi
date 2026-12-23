import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { InternalServerError, NotFoundError } from "@privy-io/node";
import type * as PrivyNode from "@privy-io/node";
import { authMiddleware, generateToken, JWT_AUDIENCE, JWT_ISSUER } from "./auth.js";
import { errorResponse } from "../lib/errors.js";
import { config } from "../lib/config.js";

const privyUsers = vi.hoisted(() => ({ _get: vi.fn() }));

vi.mock("@privy-io/node", async (importOriginal) => ({
	...(await importOriginal<typeof PrivyNode>()),
	PrivyClient: class {
		users = () => privyUsers;
	},
}));

// Each test gets its own user, because the server remembers session epochs between requests.
let users = 0;
let userId = "";

/** Sets the session epoch stored in the user's Privy metadata. */
function storedEpoch(epoch: number | undefined) {
	privyUsers._get.mockResolvedValue({
		id: userId,
		custom_metadata: epoch === undefined ? {} : { session_epoch: epoch },
	});
}

beforeEach(() => {
	userId = `did:privy:user-${++users}`;
	privyUsers._get.mockReset();
	storedEpoch(undefined);
});

afterEach(() => {
	vi.useRealTimers();
});

const app = new Hono();
app.use("/protected", authMiddleware);
app.get("/protected", (c) => c.json(c.get("jwtPayload")));
app.onError((err, c) => {
	const { status, body } = errorResponse(err);
	return c.json(body, status as ContentfulStatusCode);
});

const now = () => Math.floor(Date.now() / 1000);

const validClaims = () => ({
	userId,
	walletId: "wallet-1",
	walletAddress: "0x1",
	iss: JWT_ISSUER,
	aud: JWT_AUDIENCE,
	iat: now(),
	exp: now() + 3600,
});

function call(token: string) {
	return app.request("/protected", { headers: { Authorization: `Bearer ${token}` } });
}

describe("authMiddleware", () => {
	it("accepts tokens issued by generateToken", async () => {
		const token = await generateToken({
			userId,
			walletId: "wallet-1",
			walletAddress: "0x1",
			sessionEpoch: 0,
		});

		const res = await call(token);

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ iss: JWT_ISSUER, aud: JWT_AUDIENCE });
	});

	it("rejects a token issued before the user logged out", async () => {
		const token = await generateToken({ ...validClaims(), sessionEpoch: 2 });
		storedEpoch(3);

		const res = await call(token);

		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ error: { code: "SESSION_REVOKED" } });
	});

	it("treats a token from before revocation existed as issued before the first logout", async () => {
		const legacy = await sign(validClaims(), config.JWT_SECRET);
		expect((await call(legacy)).status).toBe(200);

		userId = `did:privy:user-${++users}`;
		storedEpoch(1);
		const legacyOfLoggedOutUser = await sign(validClaims(), config.JWT_SECRET);
		expect((await call(legacyOfLoggedOutUser)).status).toBe(401);
	});

	it("rejects a token whose user no longer exists", async () => {
		privyUsers._get.mockRejectedValue(
			new NotFoundError(404, undefined, "User not found", new Headers())
		);

		expect((await call(await sign(validClaims(), config.JWT_SECRET))).status).toBe(401);
	});

	it("fails closed when the session cannot be checked", async () => {
		privyUsers._get.mockRejectedValue(
			new InternalServerError(503, undefined, "unavailable", new Headers())
		);

		const res = await call(await sign(validClaims(), config.JWT_SECRET));

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code: "SESSION_CHECK_FAILED" } });
	});

	it.each([
		["a different issuer", { iss: "someone-else" }],
		["a different audience", { aud: "starkfi-web" }],
		["no issuer", { iss: undefined }],
		["no audience", { aud: undefined }],
		["no expiry", { exp: undefined }],
		["an expired exp", { exp: now() - 10 }],
	])("rejects a correctly signed token with %s", async (_label, override) => {
		const token = await sign({ ...validClaims(), ...override }, config.JWT_SECRET);

		const res = await call(token);

		expect(res.status).toBe(401);
	});

	it("rejects a token signed with another secret", async () => {
		const token = await sign(validClaims(), "another-secret-that-is-at-least-32-chars");

		expect((await call(token)).status).toBe(401);
	});

	it("rejects requests without a token", async () => {
		expect((await app.request("/protected")).status).toBe(401);
	});
});

describe("session epochs remembered between requests", () => {
	const tokenOfEpoch = (sessionEpoch: number) =>
		sign({ ...validClaims(), sessionEpoch }, config.JWT_SECRET);

	it("asks Privy once for a burst of requests, not once per request", async () => {
		const token = await tokenOfEpoch(0);

		for (let i = 0; i < 5; i++) expect((await call(token)).status).toBe(200);

		expect(privyUsers._get).toHaveBeenCalledOnce();
	});

	it("honours a logout on another instance within 15 seconds", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const token = await tokenOfEpoch(0);
		expect((await call(token)).status).toBe(200);

		storedEpoch(1);
		vi.setSystemTime(Date.now() + 15_000);

		const res = await call(token);
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ error: { code: "SESSION_REVOKED" } });
	});

	it("counts the 15 seconds from the start of a slow read", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const token = await tokenOfEpoch(0);
		privyUsers._get.mockImplementationOnce(async () => {
			vi.setSystemTime(Date.now() + 9_000);
			return { id: userId, custom_metadata: {} };
		});
		expect((await call(token)).status).toBe(200);

		storedEpoch(1);
		vi.setSystemTime(Date.now() + 6_000);

		expect((await call(token)).status).toBe(401);
	});

	it("accepts at once a token issued after a logout on another instance", async () => {
		expect((await call(await tokenOfEpoch(0))).status).toBe(200);

		storedEpoch(1);

		expect((await call(await tokenOfEpoch(1))).status).toBe(200);
		expect((await call(await tokenOfEpoch(0))).status).toBe(401);
	});
});
