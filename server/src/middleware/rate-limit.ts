import { isIP, isIPv6 } from "node:net";
import type { Context, Next } from "hono";
import { createMiddleware } from "hono/factory";
import { getConnInfo } from "@hono/node-server/conninfo";
import { ApiError } from "../lib/errors.js";
import { config, type TrustProxy } from "../lib/config.js";

interface RateLimitEntry {
	count: number;
	resetAt: number;
}

interface RateLimiterOptions {
	maxRequests: number;
	windowMs: number;
	cleanupIntervalMs?: number; // default: 60_000
	maxStoreSize?: number; // default: 10_000
}

interface RateLimitOptions extends RateLimiterOptions {
	keyFn?: (c: Context) => string;
}

export interface RateLimiter {
	readonly maxRequests: number;
	/** Counts one request for `key` and reports whether it is over the limit. */
	hit(key: string): { limited: boolean; remaining: number; resetAt: number };
	/** Whether the next request for `key` would be over the limit. */
	isExhausted(key: string): boolean;
	/** Forgets the requests counted for `key`. */
	reset(key: string): void;
}

// In-memory, per-instance fixed-window rate limiter.
//
// The Map's insertion order is kept chronologically sorted by resetAt:
//   1. New entries are always appended (Map spec guarantees insertion order)
//   2. Renewed entries (expired → re-created) are delete-d before set so they move to the end
//   3. Active entries (count++) stay in place because their resetAt doesn't change
//
// This lets the cleanup loop break at the first non-expired entry,
// turning an O(n) full scan into O(k) where k = expired entries.
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
	const { maxRequests, windowMs, cleanupIntervalMs = 60_000, maxStoreSize = 10_000 } = options;

	const store = new Map<string, RateLimitEntry>();
	let lastCleanup = Date.now();

	// Sweep expired entries from the head of the ordered Map.
	// Deleting keys during for…of iteration is safe per ECMAScript spec
	// (ECMA-262 §24.1.5.1).
	function cleanup(now: number) {
		if (store.size === 0) return;
		if (now - lastCleanup < cleanupIntervalMs) return;
		lastCleanup = now;

		for (const [key, entry] of store) {
			if (now > entry.resetAt) {
				store.delete(key);
			} else {
				// Ordered by resetAt — first non-expired means all remaining are valid
				break;
			}
		}
	}

	// Makes room for a new key and returns the count that it starts with.
	//
	// In a full store that is not 0: the key with the lowest count goes, and the new one takes its
	// count over. If counts could get lost here, requests for made-up keys would remove the count of
	// any other key and give it new requests. This way they only leave fewer requests for new keys,
	// but always one, so that a flood locks nobody out.
	function makeRoom(now: number): number {
		if (store.size < maxStoreSize) return 0;

		// Force an out-of-schedule cleanup first
		lastCleanup = 0;
		cleanup(now);
		if (store.size < maxStoreSize) return 0;

		let lowestKey = "";
		let lowestCount = Infinity;
		for (const [key, { count }] of store) {
			if (count < lowestCount) [lowestKey, lowestCount] = [key, count];
		}
		store.delete(lowestKey);
		return Math.min(lowestCount, maxRequests - 1);
	}

	return {
		maxRequests,
		hit(key) {
			const now = Date.now();
			cleanup(now);

			const entry = store.get(key);

			if (!entry || now > entry.resetAt) {
				// Delete expired entry first to maintain chronological insertion order
				if (entry) store.delete(key);

				const count = makeRoom(now) + 1;
				const resetAt = now + windowMs;
				store.set(key, { count, resetAt });

				return { limited: false, remaining: maxRequests - count, resetAt };
			}

			// Increment in-place — position stays the same since resetAt hasn't changed
			entry.count++;

			return {
				limited: entry.count > maxRequests,
				remaining: Math.max(maxRequests - entry.count, 0),
				resetAt: entry.resetAt,
			};
		},
		isExhausted(key) {
			const entry = store.get(key);
			return entry !== undefined && Date.now() <= entry.resetAt && entry.count >= maxRequests;
		},
		reset(key) {
			store.delete(key);
		},
	};
}

