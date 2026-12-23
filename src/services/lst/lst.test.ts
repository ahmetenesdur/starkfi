import { RpcError } from "starknet";
import { Amount, ChainId, fromAddress, type Call, type Token } from "starkzap";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { WalletContext } from "../wallet/context.js";
import {
	getLstPositions,
	getLstStats,
	prepareLstExit,
	prepareLstRedeem,
	prepareLstStake,
	resolveLst,
} from "./lst.js";
import { getLstWithdrawals, prepareLstClaim } from "./withdrawals.js";

const { asset: STRK, lst: XSTRK } = resolveLst("STRK", ChainId.MAINNET);
const ACCOUNT = fromAddress("0xacc");
const QUEUE = "0x99";
const UNIT = 10n ** 18n;

interface Request {
	owner: string;
	amount: bigint;
	ready: boolean;
}

let balances: Map<string, bigint>;
let requests: Map<number, Request>;
let newestRequest: number;
let ownerReads: number;

const contractError = (reason: string) =>
	new RpcError(
		{
			code: 40,
			message: "Contract error",
			data: { revert_error: `0x${Buffer.from(reason).toString("hex")} ('${reason}')` },
		},
		"starknet_call",
		{}
	);

/** One STRK is half an xSTRK. */
function read({ entrypoint, calldata }: Call): bigint[] {
	const [first = 0n] = (calldata as string[]).map(BigInt);
	const request = requests.get(Number(first));
	switch (entrypoint) {
		case "preview_deposit":
			return [first / 2n, 0n];
		case "convert_to_assets":
			return [first * 2n, 0n];
		case "get_config":
			return [1n, BigInt(QUEUE), 2n];
		case "get_queue_state":
			return [BigInt(newestRequest), 0n];
		case "balance_of":
			return [
				BigInt([...requests.values()].filter(({ owner }) => owner === ACCOUNT).length),
				0n,
			];
		case "owner_of":
			ownerReads++;
			if (!request) throw contractError("ERC721: invalid token ID");
			return [BigInt(request.owner)];
		case "get_request_info":
			return [request!.amount, 0n, 0n, 0n, 0n, 1_000n, 605_800n, 0n, 0n];
		case "claim_withdrawal":
			if (!request?.ready) throw contractError("Too early to claim");
			return [];
		default:
			throw new Error(`unexpected read ${entrypoint}`);
	}
}

function context(callContract: (call: Call) => bigint[] = read): WalletContext {
	const added: Call[] = [];
	const builder = {
		approve(token: Token, spender: string, amount: Amount) {
			added.push({
				contractAddress: token.address,
				entrypoint: "approve",
				calldata: [spender, `${amount.toBase()}`, "0"],
			});
			return builder;
		},
		add(...calls: Call[]) {
			added.push(...calls);
			return builder;
		},
		calls: async () => added,
	};
	return {
		chainId: ChainId.MAINNET,
		fees: { mode: "gasfree" },
		wallet: {
			address: ACCOUNT,
			tx: () => builder,
			balanceOf: async (token: Token) =>
				Amount.fromRaw(balances.get(token.symbol) ?? 0n, token),
			getProvider: () => ({
				callContract: async (call: Call) => callContract(call).map(String),
			}),
		},
	} as unknown as WalletContext;
}

beforeEach(() => {
	balances = new Map([
		["STRK", 100n * UNIT],
		["xSTRK", 5n * UNIT],
	]);
	requests = new Map();
	newestRequest = 0;
	ownerReads = 0;
});

describe("LST stake", () => {
	it("approves and spends exactly the staked amount", async () => {
		const { spends, receives, builder } = await prepareLstStake(context(), { amount: "10" });
		expect(spends).toEqual([{ token: STRK, amount: Amount.parse("10", STRK) }]);
		expect(receives?.[0]?.amount.toUnit()).toBe("4.995");
		expect(await builder.calls()).toEqual([
			{
				contractAddress: STRK.address,
				entrypoint: "approve",
				calldata: [XSTRK.address, `${10n * UNIT}`, "0"],
			},
			{
				contractAddress: XSTRK.address,
				entrypoint: "deposit",
				calldata: [`${10n * UNIT}`, "0", ACCOUNT],
			},
		]);
	});
});

