import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import app from "./index.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("the app", () => {
	it("reports the version of package.json", async () => {
		const res = await app.request("/");

		expect(await res.json()).toEqual({
			name: "starkfi-server",
			version: packageJson.version,
			status: "ok",
		});
	});

	it("answers an oversized body with 413", async () => {
		const res = await app.request("/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email: "a".repeat(1024 * 1024) }),
		});

		expect(res.status).toBe(413);
		expect(await res.json()).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
	});

	it("logs a request once, under the id the client receives, without its query", async () => {
		vi.stubEnv("NODE_ENV", "production");
		const info = vi.spyOn(console, "info").mockImplementation(() => {});

		const res = await app.request("/health?token=secret");

		expect(info).toHaveBeenCalledOnce();
		expect(JSON.parse(info.mock.calls.flat().join(" "))).toMatchObject({
			level: "info",
			requestId: res.headers.get("X-Request-Id"),
			method: "GET",
			path: "/health",
			status: 200,
		});
	});
});

describe("the server process", () => {
	const TIMEOUT_MS = 30_000;
	const children: ChildProcess[] = [];

	// A failed test does not reach its own stop().
	afterAll(() => {
		for (const child of children) child.kill("SIGKILL");
	});

	/** Runs the server from its sources with dummy credentials and collects what it prints. */
	function run(env: Record<string, string>) {
		const child = spawn(process.execPath, ["--import", "tsx/esm", "src/index.ts"], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			env: {
				PATH: process.env.PATH,
				PRIVY_APP_ID: "app-id",
				PRIVY_APP_SECRET: "app-secret",
				JWT_SECRET: "a-secret-of-at-least-32-characters",
				PORT: "0",
				...env,
			},
		});
		children.push(child);
		let output = "";
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding("utf8").on("data", (chunk: string) => {
				output += chunk;
			});
		}
		const exitCode = once(child, "exit").then(([code]: unknown[]) => code);

		return {
			exitCode,
			lines: () => output.split("\n").filter(Boolean),
			/** The URL in the startup line. */
			listening: () =>
				vi.waitFor(
					() => {
						const url = /listening on (http:\/\/[^\s"]+)/.exec(output)?.[1];
						if (url === undefined) throw new Error(`Not listening. Output: ${output}`);
						return url;
					},
					{ timeout: TIMEOUT_MS - 5_000, interval: 50 }
				),
			stop: () => {
				child.kill("SIGTERM");
				return exitCode;
			},
		};
	}

	const warnings = (lines: string[]) => lines.filter((line) => line.includes("ALLOWED_EMAILS"));

	it.concurrent(
		"listens on the loopback address by default",
		async () => {
			const server = run({});

			const url = await server.listening();

			expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			expect(await (await fetch(`${url}/health`)).json()).toEqual({ status: "ok" });
			expect(await server.stop()).toBe(0);
			expect(warnings(server.lines())).toEqual([]);
		},
		TIMEOUT_MS
	);

	it.concurrent(
		"warns once when anyone can spend the operator's sponsored gas",
		async () => {
			const env = { NODE_ENV: "production", HOST: "127.0.0.1", AVNU_API_KEY: "key" };
			const open = run(env);
			const restricted = run({ ...env, ALLOWED_EMAILS: "@example.com" });

			await Promise.all([open.listening(), restricted.listening()]);
			await Promise.all([open.stop(), restricted.stop()]);

			expect(warnings(open.lines())).toHaveLength(1);
			expect(warnings(restricted.lines())).toEqual([]);
		},
		TIMEOUT_MS
	);

	it.concurrent(
		"prints nothing but JSON lines in production, not even when it stops or crashes",
		async () => {
			const env = { NODE_ENV: "production", HOST: "127.0.0.1" };
			const server = run(env);
			const { port } = new URL(await server.listening());
			const second = run({ ...env, PORT: port });

			expect(await second.exitCode).toBe(1);
			expect(await server.stop()).toBe(0);

			expect(second.lines().join()).toContain("EADDRINUSE");
			for (const line of [...server.lines(), ...second.lines()]) {
				expect(JSON.parse(line)).toMatchObject({ level: expect.any(String) });
			}
		},
		TIMEOUT_MS
	);

	it.concurrent(
		"exits with the names of invalid variables but not their values",
		async () => {
			const server = run({ JWT_SECRET: "too-short", PORT: "none" });

			expect(await server.exitCode).toBe(1);
			const output = server.lines().join("\n");
			expect(output).toContain("JWT_SECRET");
			expect(output).toContain("PORT");
			expect(output).not.toContain("too-short");
		},
		TIMEOUT_MS
	);
});