/** Counts a request against `limiter`, sets X-RateLimit-* headers, and throws 429 when over. */
export function enforceRateLimit(c: Context, limiter: RateLimiter, key: string): void {
	const { limited, remaining, resetAt } = limiter.hit(key);

	c.header("X-RateLimit-Limit", String(limiter.maxRequests));
	c.header("X-RateLimit-Remaining", String(remaining));
	c.header("X-RateLimit-Reset", String(Math.ceil(resetAt / 1000)));

	if (limited) {
		c.header("Retry-After", String(Math.ceil((resetAt - Date.now()) / 1000)));
		throw new ApiError(429, "Too many requests. Please try again later.", "RATE_LIMITED");
	}
}

export function rateLimit(options: RateLimitOptions) {
	const limiter = createRateLimiter(options);
	const keyFn = options.keyFn ?? ((c: Context) => getClientKey(c));

	return createMiddleware(async (c: Context, next: Next) => {
		enforceRateLimit(c, limiter, keyFn(c));
		await next();
	});
}

function remoteAddress(c: Context): string {
	try {
		return getConnInfo(c).remote.address ?? "unknown";
	} catch {
		// Not running under @hono/node-server (no socket bindings).
		return "unknown";
	}
}

/**
 * What the limits count as one client: an IPv4 address, or the network of an IPv6 address. That
 * is the /64 by default, because a single device can take a new address in it for every request.
 */
export function getClientKey(
	c: Context,
	ipv6Prefix: 48 | 64 = 64,
	trustProxy?: TrustProxy
): string {
	const ip = getClientIp(c, trustProxy);
	if (!isIPv6(ip)) return ip;

	// The URL parser writes every spelling of an address in the same way. It knows no zones (%eth0).
	const { hostname } = new URL(`http://[${ip.replace(/%.*/, "")}]`);
	const [head = [], tail = []] = hostname
		.slice(1, -1)
		.split("::")
		.map((part) => part.split(":").filter(Boolean));
	const zeros = Array<string>(8 - head.length - tail.length).fill("0");
	const groups = [...head, ...zeros, ...tail];

	// ::ffff:0:0/96 are IPv4 addresses, as a server that listens on "::" sees them.
	if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
		return groups
			.slice(6)
			.map((group) => parseInt(group, 16))
			.flatMap((value) => [value >> 8, value & 255])
			.join(".");
	}
	return `${groups.slice(0, ipv6Prefix / 16).join(":")}::/${ipv6Prefix}`;
}

/** "203.0.113.9:51234" and "[2001:db8::1]:51234" without the port, which differs per connection. */
function withoutPort(address: string): string {
	// The last group of a bare IPv6 address can look like a port.
	if (isIP(address)) return address;
	return address.replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
}

/**
 * The client's IP address.
 *
 * Proxy headers are client-controlled unless a proxy we trust overwrites them,
 * so they are only read when TRUST_PROXY says such a proxy is in front of us:
 *   - "false" (default): the TCP peer address; all headers are ignored.
 *   - "cloudflare": CF-Connecting-IP. Only safe when the origin is reachable
 *     exclusively through Cloudflare.
 *   - N (number of trusted proxy hops): each proxy appends the address it received
 *     the request from to X-Forwarded-For, so the client is the Nth entry from the
 *     right. Anything further left was supplied by the client and is ignored.
 *     Azure Application Gateway writes the port as well, and AWS can do so.
 */
function getClientIp(c: Context, trustProxy: TrustProxy = config.TRUST_PROXY): string {
	switch (trustProxy.mode) {
		case "cloudflare":
			return c.req.header("CF-Connecting-IP")?.trim() || remoteAddress(c);
		case "hops": {
			const chain = (c.req.header("X-Forwarded-For") ?? "")
				.split(",")
				.map((entry) => withoutPort(entry.trim()))
				.filter(Boolean);
			return chain.at(-trustProxy.hops) ?? chain[0] ?? remoteAddress(c);
		}
		case "none":
			return remoteAddress(c);
	}
}
