import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../index.js";

// The configuration is read when the app is imported.
vi.hoisted(() => {
	process.env.ALLOWED_EMAILS = " Friend@example.com , @team.example, bot+starkfi@team.example,";
});

const privy = vi.fn<typeof fetch>();

beforeEach(() => {
	privy.mockReset();
	privy.mockImplementation(async () => new Response("{}", { status: 200 }));
	vi.stubGlobal("fetch", privy);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

let peer = 0;

function post(path: string, email: string) {
	peer++;
	return app.request(
		path,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, code: "123456" }),
		},
		{ incoming: { socket: { remoteAddress: `203.0.113.${peer}` } } }
	);
}

describe("a server with ALLOWED_EMAILS", () => {
	it.each([
		"friend@example.com",
		"FRIEND@Example.com",
		"anyone@team.example",
		"bot+starkfi@team.example",
	])("lets %s log in", async (email) => {
		expect((await post("/auth/login", email)).status).toBe(200);
		expect(privy).toHaveBeenCalledOnce();
	});

	it.each([
		"stranger@example.com",
		"friend@example.com.evil.test",
		"anyone@sub.team.example",
		"anyone@notteam.example",
		"friend+tag@example.com",
		"anyone+tag@team.example",
	])("turns %s away at login and verify without contacting Privy", async (email) => {
		for (const path of ["/auth/login", "/auth/verify"]) {
			const res = await post(path, email);
			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({ error: { code: "EMAIL_NOT_ALLOWED" } });
		}
		expect(privy).not.toHaveBeenCalled();
	});
});
