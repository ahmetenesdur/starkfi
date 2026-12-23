import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InternalServerError, NotFoundError } from "@privy-io/node";
import type * as PrivyNode from "@privy-io/node";
import { z } from "zod";
import app from "../index.js";

const privy = vi.hoisted(() => ({
	users: {
		_get: vi.fn(),
		setCustomMetadata: vi.fn(),
	},
	wallets: {
		get: vi.fn(),
		create: vi.fn(),
		rawSign: vi.fn(),
	},
}));

vi.mock("@privy-io/node", async (importOriginal) => ({
	...(await importOriginal<typeof PrivyNode>()),
	PrivyClient: class {
		users = () => privy.users;
		wallets = () => privy.wallets;
	},
}));

// Privy wallet records: owner_id is null for app-owned wallets the server can sign with.
const existingWallet = {
	id: "wallet-old",
	address: "0xaaa",
	public_key: "0x456",
	owner_id: null,
};
const newWallet = {
	id: "wallet-new",
	address: "0xbbb",
	public_key: "0x26da8d11938b76025862be14fdb8b28438827f73e75e86f7bfa38b196951fa7",
	owner_id: null,
};
/** Where starknet.js puts the account of each key, with the class that the CLI uses. */
const ACCOUNTS = {
	existing: "0x04dc8720c13adc9290b717131b979394c0fde834ff8d809ac5f724929c6685ee",
	new: "0x00ca594581e6c83930f7e23545e1102b19c4fbfffd811206978e33f1d3b3c2b3",
};
// Each test gets its own address and each request its own IP, so that only the tests about
// limits run into them.
let peer = 0;
let accounts = 0;
let email = "";
let userId = "";
// The user's Privy custom metadata, as stored by setCustomMetadata.
let storedMetadata: Record<string, unknown> = {};

/** Privy's OTP API, which the server calls over fetch. */
const otpApi = vi.fn<typeof fetch>();

function otpApiAnswers(status: number, body: unknown) {
	otpApi.mockImplementation(
		async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
	);
}

const newIp = () => `203.0.${Math.floor(++peer / 256)}.${peer % 256}`;

function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
	remoteAddress = newIp()
) {
	return app.request(
		path,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: typeof body === "string" ? body : JSON.stringify(body),
		},
		{ incoming: { socket: { remoteAddress } } }
	);
}

const login = (address = email, ip?: string) => post("/auth/login", { email: address }, {}, ip);
const verify = (address = email, ip?: string) =>
	post("/auth/verify", { email: address, code: "123456" }, {}, ip);

const headers = new Headers();

beforeEach(() => {
	accounts++;
	email = `user-${accounts}@example.com`;
	userId = `did:privy:user-${accounts}`;

	for (const group of Object.values(privy)) {
		for (const fn of Object.values(group)) fn.mockReset();
	}
	vi.stubGlobal("fetch", otpApi);
	otpApi.mockClear();
	otpApiAnswers(200, { user: { id: userId }, privy_access_token: "t" });
	privy.wallets.create.mockResolvedValue(newWallet);
	storedMetadata = {};
	privy.users._get.mockImplementation(async (id: string) => ({
		id,
		custom_metadata: storedMetadata,
	}));
	privy.users.setCustomMetadata.mockImplementation(
		async (id: string, body: { custom_metadata: Record<string, unknown> }) => {
			storedMetadata = body.custom_metadata;
			return { id, custom_metadata: storedMetadata };
		}
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function expectNoReplacement() {
	expect(privy.wallets.create).not.toHaveBeenCalled();
	expect(privy.users.setCustomMetadata).not.toHaveBeenCalled();
}

describe("invalid login and verify requests", () => {
	it.each([
		["/auth/login", {}, "email is required."],
		["/auth/login", { email: "nope" }, "Invalid email address."],
		["/auth/login", { email: 5 }, "Invalid email address."],
		["/auth/login", [], "The request body must be a JSON object."],
		["/auth/login", '{"email":', "Malformed JSON in request body."],
		["/auth/verify", { email: "a@example.com" }, "code is required."],
		[
			"/auth/verify",
			{ email: "nope", code: "12x456" },
			"Invalid email address. OTP code must be a string of 4 to 10 digits.",
		],
	])("%s %j is refused with a sentence that names the problem", async (path, body, message) => {
		const res = await post(path, body);

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: { code: "VALIDATION_ERROR", message } });
		expect(otpApi).not.toHaveBeenCalled();
	});

	it("tells a client that forgot the JSON content type about it", async () => {
		const res = await post("/auth/login", "email=a%40example.com", {
			"Content-Type": "application/x-www-form-urlencoded",
		});

		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: {
				code: "VALIDATION_ERROR",
				message:
					"Send the request body as JSON with the header Content-Type: application/json.",
			},
		});
	});

	it("ignores whitespace around the address", async () => {
		expect((await login(`  ${email} `)).status).toBe(200);
		expect(JSON.parse(otpApi.mock.calls[0]?.[1]?.body as string)).toEqual({ email });
	});
});

