import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ec } from "starknet";
import {
	Amount,
	ChainId,
	fromAddress,
	mainnetTokens,
	TongoConfidential,
	type Call,
	type Token,
} from "starkzap";
import { DATA_DIR } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { reportError } from "../../lib/explain-error.js";
import type { WalletContext } from "../wallet/context.js";
import type * as Keystore from "../wallet/keystore.js";
import { parseTongoRecipient, tongoAddressOf } from "./address.js";
import {
	getConfidentialBalance,
	prepareConfidentialFund,
	prepareConfidentialRagequit,
	prepareConfidentialRollover,
	prepareConfidentialTransfer,
	prepareConfidentialWithdraw,
	presentConfidentialBalance,
} from "./confidential.js";
import { toTongoUnits, type TongoContract } from "./contract.js";
import { discreteLog, speedUpDecryption } from "./decrypt.js";
import { setupConfidential, TONGO_KEY_FILE } from "./key.js";

vi.mock("../../lib/config.js", async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const path = await import("node:path");
	return { DATA_DIR: mkdtempSync(path.join(tmpdir(), "starkfi-tongo-")) };
});

// The real format and checks with a cheap key derivation; the default takes a second per call.
vi.mock("../wallet/keystore.js", async (original) => {
	const keystore = await original<typeof Keystore>();
	return {
		...keystore,
		encryptKey: (key: string, password: string) =>
			keystore.encryptKey(key, password, { n: 2 ** 10, r: 8, p: 1 }),
	};
});

const { USDC, STRK } = mainnetTokens;
const KEY = "0x5ec2e7c0de5ec2e7c0de5ec2e7c0de5ec2e7c0de";
const ADDRESS = tongoAddressOf(KEY);
const FRIEND = tongoAddressOf("0x77");
const CONTRACT = "0x026f79017c3c382148832c6ae50c22502e66f7a2f81ccbdb9e1377af31859d3a";
const V1_CLASS = "0x582609087e5aeb75dc25284cf954e2cee6974568d1b5636052a9d36eec672a";
const ME = fromAddress("0x123");
const OTHER = fromAddress("0x456");

function context({
	classHash = V1_CLASS,
	erc20 = USDC.address,
	rate = "10000",
	balance = "1000",
} = {}) {
	const answers: Record<string, string[]> = {
		ERC20: [erc20],
		get_rate: [rate, "0x0"],
		auditor_key: ["0x1"],
	};
	const calls: Call[] = [];
	const builder = {
		add: (...added: Call[]) => (calls.push(...added), builder),
		calls: () => Promise.resolve(calls),
	};
	return {
		network: "mainnet",
		chainId: ChainId.MAINNET,
		fees: { mode: "gasfree" },
		wallet: {
			address: ME,
			tx: () => builder,
			balanceOf: (token: Token) => Promise.resolve(Amount.parse(balance, token)),
			getProvider: () => ({
				getClassHashAt: () => Promise.resolve(classHash),
				callContract: ({ entrypoint }: Call) => Promise.resolve(answers[entrypoint] ?? []),
			}),
		},
	} as unknown as WalletContext;
}

/** A Tongo account with this state, in internal units of 0.01 USDC. */
function tongoHolds(balance: bigint, pending = 0n) {
	const operation = vi.fn((_details: Record<string, unknown>) => Promise.resolve([] as Call[]));
	const tongo = {
		address: ADDRESS,
		account: { decryptCipherBalance: () => 0n },
		getState: () => Promise.resolve({ balance, pending, nonce: 0n }),
		fund: operation,
		transfer: operation,
		withdraw: operation,
		ragequit: operation,
		rollover: operation,
	};
	vi.spyOn(TongoConfidential, "create").mockResolvedValue(tongo as never);
	return operation;
}

const storePlainKey = (privateKey: string = KEY) =>
	writeFileSync(TONGO_KEY_FILE, JSON.stringify({ privateKey, contractAddress: CONTRACT }));
