import { describe, expect, it } from "vitest";
import { parseEnv } from "./config.js";

const required = {
	PRIVY_APP_ID: "app-id",
	PRIVY_APP_SECRET: "app-secret",
	JWT_SECRET: "a-secret-of-at-least-32-characters",
};

const parsed = (env: Record<string, string>) => parseEnv({ ...required, ...env }).data;

/** The problems an environment has, as "VARIABLE: message". */
function problems(env: NodeJS.ProcessEnv) {
	return parseEnv(env).error?.issues.map((issue) => `${String(issue.path[0])}: ${issue.message}`);
}

describe("HOST", () => {
	it("keeps a server on this machine unless it runs in production", () => {
		expect(parsed({})?.HOST).toBe("127.0.0.1");
		expect(parsed({ NODE_ENV: "development" })?.HOST).toBe("127.0.0.1");
		expect(parsed({ NODE_ENV: "production" })?.HOST).toBe("0.0.0.0");
	});

	it("can be set in both", () => {
		expect(parsed({ NODE_ENV: "development", HOST: "0.0.0.0" })?.HOST).toBe("0.0.0.0");
		expect(parsed({ NODE_ENV: "production", HOST: "127.0.0.1" })?.HOST).toBe("127.0.0.1");
	});
});

describe("ALLOWED_EMAILS", () => {
	it("is a list of addresses and domains, whatever their case and spacing", () => {
		expect(
			parsed({ ALLOWED_EMAILS: "A@Example.com, @Team.example ," })?.ALLOWED_EMAILS
		).toEqual(new Set(["a@example.com", "@team.example"]));
	});

	it.each([
		["a domain without @", "a@example.com, example.com"],
		["no entry at all", " , "],
	])("refuses to start with %s instead of letting in the wrong people", (_label, value) => {
		expect(problems({ ...required, ALLOWED_EMAILS: value })).toEqual([
			expect.stringMatching(/^ALLOWED_EMAILS: /),
		]);
	});
});

describe("SPONSORED_TRANSACTIONS_PER_DAY", () => {
	it("is 50 unless the operator chooses another number", () => {
		expect(parsed({})?.SPONSORED_TRANSACTIONS_PER_DAY).toBe(50);
		expect(
			parsed({ SPONSORED_TRANSACTIONS_PER_DAY: "200" })?.SPONSORED_TRANSACTIONS_PER_DAY
		).toBe(200);
	});

	it.each(["0", "-1", "2.5", "many"])("refuses %s", (value) => {
		expect(problems({ ...required, SPONSORED_TRANSACTIONS_PER_DAY: value })).toEqual([
			expect.stringMatching(/^SPONSORED_TRANSACTIONS_PER_DAY: /),
		]);
	});
});

describe("an empty variable", () => {
	it("counts as unset, as in a copy of .env.example", () => {
		const config = parsed({
			PORT: "",
			HOST: "",
			PUBLIC_URL: "",
			ALLOWED_ORIGINS: "",
			ALLOWED_EMAILS: "",
			TRUST_PROXY: "",
			AVNU_API_KEY: "",
			AVNU_PAYMASTER_URL: "",
			SPONSORED_TRANSACTIONS_PER_DAY: "",
		});

		expect(config).toEqual(parsed({}));
		expect(config?.PORT).toBe(3001);
	});

	it("is reported by name when the variable is required", () => {
		expect(problems({ PRIVY_APP_ID: "", PRIVY_APP_SECRET: "", JWT_SECRET: "" })).toEqual([
			"PRIVY_APP_ID: PRIVY_APP_ID is required",
			"PRIVY_APP_SECRET: PRIVY_APP_SECRET is required",
			"JWT_SECRET: JWT_SECRET is required",
		]);
	});
});