describe("POST /auth/login when Privy refuses to send the OTP", () => {
	const secretDetail = "detail for the operator";
	const badCredentials = "missing_or_invalid_privy_app_id";

	it.each([
		[429, "too_many_requests", 429],
		[400, "invalid_data", 400],
		[422, "invalid_data", 400],
		[400, badCredentials, 502],
		[401, badCredentials, 502],
		[401, undefined, 502],
		[403, "disallowed_login_method", 502],
		[404, undefined, 502],
		[500, undefined, 502],
		[503, undefined, 502],
	])("answers Privy's %i %s with %i", async (privyStatus, code, status) => {
		otpApiAnswers(privyStatus, { error: secretDetail, code });

		const res = await login();

		expect(res.status).toBe(status);
		const body = await res.text();
		expect(JSON.parse(body)).toMatchObject({ error: { code: "OTP_INIT_FAILED" } });
		expect(body).not.toContain(secretDetail);
	});

	it("answers 502 when Privy cannot be reached", async () => {
		otpApi.mockRejectedValue(new TypeError("fetch failed"));

		const res = await login();

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code: "OTP_INIT_FAILED" } });
	});
});

describe("POST /auth/verify when Privy refuses the OTP", () => {
	it.each([
		["wrong or expired", 422, "invalid_credentials"],
		["wrong or expired", 401, "invalid_credentials"],
		["malformed", 400, "invalid_data"],
	])("reports a %s code (%i %s) as 401", async (_label, privyStatus, code) => {
		otpApiAnswers(privyStatus, { error: "Invalid email and code combination", code });

		const res = await verify();

		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({
			error: { code: "OTP_VERIFY_FAILED", message: "Invalid OTP code" },
		});
	});

	it.each([
		["a wrong app ID or secret", 400, { code: "missing_or_invalid_privy_app_id" }],
		["a 401 about the server's credentials", 401, { error: "Unauthorized" }],
		["a 403", 403, { code: "disallowed_login_method" }],
		["a user limit", 400, { code: "max_accounts_reached" }],
		["an outage", 503, "<html>Service Unavailable</html>"],
		["a success without a user", 200, { privy_access_token: "t" }],
	])("does not blame the code for %s", async (_label, privyStatus, body) => {
		otpApiAnswers(privyStatus, body);

		const res = await verify();

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code: "OTP_VERIFY_FAILED" } });
		expectNoReplacement();
	});

	it("answers 502 when Privy cannot be reached", async () => {
		otpApi.mockRejectedValue(new TypeError("fetch failed"));

		expect((await verify()).status).toBe(502);
	});

	it.each([
		["creating the wallet", () => privy.wallets.create, "WALLET_CREATE_FAILED"],
		["recording the wallet", () => privy.users.setCustomMetadata, "METADATA_SAVE_FAILED"],
	])("answers 502 when %s fails at Privy", async (_label, step, code) => {
		step().mockRejectedValue(new InternalServerError(500, undefined, "boom", headers));

		const res = await verify();

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code } });
	});
});

describe("the limit per client", () => {
	it("counts all networks of one IPv6 connection together, for any addresses", async () => {
		const result: number[] = [];
		for (let i = 1; i <= 6; i++) {
			result.push((await login(`other-${i}@example.com`, `2001:db8:c:${i}::1`)).status);
		}

		expect(result).toEqual([200, 200, 200, 200, 200, 429]);
		expect((await login(email, "2001:db8:d:1::1")).status).toBe(200);
	});
});