describe("LST redeem", () => {
	it("burns shares, spends nothing, and does not promise the asset in this transaction", async () => {
		const operation = await prepareLstRedeem(context(), { amount: "3" });
		expect(operation.spends).toEqual([]);
		expect(operation.receives).toBeUndefined();
		expect(operation.burns).toEqual([{ address: XSTRK.address, max: 3n * UNIT }]);
		expect(operation.details).toEqual({ amount: "3 xSTRK", expected: "6 STRK" });
		expect(operation.note).toMatch(/does not arrive in this transaction/);
	});

	it("checks the amount against the shares, not against the asset", async () => {
		await expect(prepareLstRedeem(context(), { amount: "6" })).rejects.toThrow(
			"Not enough xSTRK: 6 xSTRK needed, 5 xSTRK available."
		);
	});

	it("exits with every share, and fails when there are none", async () => {
		const { burns } = await prepareLstExit(context(), {});
		expect(burns).toMatchObject([{ max: 5n * UNIT }]);
		await expect(prepareLstExit(context(), { asset: "WBTC" })).rejects.toThrow(
			/holds no xWBTC/
		);
	});
});

describe("LST reads", () => {
	it("values shares in the underlying asset", async () => {
		const positions = await getLstPositions(context());
		expect(positions).toHaveLength(1);
		expect(positions[0]?.shares.toUnit()).toBe("5");
		expect(positions[0]?.value.toUnit()).toBe("10");
	});

	it("fails instead of reporting no position when the chain does not answer", async () => {
		const ctx = context(() => {
			throw new StarkfiError(ErrorCode.NETWORK_ERROR, "RPC unavailable");
		});
		await expect(getLstPositions(ctx)).rejects.toThrow("RPC unavailable");
	});

	it("names assets that Endur's figures do not cover", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json([
				{
					assetAddress: STRK.address,
					apy: 0.0613,
					tvlUsd: 5.5,
					tvlAsset: 7,
					exchangeRate: 1.2,
					isStakingDisabled: false,
				},
			])
		);
		const { stats, unavailable } = await getLstStats({ chainId: ChainId.MAINNET });
		expect(stats).toMatchObject([{ apyPercent: 6.13, open: true }]);
		expect(unavailable).toEqual(["WBTC", "tBTC", "LBTC", "SolvBTC", "strkBTC"]);
	});
});

describe("LST withdrawals", () => {
	const mine = (amount: bigint, ready: boolean): Request => ({ owner: ACCOUNT, amount, ready });

	it("finds the account's requests, however old, and reports which can be claimed", async () => {
		newestRequest = 400;
		requests.set(398, mine(2n * UNIT, false));
		requests.set(397, { owner: "0xbad", amount: UNIT, ready: true });
		requests.set(12, mine(UNIT, true));
		const open = await getLstWithdrawals(context(), "STRK");
		expect(open.map(({ requestId, claimable }) => [requestId, claimable])).toEqual([
			[398n, false],
			[12n, true],
		]);
		expect(open[0]?.claimableBy).toEqual(new Date(605_800_000));
	});

	it("does not search the queue of an account without requests", async () => {
		newestRequest = 30_000;
		expect(await getLstWithdrawals(context(), "STRK")).toEqual([]);
		expect(ownerReads).toBe(0);
	});

	it("claims every ready request, and expects the full amount", async () => {
		newestRequest = 3;
		requests = new Map([
			[1, mine(UNIT, true)],
			[2, mine(2n * UNIT, true)],
			[3, mine(4n * UNIT, false)],
		]);
		const { receives, burns, builder } = await prepareLstClaim(context(), {});
		expect(receives?.[0]?.amount.toUnit()).toBe("3");
		expect(burns).toEqual([{ address: fromAddress(QUEUE) }]);
		expect((await builder.calls()).map(({ calldata }) => calldata)).toEqual([["2"], ["1"]]);
	});

	it("explains why a request cannot be claimed", async () => {
		newestRequest = 2;
		requests = new Map([
			[1, { owner: "0xbad", amount: UNIT, ready: true }],
			[2, mine(UNIT, false)],
		]);
		const claim = (requestId?: string) => prepareLstClaim(context(), { requestId });
		await expect(claim("1")).rejects.toThrow(/another account/);
		await expect(claim("7")).rejects.toThrow(/paid out already/);
		await expect(claim("2")).rejects.toMatchObject({ code: "EXIT_NOT_READY" });
		await expect(claim()).rejects.toThrow(/claimable by 1970-01-08/);
	});
});