const file = () => readFileSync(TONGO_KEY_FILE, "utf-8");
const codeOf = (run: Promise<unknown>) =>
	run.then(
		() => "accepted",
		(error: { code: string }) => error.code
	);

beforeEach(() => vi.stubEnv("STARKFI_KEYSTORE_PASSWORD", "correct horse"));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(TONGO_KEY_FILE, { force: true });
});

afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));

describe("the Tongo key", () => {
	it("encrypts a key stored in plain text without losing it", async () => {
		storePlainKey();
		expect(await codeOf(getConfidentialBalance(context()))).toBe(
			ErrorCode.CONFIDENTIAL_NOT_CONFIGURED
		);

		const setup = await setupConfidential(context(), {});
		expect(setup).toMatchObject({ key: "encrypted", address: ADDRESS });
		expect(file()).not.toContain(KEY.slice(2));
		expect(statSync(TONGO_KEY_FILE).mode & 0o777).toBe(0o600);

		const create = vi.spyOn(TongoConfidential, "create");
		await getConfidentialBalance(context()).catch(() => undefined);
		expect(BigInt(String(create.mock.calls[0]?.[0].privateKey))).toBe(BigInt(KEY));
	});

	it("keeps the plain file when it cannot be encrypted", async () => {
		storePlainKey();
		const before = file();
		vi.stubEnv("STARKFI_KEYSTORE_PASSWORD", "");
		expect(await codeOf(setupConfidential(context(), {}))).toBe(ErrorCode.KEYSTORE_LOCKED);
		expect(await codeOf(setupConfidential(context({ classHash: "0x1" }), {}))).toBe(
			ErrorCode.INVALID_CONFIG
		);
		expect(file()).toBe(before);
	});

	it("reads an old decimal key as the number the SDK read, not as hex", async () => {
		storePlainKey("1234567890123456789");
		const { address } = await setupConfidential(context(), {});
		expect(address).toBe(tongoAddressOf(`0x${1234567890123456789n.toString(16)}`));
	});

	it("never replaces the key of another account", async () => {
		await setupConfidential(context(), { key: KEY });
		const before = file();
		await expect(setupConfidential(context(), { key: "0x99" })).rejects.toThrow(ADDRESS);
		await expect(setupConfidential(context(), { generate: true })).rejects.toThrow(ADDRESS);
		expect(file()).toBe(before);

		writeFileSync(TONGO_KEY_FILE, `{"privateKey": "${KEY}", `);
		const damaged = file();
		const error = await setupConfidential(context(), { generate: true }).catch((e) => e);
		expect(error.code).toBe(ErrorCode.INVALID_CONFIG);
		expect(JSON.stringify(reportError(error)) + String(error.cause)).not.toContain(KEY);
		expect(file()).toBe(damaged);
	});

	it("rejects a wrong password, and works again with the right one", async () => {
		await setupConfidential(context(), { key: KEY });
		tongoHolds(0n);
		vi.stubEnv("STARKFI_KEYSTORE_PASSWORD", "wrong");
		expect(await codeOf(getConfidentialBalance(context()))).toBe(ErrorCode.KEYSTORE_LOCKED);
		vi.stubEnv("STARKFI_KEYSTORE_PASSWORD", "correct horse");
		expect((await getConfidentialBalance(context()))?.address).toBe(ADDRESS);
	});

	it("prefers the key from the environment and does not write it to disk", async () => {
		vi.stubEnv("STARKFI_TONGO_KEY", KEY);
		const create = vi.spyOn(TongoConfidential, "create");
		await getConfidentialBalance(context()).catch(() => undefined);
		expect(create.mock.calls[0]?.[0].privateKey).toBe(KEY);
		expect(existsSync(TONGO_KEY_FILE)).toBe(false);
	});

	it("reports a missing setup as null to callers and as an error to users", async () => {
		const balance = await getConfidentialBalance(context());
		expect(balance).toBeNull();
		expect(() => presentConfidentialBalance(balance)).toThrow(/conf-setup/);
	});
});