describe("limits per email address", () => {
	const MINUTE = 60_000;
	const wrongCode = { error: "Invalid", code: "invalid_credentials" };

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		storedMetadata = { server_wallet_id: existingWallet.id };
		privy.wallets.get.mockResolvedValue(existingWallet);
	});

	const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

	/** Statuses of `count` requests, a minute apart so that the limit per IP stays out of it. */
	async function statuses(count: number, send: () => Response | Promise<Response>) {
		const result: number[] = [];
		for (let i = 0; i < count; i++) {
			result.push((await send()).status);
			wait(MINUTE + 1);
		}
		return result;
	}

	/** Uses up a limit of an address from as many IPs as it takes, all within its window. */
	async function flood(send: typeof login) {
		let status = 0;
		for (let requests = 0; status !== 429; requests++) {
			if (requests > 1_000) throw new Error("There is no limit for the address");
			status = (await send()).status;
		}
	}

	it("does not lock the owner out when a stranger uses up his own guesses", async () => {
		const stranger = newIp();
		otpApiAnswers(422, wrongCode);
		expect((await statuses(20, () => verify(email, stranger))).at(-1)).toBe(429);

		otpApiAnswers(200, { user: { id: userId } });
		expect((await verify()).status).toBe(200);
	});

	it("still sends the owner a code when a stranger has requested too many", async () => {
		const stranger = newIp();
		expect((await statuses(20, () => login(email, stranger))).at(-1)).toBe(429);

		expect((await login()).status).toBe(200);
	});

	it.each([
		["guesses", verify, 422, 401],
		["codes", login, 200, 200],
	])(
		"gives one client 5 %s per 10 minutes and 10 per day",
		async (_label, send, privyStatus, ok) => {
			otpApiAnswers(privyStatus, wrongCode);
			const client = newIp();
			const sendAll = (count: number) => statuses(count, () => send(email, client));

			expect(await sendAll(6)).toEqual([ok, ok, ok, ok, ok, 429]);
			wait(10 * MINUTE);
			expect(await sendAll(6)).toEqual([ok, ok, ok, ok, ok, 429]);
			wait(10 * MINUTE);
			expect(await sendAll(1)).toEqual([429]);
			expect(otpApi).toHaveBeenCalledTimes(10);

			wait(24 * 60 * MINUTE);
			expect(await sendAll(1)).toEqual([ok]);
		}
	);

	it.each([
		["guesses", verify, 422],
		["codes", login, 200],
	])(
		"gives all clients together 20 %s per 10 minutes and 100 per day",
		async (_label, send, privyStatus) => {
			otpApiAnswers(privyStatus, wrongCode);
			await flood(send);
			expect(otpApi).toHaveBeenCalledTimes(20);

			for (let window = 1; window < 6; window++) {
				wait(10 * MINUTE + 1);
				await flood(send);
			}
			expect(otpApi).toHaveBeenCalledTimes(100);
		}
	);

	it.each([
		[
			"case, spaces and +tags",
			["ann@example.com", "ANN@Example.com", " ann@example.com ", "ann+a@example.com"],
			["ann+b@example.com", "Ann+c@example.com"],
		],
		[
			"dots at Gmail, under both of its domains",
			["annlee@gmail.com", "ann.lee@gmail.com", "a.n.n.l.e.e@gmail.com", "annle.e@gmail.com"],
			["annlee@googlemail.com", "Ann.Lee+a@googlemail.com"],
		],
		[
			"dots, hyphens and underscores at Proton",
			["annlee@proton.me", "ann.lee@proton.me", "ann-lee@proton.me", "ann_lee@proton.me"],
			["a.n-n_lee@proton.me", "an.nlee+a@proton.me"],
		],
	])("counts %s for the same mailbox", async (_label, spellings, more) => {
		const client = newIp();
		const result: number[] = [];
		for (const spelling of [...spellings, ...more]) {
			result.push(...(await statuses(1, () => login(spelling, client))));
		}
		expect(result).toEqual([200, 200, 200, 200, 200, 429]);
	});

	it("does not count two people whose addresses look alike as one", async () => {
		const client = newIp();
		expect(await statuses(6, () => login("vic.tim@example.com", client))).toContain(429);
		expect(await statuses(1, () => login("victim@example.com", client))).toEqual([200]);
	});

	it("counts all networks of one IPv6 connection as one client", async () => {
		let network = 0;
		const sendFrom = (site: string) => () => login(email, `2001:db8:${site}:${++network}::1`);

		expect(await statuses(6, sendFrom("a"))).toEqual([200, 200, 200, 200, 200, 429]);
		expect(await statuses(1, sendFrom("b"))).toEqual([200]);
	});

	it("starts a client over once it has entered a right code", async () => {
		const client = newIp();
		for (let session = 0; session < 2; session++) {
			otpApiAnswers(422, wrongCode);
			await statuses(4, () => verify(email, client));
			otpApiAnswers(200, { user: { id: userId } });
			expect((await verify(email, client)).status).toBe(200);
		}
	});

	it("lets the owner in after an attack, however often he tried during it", async () => {
		const owner = newIp();
		otpApiAnswers(422, wrongCode);
		for (let window = 0; window < 2; window++) {
			await flood(verify);
			expect(new Set(await statuses(9, () => verify(email, owner)))).toEqual(new Set([429]));
			wait(10 * MINUTE);
		}

		otpApiAnswers(200, { user: { id: userId } });
		expect((await verify(email, owner)).status).toBe(200);
	});
});

