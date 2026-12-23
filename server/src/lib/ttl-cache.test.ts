import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTtlCache } from "./ttl-cache.js";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("createTtlCache", () => {
	it("forgets a value when its time is up, counted from when it was read", () => {
		const cache = createTtlCache<number>({ ttlMs: 1_000, maxEntries: 10 });
		cache.set("now", 1);
		cache.set("read earlier", 2, Date.now() - 600);

		vi.setSystemTime(Date.now() + 500);
		expect(cache.get("now")).toBe(1);
		expect(cache.get("read earlier")).toBeUndefined();

		vi.setSystemTime(Date.now() + 500);
		expect(cache.get("now")).toBeUndefined();
	});

	it("drops the entry that was set longest ago when it is full", () => {
		const cache = createTtlCache<number>({ ttlMs: 1_000, maxEntries: 2 });
		cache.set("a", 1);
		cache.set("b", 2);
		cache.set("a", 3);

		cache.set("c", 4);

		expect(cache.get("a")).toBe(3);
		expect(cache.get("b")).toBeUndefined();
		expect(cache.get("c")).toBe(4);
	});
});
