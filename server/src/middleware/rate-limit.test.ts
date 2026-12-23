import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createRateLimiter, getClientKey, rateLimit } from "./rate-limit.js";
import { trustProxySchema, type TrustProxy } from "../lib/config.js";
import { errorResponse } from "../lib/errors.js";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Bindings @hono/node-server provides; getConnInfo reads the socket peer from them. */
function socketFrom(remoteAddress: string) {
	return { incoming: { socket: { remoteAddress, remotePort: 51234, remoteFamily: "IPv4" } } };
}

function ipApp(trustProxy: TrustProxy) {
	const app = new Hono();
	app.get("/ip", (c) => c.text(getClientKey(c, 64, trustProxy)));
	return app;
}

async function ipFor(
	trustProxy: TrustProxy,
	headers: Record<string, string>,
	peer = "10.0.0.7"
): Promise<string> {
	const res = await ipApp(trustProxy).request("/ip", { headers }, socketFrom(peer));
	return res.text();
}

const spoofHeaders = {
	"CF-Connecting-IP": "1.1.1.1",
	"X-Forwarded-For": "2.2.2.2",
	"X-Real-IP": "3.3.3.3",
};

describe("getClientKey without a trusted proxy (default)", () => {
	it("uses the socket peer and ignores every client-supplied proxy header", async () => {
		expect(await ipFor({ mode: "none" }, spoofHeaders, "198.51.100.4")).toBe("198.51.100.4");
	});
});

describe("getClientKey behind trusted proxies", () => {
	it("with one hop, takes the address the proxy appended, not a spoofed left entry", async () => {
		// Client sent "X-Forwarded-For: 2.2.2.2"; the proxy appended the real peer.
		const ip = await ipFor(
			{ mode: "hops", hops: 1 },
			{ "X-Forwarded-For": "2.2.2.2, 203.0.113.9" }
		);
		expect(ip).toBe("203.0.113.9");
	});

	it("with two hops, skips the inner proxy's own entry", async () => {
		const ip = await ipFor(
			{ mode: "hops", hops: 2 },
			{ "X-Forwarded-For": "2.2.2.2, 203.0.113.9, 10.1.1.1" }
		);
		expect(ip).toBe("203.0.113.9");
	});

	it.each([
		["an IPv4 address with a port", "203.0.113.9:51234", "203.0.113.9"],
		["an IPv6 address with a port", "[2001:db8:1:2::9]:51234", "2001:db8:1:2::/64"],
		["an IPv6 address in brackets", "[2001:db8:1:2::9]", "2001:db8:1:2::/64"],
		["an IPv6 address that ends like a port", "2001:db8:1:2:3:4:5:443", "2001:db8:1:2::/64"],
	])("reads %s", async (_label, entry, client) => {
		const headers = { "X-Forwarded-For": `2.2.2.2, ${entry}` };
		expect(await ipFor({ mode: "hops", hops: 1 }, headers)).toBe(client);
	});

	it("falls back to the socket peer when no X-Forwarded-For is present", async () => {
		expect(await ipFor({ mode: "hops", hops: 1 }, {}, "10.0.0.8")).toBe("10.0.0.8");
	});

	it("in cloudflare mode, trusts CF-Connecting-IP only", async () => {
		expect(await ipFor({ mode: "cloudflare" }, spoofHeaders)).toBe("1.1.1.1");
		expect(await ipFor({ mode: "cloudflare" }, { "X-Forwarded-For": "2.2.2.2" })).toBe(
			"10.0.0.7"
		);
	});
});