describe("POST /auth/verify wallet handling", () => {
	it("returns an existing app-owned wallet without signing anything", async () => {
		storedMetadata = { server_wallet_id: existingWallet.id };
		privy.wallets.get.mockResolvedValue(existingWallet);

		const res = await verify();

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			walletId: "wallet-old",
			walletPublicKey: existingWallet.public_key,
			// The account that StarkFi uses with this key, whatever address Privy has on record.
			walletAddress: ACCOUNTS.existing,
			isExisting: true,
		});
		expect(privy.wallets.rawSign).not.toHaveBeenCalled();
		expectNoReplacement();
	});

	it("finds the wallet through the user that Privy verified, not the typed address", async () => {
		storedMetadata = { server_wallet_id: existingWallet.id };
		privy.wallets.get.mockResolvedValue(existingWallet);

		// Privy accepts the code but knows the user under another spelling.
		const res = await verify(email.toUpperCase());

		expect(await res.json()).toMatchObject({ walletId: "wallet-old", isExisting: true });
		expect(privy.users._get).toHaveBeenCalledWith(userId);
		expectNoReplacement();
	});

	it("refuses, instead of replacing, a wallet that needs owner authorization", async () => {
		storedMetadata = { server_wallet_id: existingWallet.id };
		privy.wallets.get.mockResolvedValue({ ...existingWallet, owner_id: "key-quorum-1" });

		const res = await verify();

		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: { code: "WALLET_REQUIRES_OWNER_AUTHORIZATION" },
		});
		expect(privy.wallets.rawSign).not.toHaveBeenCalled();
		expectNoReplacement();
	});

	it.each([
		[
			"cannot be loaded",
			() => Promise.reject(new InternalServerError(500, undefined, "x", headers)),
		],
		["has no public key", () => Promise.resolve({ ...existingWallet, public_key: undefined })],
		[
			"has a malformed public key",
			() => Promise.resolve({ ...existingWallet, public_key: "0xzz" }),
		],
	])("fails instead of creating a wallet when the recorded one %s", async (_label, record) => {
		storedMetadata = { server_wallet_id: existingWallet.id };
		privy.wallets.get.mockImplementation(record);

		const res = await verify();

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code: "WALLET_LOOKUP_FAILED" } });
		expectNoReplacement();
	});

	it("fails instead of creating a wallet when the verified user cannot be read", async () => {
		privy.users._get.mockRejectedValue(
			new NotFoundError(404, undefined, "User not found", headers)
		);

		const res = await verify();

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code: "WALLET_LOOKUP_FAILED" } });
		expectNoReplacement();
	});

	it("creates and records a wallet only for a user without one", async () => {
		const res = await verify();

		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			walletId: "wallet-new",
			walletAddress: ACCOUNTS.new,
			isExisting: false,
		});
		expect(privy.users.setCustomMetadata).toHaveBeenCalledWith(userId, {
			custom_metadata: { server_wallet_id: "wallet-new" },
		});
	});

	it("does not record a new wallet that has no public key", async () => {
		privy.wallets.create.mockResolvedValue({ ...newWallet, public_key: undefined });

		const res = await verify();

		expect(res.status).toBe(502);
		expect(await res.json()).toMatchObject({ error: { code: "WALLET_CREATE_FAILED" } });
		expect(privy.users.setCustomMetadata).not.toHaveBeenCalled();
	});

	it("never replaces a wallet that another login has recorded in the meantime", async () => {
		privy.wallets.create.mockImplementation(async () => {
			storedMetadata = { server_wallet_id: "wallet-of-the-other-login" };
			return newWallet;
		});

		const res = await verify();

		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ error: { code: "WALLET_ALREADY_RECORDED" } });
		expect(storedMetadata).toEqual({ server_wallet_id: "wallet-of-the-other-login" });
	});
});

