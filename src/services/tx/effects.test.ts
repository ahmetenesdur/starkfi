import { describe, expect, it } from "vitest";
import { hash } from "starknet";
import { Amount, ChainId, mainnetTokens, fromAddress } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import {
	assertDeclaredEffects,
	balanceChanges,
	readEffects,
	type EmittedEvent,
} from "./effects.js";
import type { Operation } from "./operation.js";

const { STRK, USDC, ETH } = mainnetTokens;
const ME = "0x0123";
const ROUTER = "0x0abc";
const POOL = "0x0def";
const VTOKEN = fromAddress("0x0777");
const TRANSFER = hash.getSelectorFromName("Transfer");
const APPROVAL = hash.getSelectorFromName("Approval");

const felt = (value: bigint) => `0x${value.toString(16)}`;

/** The layout of OpenZeppelin's Cairo 1 tokens: parties in the keys. */
const transfer = (contract: string, from: string, to: string, value: bigint): EmittedEvent => ({
	contract,
	keys: [TRANSFER, from, to],
	data: [felt(value), "0x0"],
});

/** The layout of Cairo 0 tokens: everything in the data. */
const oldTransfer = (contract: string, from: string, to: string, value: bigint): EmittedEvent => ({
	contract,
	keys: [TRANSFER],
	data: [from, to, felt(value), "0x0"],
});

const approval = (contract: string, owner: string, value: bigint): EmittedEvent => ({
	contract,
	keys: [APPROVAL, owner, ROUTER],
	data: [felt(value & ((1n << 128n) - 1n)), felt(value >> 128n)],
});

const swapOf100Usdc: Pick<Operation, "spends" | "receives" | "passes" | "burns"> = {
	spends: [{ token: USDC, amount: Amount.parse("100", USDC) }],
	receives: [{ token: STRK, amount: Amount.parse("990", STRK) }],
};
const usdc = (value: string) => Amount.parse(value, USDC).toBase();
const strk = (value: string) => Amount.parse(value, STRK).toBase();

function refusal(events: EmittedEvent[], operation = swapOf100Usdc): string {
	try {
		assertDeclaredEffects(readEffects(events, ME), operation, ChainId.MAINNET);
	} catch (error) {
		expect(error).toBeInstanceOf(StarkfiError);
		expect((error as StarkfiError).code).toBe(ErrorCode.UNSAFE_TRANSACTION);
		return (error as StarkfiError).message;
	}
	return "";
}