describe("the Tongo contract", () => {
	it("refuses contracts that are not Tongo's own code", async () => {
		// The class of the v2 contracts, whose proofs the SDK cannot make.
		for (const classHash of [
			"0x72cc21166e735167d519cf80b83ecb04609ff3ebf0c0accb5d1762cf191471e",
			"0x1",
		]) {
			expect(await codeOf(setupConfidential(context({ classHash }), { key: KEY }))).toBe(
				ErrorCode.INVALID_CONFIG
			);
		}
		expect(existsSync(TONGO_KEY_FILE)).toBe(false);
	});

	it("takes the token from the contract and refuses another one", async () => {
		vi.stubEnv("STARKFI_TONGO_KEY", KEY);
		tongoHolds(0n);
		const strk = context({ erc20: STRK.address, rate: "50000000000000000" });
		expect((await prepareConfidentialFund(strk, { amount: "1" })).spends[0]?.token.symbol).toBe(
			"STRK"
		);
		await expect(prepareConfidentialFund(strk, { amount: "1", token: "USDC" })).rejects.toThrow(
			"holds STRK, not USDC"
		);
	});
});

describe("amounts", () => {
	const contract = { token: USDC, rate: 10_000n } as TongoContract;
	const units = (amount: string) => toTongoUnits(Amount.parse(amount, USDC), contract);

	it("converts token amounts to internal units and refuses anything in between", () => {
		expect(units("10.01")).toBe(1001n);
		expect(() => units("10.005")).toThrow(/steps of 0\.01 USDC\. Use 10 or 10\.01/);
		expect(() => units("0.001")).toThrow(/Use 0\.01\./);
		expect(units("42949672.95")).toBe(2n ** 32n - 1n);
		expect(() => units("42949672.96")).toThrow(/42949672\.95/);
	});

	it("shows balances as token amounts", async () => {
		vi.stubEnv("STARKFI_TONGO_KEY", KEY);
		tongoHolds(1001n, 250n);
		expect(presentConfidentialBalance(await getConfidentialBalance(context()))).toEqual({
			address: ADDRESS,
			token: "USDC",
			balance: "10.01",
			pending: "2.5",
		});
	});
});

describe("operations", () => {
	beforeEach(() => vi.stubEnv("STARKFI_TONGO_KEY", KEY));

	it("funds the largest whole number of steps for max", async () => {
		tongoHolds(0n);
		const { spends } = await prepareConfidentialFund(context({ balance: "12.345678" }), {
			amount: "max",
		});
		expect(spends[0]?.amount.toUnit()).toBe("12.34");
	});

	it("counts a transfer as spending and names the recipient", async () => {
		const transfer = tongoHolds(10_000n);
		const operation = await prepareConfidentialTransfer(context(), {
			amount: "50",
			recipient: FRIEND,
		});
		expect(operation.recipients).toEqual([FRIEND]);
		expect(operation.spends[0]?.amount.toUnit()).toBe("50");
		const { x, y } = parseTongoRecipient({ recipient: FRIEND });
		expect(transfer.mock.calls[0]?.[0]).toMatchObject({ to: { x, y } });
	});

	it("treats a withdrawal to the own account as income and to another as spending", async () => {
		tongoHolds(10_000n);
		const own = await prepareConfidentialWithdraw(context(), { amount: "max" });
		expect(own.spends).toEqual([]);
		expect(own.recipients).toBeUndefined();
		expect(own.receives?.[0]?.amount.toUnit()).toBe("100");

		const other = await prepareConfidentialRagequit(context(), { to: OTHER });
		expect(other.recipients).toEqual([OTHER]);
		expect(other.spends[0]?.amount.toUnit()).toBe("100");
		expect(other.receives).toBeUndefined();
	});

	it("explains that a pending balance needs a rollover", async () => {
		const withdraw = tongoHolds(100n, 500n);
		await expect(prepareConfidentialWithdraw(context(), { amount: "5" })).rejects.toThrow(
			/1 USDC available\. Another 5 USDC is pending; conf-rollover/
		);
		expect(withdraw).not.toHaveBeenCalled();
		const { note } = await prepareConfidentialWithdraw(context(), { amount: "1" });
		expect(note).toMatch(/conf-rollover/);
	});

	it("refuses to roll over or ragequit nothing", async () => {
		tongoHolds(0n);
		await expect(prepareConfidentialRollover(context())).rejects.toThrow(/no pending balance/);
		expect(await codeOf(prepareConfidentialRagequit(context()))).toBe(
			ErrorCode.INSUFFICIENT_BALANCE
		);
	});
});