describe("POST /auth/logout", () => {
	const authorized = (path: string, token: string) =>
		post(
			path,
			{ walletId: existingWallet.id, hash: "0x1" },
			{ Authorization: `Bearer ${token}` }
		);

	async function newSession(): Promise<string> {
		const res = await verify();
		expect(res.status).toBe(200);
		return z.object({ token: z.string() }).parse(await res.json()).token;
	}

	beforeEach(() => {
		storedMetadata = { server_wallet_id: existingWallet.id };
		privy.wallets.get.mockResolvedValue(existingWallet);
		privy.wallets.rawSign.mockResolvedValue({ signature: "0xsig" });
	});

	it("revokes the presented token, and every other token of the account, on the server", async () => {
		const token = await newSession();
		const otherDevice = await newSession();
		expect((await authorized("/sign/hash", token)).status).toBe(200);

		const res = await authorized("/auth/logout", token);

		expect(res.status).toBe(200);
		// Stored next to the wallet id, which must survive the update.
		expect(storedMetadata).toEqual({ server_wallet_id: existingWallet.id, session_epoch: 1 });
		for (const revoked of [token, otherDevice]) {
			const reuse = await authorized("/sign/hash", revoked);
			expect(reuse.status).toBe(401);
			expect(await reuse.json()).toMatchObject({ error: { code: "SESSION_REVOKED" } });
		}
	});

	it("issues working tokens again after a logout", async () => {
		await authorized("/auth/logout", await newSession());

		const fresh = await newSession();

		expect((await authorized("/sign/hash", fresh)).status).toBe(200);
	});

	it("issues a working token right after a logout on another instance", async () => {
		await newSession();
		// This instance has just read epoch 0 and still remembers it.
		storedMetadata = { ...storedMetadata, session_epoch: 1 };
		vi.useFakeTimers({ toFake: ["Date"] });

		const fresh = await newSession();
		vi.setSystemTime(Date.now() + 15_000);

		expect((await authorized("/sign/hash", fresh)).status).toBe(200);
	});

	it("stays revoked when a slower session check started before the logout", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const token = await newSession();
		vi.setSystemTime(Date.now() + 15_000);
		const beforeLogout = { id: userId, custom_metadata: storedMetadata };
		const slowRead = Promise.withResolvers<typeof beforeLogout>();
		privy.users._get.mockReturnValueOnce(slowRead.promise);
		const readsBefore = privy.users._get.mock.calls.length;
		const slowRequest = authorized("/sign/hash", token);
		await vi.waitFor(() =>
			expect(privy.users._get.mock.calls.length).toBeGreaterThan(readsBefore)
		);

		expect((await authorized("/auth/logout", token)).status).toBe(200);
		slowRead.resolve(beforeLogout);

		expect((await slowRequest).status).toBe(401);
		expect((await authorized("/sign/hash", token)).status).toBe(401);
	});

	it("checks Privy again after a logout whose outcome is unknown", async () => {
		const token = await newSession();
		expect((await authorized("/sign/hash", token)).status).toBe(200);
		privy.users.setCustomMetadata.mockImplementationOnce(
			async (_id: string, body: { custom_metadata: Record<string, unknown> }) => {
				storedMetadata = body.custom_metadata;
				throw new Error("socket closed before the response");
			}
		);

		expect((await authorized("/auth/logout", token)).status).toBe(502);

		expect((await authorized("/sign/hash", token)).status).toBe(401);
	});

	it("does not revoke anything for an invalid token", async () => {
		const res = await authorized("/auth/logout", "not-a-jwt");

		expect(res.status).toBe(401);
		expect(privy.users.setCustomMetadata).not.toHaveBeenCalled();
	});
});