describe("assertDeclaredEffects", () => {
	it("accepts exactly what the operation declares, in both event layouts", () => {
		expect(
			refusal([
				approval(USDC.address, ME, usdc("100")),
				transfer(USDC.address, ME, ROUTER, usdc("100")),
				transfer(USDC.address, ROUTER, POOL, usdc("100")),
				transfer(STRK.address, POOL, ME, strk("1000")),
			])
		).toBe("");
		expect(
			refusal([
				oldTransfer(USDC.address, ME, ROUTER, usdc("100")),
				oldTransfer(STRK.address, POOL, ME, strk("1000")),
			])
		).toBe("");
	});

	it("refuses more of the declared token than the user agreed to", () => {
		const message = refusal([
			transfer(USDC.address, ME, ROUTER, usdc("60")),
			transfer(USDC.address, ME, "0x666", usdc("60")),
			transfer(STRK.address, POOL, ME, strk("1000")),
		]);
		expect(message).toContain("120 USDC would leave your wallet (expected at most 100 USDC)");
		expect(message).toContain("Nothing was sent");
	});

	it("refuses any other token leaving the wallet, known or not", () => {
		const paid = [
			transfer(USDC.address, ME, ROUTER, usdc("100")),
			transfer(STRK.address, POOL, ME, strk("1000")),
		];
		expect(refusal([...paid, oldTransfer(ETH.address, ME, "0x666", 10n ** 18n)])).toContain(
			"1 ETH would leave your wallet"
		);
		expect(refusal([...paid, transfer("0x777", ME, "0x666", 5n)])).toContain(
			"5 units of the token at 0x777"
		);
	});

	it("refuses an approval above the amount spent, which would let a contract take more later", () => {
		const message = refusal([
			approval(USDC.address, ME, 2n ** 256n - 1n),
			transfer(USDC.address, ME, ROUTER, usdc("100")),
			transfer(STRK.address, POOL, ME, strk("1000")),
		]);
		expect(message).toContain("a contract would be allowed to take");
	});

	it("refuses a swap that would deliver less than its minimum", () => {
		const message = refusal([
			transfer(USDC.address, ME, ROUTER, usdc("100")),
			transfer(STRK.address, POOL, ME, strk("1")),
		]);
		expect(message).toContain("only 1 STRK would arrive (expected at least 990 STRK)");
	});

	it("sees transfers of contracts that put a component's selector before the event's", () => {
		const nested = transfer("0x777", ME, "0x666", 5n);
		nested.keys.unshift(hash.getSelectorFromName("ERC20Event"));
		expect(refusal([nested], { spends: [] })).toContain("5 units of the token at 0x777");
	});

	it("refuses to let anyone else take the user's NFTs", () => {
		const one = {
			contract: "0x999",
			keys: [APPROVAL, ME, "0x666", "0x7", "0x0"],
			data: [],
		};
		const all = {
			contract: "0x998",
			keys: [hash.getSelectorFromName("ApprovalForAll"), ME, "0x666"],
			data: ["0x1"],
		};
		const message = refusal([one, all], { spends: [] });
		expect(message).toContain("someone would be allowed to take your NFTs of 0x999");
		expect(message).toContain("someone would be allowed to take your NFTs of 0x998");
		expect(refusal([{ ...all, data: ["0x0"] }], { spends: [] })).toBe("");
	});

	it("refuses an NFT leaving the wallet unless it is given back on purpose", () => {
		const nft = { contract: "0x999", keys: [TRANSFER, ME, "0x666", "0x7", "0x0"], data: [] };
		expect(refusal([nft], { spends: [] })).toContain("an NFT of 0x999 would leave your wallet");
		expect(refusal([nft], { spends: [], burns: [{ address: "0x0999" as never }] })).toBe("");
	});

	it("limits share tokens to the amount given back", () => {
		const shares = "0x5a5a" as never;
		const redeem = { spends: [], burns: [{ address: shares, max: 50n }] };
		expect(refusal([transfer(shares, ME, "0x0", 50n)], redeem)).toBe("");
		expect(refusal([transfer(shares, ME, "0x666", 51n)], redeem)).toContain(
			"51 units of the token at 0x5a5a would leave your wallet"
		);
	});

	it("nets a token that one operation of a batch delivers and the next one spends", () => {
		// Withdraw 200 USDC from a pool, then sell 150 of them.
		const batch = {
			spends: [{ token: USDC, amount: Amount.parse("150", USDC) }],
			receives: [{ token: USDC, amount: Amount.parse("200", USDC) }],
		};
		const events = (sold: string) => [
			transfer(USDC.address, POOL, ME, usdc("200")),
			transfer(USDC.address, ME, ROUTER, usdc(sold)),
		];
		expect(refusal(events("150"), batch)).toBe("");
		expect(refusal(events("150.5"), batch)).toContain("only 49.5 USDC would arrive");
	});

	it("lets a token pass from one position into another, but not out of the wallet", () => {
		// Withdraw 50 USDC of supplied collateral and post it for a loan.
		const move = { spends: [], passes: [{ token: USDC, amount: Amount.parse("50", USDC) }] };
		const events = (withdrawn: string) => [
			transfer(USDC.address, POOL, ME, usdc(withdrawn)),
			approval(USDC.address, ME, usdc("50")),
			transfer(USDC.address, ME, POOL, usdc("50")),
		];
		expect(refusal(events("50"), move)).toBe("");
		expect(refusal(events("20"), move)).toContain("30 USDC would leave your wallet");
		expect(refusal([approval(USDC.address, ME, usdc("51"))], move)).toContain(
			"expected at most 50 USDC"
		);
	});

	it("ignores what other accounts in the same transaction do", () => {
		expect(
			refusal(
				[
					transfer(ETH.address, "0x456", "0x789", 10n ** 20n),
					approval(ETH.address, "0x456", 10n ** 20n),
				],
				{ spends: [] }
			)
		).toBe("");
	});
});

describe("balanceChanges", () => {
	it("nets transfers in both directions and lists what is paid first", () => {
		const effects = readEffects(
			[
				transfer(STRK.address, POOL, ME, strk("1000")),
				transfer(USDC.address, ME, ROUTER, usdc("100")),
				transfer(USDC.address, ROUTER, ME, usdc("0.5")),
				transfer(ETH.address, ME, ROUTER, 7n),
				transfer(ETH.address, ROUTER, ME, 7n),
				// Vault shares that arrive or are given back are noise. An unknown token that
				// leaves for any other reason is not.
				transfer("0x777", "0x0", ME, 5n),
				transfer("0x778", ME, ROUTER, 6n),
				transfer(VTOKEN, ME, "0x0", 7n),
			],
			ME
		);
		const operation = { burns: [{ address: VTOKEN }] };
		expect(balanceChanges(effects, operation, ChainId.MAINNET)).toEqual([
			{ amount: "-99.5", token: "USDC" },
			{ amount: "-6", token: "0x778" },
			{ amount: "+1000", token: "STRK" },
		]);
	});
});