describe("recipients", () => {
	it("understands addresses and coordinates alike, as the SDK encodes them", async () => {
		const tongo = await TongoConfidential.create({
			privateKey: "0x77",
			contractAddress: fromAddress(CONTRACT),
			provider: {} as never,
		});
		expect(tongo.address).toBe(FRIEND);
		const { x, y } = tongo.recipientFromAddress(FRIEND);
		expect(parseTongoRecipient({ recipient: FRIEND })).toEqual({ x, y, address: FRIEND });
		expect(
			parseTongoRecipient({ recipientX: `0x${x.toString(16)}`, recipientY: y.toString() })
		).toEqual({ x, y, address: FRIEND });
	});

	it.each([
		["a point off the curve", { recipientX: "1", recipientY: "2" }],
		["the point at infinity", { recipientX: "0", recipientY: "0" }],
		["a missing coordinate", { recipientX: "1" }],
		["a shortened address", { recipient: FRIEND.slice(0, -1) }],
		["a Starknet address", { recipient: OTHER }],
		["characters outside base58", { recipient: `${FRIEND.slice(0, -1)}0` }],
	])("refuses %s", (_name, input) => {
		expect(() => parseTongoRecipient(input)).toThrow(/Invalid recipient/);
	});

	it("refuses two recipients, none, and the sender", async () => {
		expect(() => parseTongoRecipient({})).toThrow(/either/);
		expect(() =>
			parseTongoRecipient({ recipient: FRIEND, recipientX: "1", recipientY: "2" })
		).toThrow(/either/);
		vi.stubEnv("STARKFI_TONGO_KEY", KEY);
		tongoHolds(1000n);
		await expect(
			prepareConfidentialTransfer(context(), { amount: "1", recipient: ADDRESS })
		).rejects.toThrow(/your own/);
	});
});

describe("decryption", () => {
	const G = ec.starkCurve.ProjectivePoint.BASE;

	it("finds balances around the edges of its steps", () => {
		expect(discreteLog(ec.starkCurve.ProjectivePoint.ZERO)).toBe(0n);
		for (const value of [1n, 4095n, 4096n, 4097n, 1_048_576n, 1_048_577n, 3_000_001n]) {
			expect(discreteLog(G.multiply(value))).toBe(value);
		}
	});

	it("reaches the SDK's own decryption", async () => {
		const tongo = await TongoConfidential.create({
			privateKey: KEY,
			contractAddress: fromAddress(CONTRACT),
			provider: {} as never,
		});
		speedUpDecryption(tongo, KEY);
		const { account } = tongo as unknown as {
			account: {
				publicKey: { x: bigint; y: bigint };
				decryptCipherBalance(cipher: unknown): bigint;
			};
		};
		// Counting up to this balance, as the SDK does, would exceed the test's time limit.
		const [balance, random] = [50_000_000n, 12_345n];
		const publicKey = ec.starkCurve.ProjectivePoint.fromAffine(account.publicKey);
		const { pubKeyBase58ToAffine } = (
			tongo as unknown as { sdk: { pubKeyBase58ToAffine(a: string): object } }
		).sdk;
		const SdkPoint = pubKeyBase58ToAffine(ADDRESS).constructor as unknown as {
			fromAffine(point: { x: bigint; y: bigint }): unknown;
		};
		const cipher = {
			L: SdkPoint.fromAffine(G.multiply(balance).add(publicKey.multiply(random)).toAffine()),
			R: SdkPoint.fromAffine(G.multiply(random).toAffine()),
		};
		expect(account.decryptCipherBalance(cipher)).toBe(balance);
	});
});