describe("a limiter with more keys than it can store", () => {
	const SIZE = 100;
	const LIMIT = 5;

	/** A limiter whose store is full of keys with `count` requests each. */
	function fullLimiter(count: number) {
		const limiter = createRateLimiter({
			maxRequests: LIMIT,
			windowMs: 60_000,
			maxStoreSize: SIZE,
		});
		for (let i = 0; i < SIZE * count; i++) limiter.hit(`first-${i % SIZE}`);
		return limiter;
	}

	it("does not give a key new requests because of requests for others", () => {
		const limiter = fullLimiter(0);
		for (let i = 0; i < LIMIT; i++) limiter.hit("attacked");
		for (let i = 0; i <= SIZE; i++) limiter.hit(`other-${i}`);

		expect(limiter.hit("attacked").limited).toBe(true);
	});

	it("limits a new key as well, although all others have more requests", () => {
		const limiter = fullLimiter(2);
		let allowed = 0;
		for (let i = 0; i < 2 * SIZE; i++) {
			if (!limiter.hit("attacked").limited) allowed++;
			limiter.hit(`other-${i}`);
		}

		expect(allowed).toBeLessThanOrEqual(LIMIT);
	});

	it("lets a new key send one request, even if all others are at the limit", () => {
		const limiter = fullLimiter(LIMIT);

		expect(limiter.hit("new").limited).toBe(false);
		expect(limiter.hit("new").limited).toBe(true);
	});
});

describe("TRUST_PROXY parsing", () => {
	it.each([
		[undefined, { mode: "none" }],
		["false", { mode: "none" }],
		["Cloudflare", { mode: "cloudflare" }],
		["2", { mode: "hops", hops: 2 }],
	])("%s", (input, expected) => {
		expect(trustProxySchema.parse(input)).toEqual(expected);
	});

	it.each(["true", "0", "-1", "yes"])("rejects %s", (input) => {
		expect(trustProxySchema.safeParse(input).success).toBe(false);
	});
});

describe("rateLimit keyed by client IP", () => {
	function limitedApp() {
		const app = new Hono();
		app.use("*", rateLimit({ maxRequests: 2, windowMs: 60_000 }));
		app.post("/login", (c) => c.text("ok"));
		app.onError((err, c) => {
			const { status, body } = errorResponse(err);
			return c.json(body, status as ContentfulStatusCode);
		});
		return app;
	}

	/** Uses up the limit from one address and returns what a request from another one gets. */
	async function statusAfterTwoRequestsFrom(first: string, second: string): Promise<number> {
		const app = limitedApp();
		for (let i = 0; i < 2; i++) {
			await app.request("/login", { method: "POST" }, socketFrom(first));
		}
		return (await app.request("/login", { method: "POST" }, socketFrom(second))).status;
	}

	it("cannot be bypassed by rotating spoofed proxy headers", async () => {
		const app = limitedApp();
		const statuses: number[] = [];
		for (let i = 0; i < 4; i++) {
			const res = await app.request(
				"/login",
				{
					method: "POST",
					headers: {
						"X-Forwarded-For": `192.0.2.${i}`,
						"CF-Connecting-IP": `192.0.2.${i}`,
					},
				},
				socketFrom("198.51.100.4")
			);
			statuses.push(res.status);
		}
		expect(statuses).toEqual([200, 200, 429, 429]);
	});

	it.each([
		["addresses of one IPv6 /64", "2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff"],
		["spellings of one IPv6 network", "2001:db8:1:2::1", "2001:0DB8:0001:0002:0:0:0:9"],
		["link-local addresses with a zone", "fe80::1%en0", "fe80::2%en0"],
		["an IPv4 address and its IPv6 form", "198.51.100.7", "::ffff:198.51.100.7"],
		["both IPv6 forms of an IPv4 address", "::ffff:198.51.100.7", "::ffff:c633:6407"],
	])("counts %s as one client", async (_label, first, second) => {
		expect(await statusAfterTwoRequestsFrom(first, second)).toBe(429);
	});

	it.each([
		["neighbouring IPv6 networks", "2001:db8:1:2::1", "2001:db8:1:3::1"],
		["IPv4 addresses in IPv6 form", "::ffff:198.51.100.7", "::ffff:198.51.100.8"],
	])("counts %s as two clients", async (_label, first, second) => {
		expect(await statusAfterTwoRequestsFrom(first, second)).toBe(200);
	});

	it("still separates distinct clients", async () => {
		const app = limitedApp();
		for (const peer of ["198.51.100.4", "198.51.100.4", "198.51.100.4"]) {
			await app.request("/login", { method: "POST" }, socketFrom(peer));
		}
		const other = await app.request("/login", { method: "POST" }, socketFrom("198.51.100.5"));
		expect(other.status).toBe(200);
	});
});
