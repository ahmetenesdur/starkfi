import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./logger.js";

const written = vi.spyOn(console, "error");

beforeEach(() => {
	written.mockReset();
	written.mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
});

/** The line that log.error() writes for `fields`. */
function lineFor(fields: Record<string, unknown>): string {
	log.error("SOMETHING_FAILED", fields);
	expect(written).toHaveBeenCalledOnce();
	return written.mock.calls.flat().join(" ");
}

describe("log format", () => {
	it("is one JSON object per line in production", () => {
		vi.stubEnv("NODE_ENV", "production");

		const line = lineFor({
			status: 503,
			response: "first line\nsecond line",
			missing: undefined,
		});

		expect(line).not.toContain("\n");
		expect(JSON.parse(line)).toEqual({
			time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
			level: "error",
			message: "SOMETHING_FAILED",
			status: 503,
			response: "first line\nsecond line",
		});
	});

	it("is readable text in development", () => {
		vi.stubEnv("NODE_ENV", "development");

		const line = lineFor({ status: 503, response: "try again", stack: "Error: x\n    at f" });

		expect(line).toMatch(
			/^[\d:]{8} ERROR SOMETHING_FAILED status=503 response="try again"\nError: x\n {4}at f$/
		);
	});

	it("names the reason that fetch hides in the cause of its error", () => {
		const refused = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });

		expect(lineFor({ error: new TypeError("fetch failed", { cause: refused }) })).toContain(
			"fetch failed: ECONNREFUSED"
		);
	});

	it("cuts long values", () => {
		expect(lineFor({ response: "x".repeat(1_000_000) }).length).toBeLessThan(2_100);
	});
});

describe("what never reaches the log", () => {
	it.each([
		["a field", { email: "john.doe@example.com" }, "j***@example.com"],
		["a one-letter address", { email: "a@example.com" }, "a***@example.com"],
		[
			"an upstream response",
			{ response: '{"error":"no user o\'brien+x@mail.example.co.uk"}' },
			"o***@mail.example.co.uk",
		],
		["an object", { user: { email: "john.doe@example.com" } }, "j***@example.com"],
		["a URL", { path: "/users/john.doe%40example.com" }, "j***@example.com"],
		[
			"an error and its cause",
			{ error: new Error("lookup", { cause: new Error("no john.doe@example.com") }) },
			"j***@example.com",
		],
	])("an email address in %s", (_label, fields, masked) => {
		const line = lineFor(fields);

		expect(line).toContain(masked);
		expect(line).not.toMatch(/john\.doe|brien/);
	});

	it.each([
		["a session token", "token eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ4In0.c2lnbmF0dXJl rejected"],
		["an opaque bearer token", "Authorization: Bearer c2lnbmF0dXJlc2lnbmF0dXJl"],
	])("%s", (_label, text) => {
		expect(lineFor({ response: text })).not.toMatch(/eyJ|c2lnbmF0dXJl/);
	});

	it("leaves package versions in stack traces alone", () => {
		const frame =
			"at f (/app/node_modules/.pnpm/hono@5.0.5/node_modules/hono/dist/hono.js:1:2)";

		expect(lineFor({ stack: frame })).toContain(frame);
	});
});
