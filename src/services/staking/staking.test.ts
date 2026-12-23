import { RpcError } from "starknet";
import { Amount, ChainId, fromAddress, getStakingPreset, type Call, type Token } from "starkzap";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { resolveToken } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import {
	prepareClaimRewards,
	prepareCompoundRewards,
	prepareStake,
	prepareUnstake,
} from "./operations.js";
import { findStakePool } from "./pools.js";
import { getStakePositions } from "./positions.js";
import { findValidator, knownValidators } from "./validators.js";

const NOW = new Date("2026-06-01T12:00:00Z");
const DAY = 86_400;
const STAKING = getStakingPreset(ChainId.MAINNET).contract;
const ACCOUNT = fromAddress("0xacc");
const OTHER = fromAddress("0x07e");
const KARNOT = findValidator("karnot", "mainnet").stakerAddress;
const AVNU = findValidator("avnu", "mainnet").stakerAddress;
const NANSEN = findValidator("nansen", "mainnet").stakerAddress;
const NANSEN_POOL = fromAddress(
	"0x3bd73e92891c26838a68379966fb0f23837aed7369d620f0fcc5d36ac44bd60"
);
const STRK = resolveToken("STRK");
const WBTC = resolveToken("WBTC");
const STRK_POOL = fromAddress("0x501");
const WBTC_POOL = fromAddress("0x502");

type Reply = (bigint | number | string)[] | Error;

const failure = (code: number, message: string, data?: unknown) =>
	new RpcError({ code, message, data } as never, "starknet_call", {});
const NO_ENTRYPOINT = failure(21, "Requested entry point does not exist in the contract");
/** Both forms public nodes answer with: a decoded message, and bare felts. */
const NO_STAKER = failure(40, "Contract error", {
	revert_error: { contract_address: STAKING, error: '"Staker does not exist"' },
});
const NO_STAKER_FELTS = failure(40, "Contract error", {
	revert_error: `0x46a6158a16a947e5916b2a2ca68501a45e93d7110e81aa2d6438b1c57c879a3, 0x0, 0x5374616b657220646f6573206e6f74206578697374, 0x15`,
});

const poolOf = (staker: string, token: Token, removed = 0): Reply => [
	staker,
	removed,
	STAKING,
	token.address,
	500,
];

function member(
	fields: {
		staked?: bigint;
		rewards?: bigint;
		unpooling?: bigint;
		readyAt?: number;
		rewardAddress?: string;
	} = {}
): Reply {
	const { staked = 0n, rewards = 0n, unpooling = 0n, readyAt, rewardAddress = ACCOUNT } = fields;
	const time = readyAt === undefined ? [1] : [0, readyAt];
	return [0, rewardAddress, staked, rewards, 500, unpooling, ...time];
}

/** A mainnet account in front of a chain where only the given views answer. */
function account(replies: Record<string, Reply>) {
	const chain: Record<string, Reply> = {
		[`${STAKING}.contract_parameters_v1`]: [1, STRK.address, 2, "0xc1a55", 3, 7 * DAY],
		[`${STAKING}.staker_pool_info(${KARNOT})`]: [
			...[0, 500, 2],
			...[STRK_POOL, STRK.address, 10n ** 24n],
			...[WBTC_POOL, WBTC.address, 10n ** 9n],
		],
		[`${STRK_POOL}.contract_parameters_v1`]: poolOf(KARNOT, STRK),
		[`${WBTC_POOL}.contract_parameters_v1`]: poolOf(KARNOT, WBTC),
		...replies,
	};
	const calls: Call[] = [];
	const builder = {
		approve(token: Token, spender: string, amount: Amount) {
			calls.push({
				contractAddress: token.address,
				entrypoint: "approve",
				calldata: [spender, amount.toBase()],
			});
			return builder;
		},
		add(...added: Call[]) {
			calls.push(...added);
			return builder;
		},
	};
	const callContract = async (call: {
		contractAddress: string;
		entrypoint: string;
		calldata: string[];
	}) => {
		const name = `${call.contractAddress}.${call.entrypoint}`;
		const reply =
			chain[`${name}(${call.calldata.join()})`] ??
			chain[name] ??
			(call.entrypoint === "staker_pool_info"
				? NO_STAKER
				: call.entrypoint === "get_pool_member_info_v1"
					? [1]
					: NO_ENTRYPOINT);
		if (reply instanceof Error) throw reply;
		return reply.map((felt) => `0x${BigInt(felt).toString(16)}`);
	};
	const ctx = {
		network: "mainnet",
		chainId: ChainId.MAINNET,
		fees: { mode: "gasfree" },
		wallet: {
			address: ACCOUNT,
			tx: () => builder,
			balanceOf: async (token: Token) => Amount.parse("1000", token),
			getProvider: () => ({ callContract, getClassHashAt: async () => "0xbad" }),
		},
	} as unknown as WalletContext;
	return { ctx, calls };
}

const failsWith = (code: ErrorCode, message?: RegExp) =>
	expect.objectContaining({
		code,
		...(message ? { message: expect.stringMatching(message) } : {}),
	});

beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("findValidator", () => {
	const find = (query: string) => findValidator(query, "mainnet").name;

	it("matches a name in any letter case", () => {
		expect(find(" KARNOT ")).toBe("Karnot");
	});

	it("accepts a part of the name that fits one validator", () => {
		expect(find("argent")).toBe("Ready (prev. Argent)");
	});

	it("refuses to choose between several matches and lists them", () => {
		const query = "stake";
		const names = knownValidators("mainnet")
			.map(({ name }) => name)
			.filter((name) => name.toLowerCase().includes(query));
		expect(names.length).toBeGreaterThan(1);
		try {
			find(query);
			expect.unreachable();
		} catch (error) {
			expect(error).toMatchObject({
				code: ErrorCode.VALIDATOR_NOT_FOUND,
				details: { matches: names },
			});
		}
	});

	it("does not match everything for an empty query", () => {
		expect(() => find(" ")).toThrow(failsWith(ErrorCode.VALIDATOR_NOT_FOUND));
	});

	it("finds a staker address however it is padded, and accepts unknown ones", () => {
		expect(find(`0x${BigInt(KARNOT).toString(16)}`)).toBe("Karnot");
		expect(findValidator("0x99", "mainnet").stakerAddress).toBe(fromAddress("0x99"));
	});
});

describe("choosing the pool", () => {
	it("refuses to stake STRK, named or by default, in a BTC pool", async () => {
		const { ctx } = account({});
		for (const token of ["STRK", undefined]) {
			await expect(
				prepareStake(ctx, { amount: "10", pool: WBTC_POOL, token })
			).rejects.toEqual(failsWith(ErrorCode.INVALID_INPUT, /takes WBTC, not STRK/));
		}
	});

	it("refuses contracts that are not pools", async () => {
		const { ctx } = account({});
		await expect(prepareStake(ctx, { amount: "10", pool: OTHER })).rejects.toEqual(
			failsWith(ErrorCode.POOL_NOT_FOUND)
		);
	});

	it("refuses an impostor that claims a real validator and staking contract", async () => {
		const active = account({ [`${OTHER}.contract_parameters_v1`]: poolOf(KARNOT, STRK) });
		await expect(prepareStake(active.ctx, { amount: "10", pool: OTHER })).rejects.toEqual(
			failsWith(ErrorCode.POOL_NOT_FOUND)
		);
		// The staking contract cannot vouch for pools of validators that left.
		const removed = account({ [`${OTHER}.contract_parameters_v1`]: poolOf(NANSEN, STRK, 1) });
		await expect(prepareClaimRewards(removed.ctx, { pool: OTHER })).rejects.toEqual(
			failsWith(ErrorCode.POOL_NOT_FOUND)
		);
	});

	it("refuses a pool of another validator than the one named", async () => {
		const { ctx } = account({});
		await expect(findStakePool(ctx, { pool: STRK_POOL, validator: "avnu" })).rejects.toEqual(
			failsWith(ErrorCode.INVALID_INPUT, /belongs to Karnot, not to AVNU/)
		);
		await expect(
			findStakePool(ctx, { pool: STRK_POOL, validator: "karnot" })
		).resolves.toMatchObject({ address: STRK_POOL });
	});

	it("names the validator's tokens when it has no pool for the one asked", async () => {
		const { ctx } = account({});
		await expect(findStakePool(ctx, { validator: "karnot", token: "LBTC" })).rejects.toEqual(
			failsWith(ErrorCode.POOL_NOT_FOUND, /STRK, WBTC/)
		);
	});

	it("takes no new stake for a validator that has left", async () => {
		const { ctx } = account({});
		await expect(prepareStake(ctx, { amount: "10", validator: "nansen" })).rejects.toEqual(
			failsWith(ErrorCode.STAKING_FAILED, /left staking/)
		);
	});
});

describe("prepareStake", () => {
	it.each([
		["enters the pool the first time", undefined, "enter_delegation_pool"],
		["adds to an existing stake", member({ staked: 5n }), "add_to_delegation_pool"],
	])("%s", async (_, existing, entrypoint) => {
		const { ctx, calls } = account(
			existing ? { [`${STRK_POOL}.get_pool_member_info_v1`]: existing } : {}
		);
		const operation = await prepareStake(ctx, { amount: "10", validator: "karnot" });
		expect(operation.spends.map(({ amount }) => amount.toBase())).toEqual([10n ** 19n]);
		expect(calls).toEqual([
			{
				contractAddress: STRK.address,
				entrypoint: "approve",
				calldata: [STRK_POOL, 10n ** 19n],
			},
			{ contractAddress: STRK_POOL, entrypoint, calldata: [ACCOUNT, 10n ** 19n] },
		]);
	});

	it("adds to the pool that an earlier stake of the same batch enters", async () => {
		const { ctx, calls } = account({});
		const batch = { ...ctx, changed: new Set<string>() };
		for (const amount of ["10", "5"]) {
			await prepareStake(batch, { amount, validator: "karnot" });
		}
		expect(calls.map(({ entrypoint }) => entrypoint)).toEqual([
			"approve",
			"enter_delegation_pool",
			"approve",
			"add_to_delegation_pool",
		]);
	});
});

describe("prepareUnstake", () => {
	const now = NOW.getTime() / 1000;
	const withMember = (info: Reply) => account({ [`${STRK_POOL}.get_pool_member_info_v1`]: info });

	it("does not send the exit before the waiting period is over", async () => {
		const { ctx } = withMember(member({ unpooling: 10n ** 18n, readyAt: now + 60 }));
		await expect(prepareUnstake(ctx, { action: "exit", validator: "karnot" })).rejects.toEqual(
			failsWith(ErrorCode.EXIT_NOT_READY, /1 STRK .* 2026-06-01T12:01:00/)
		);
	});

	it("does not send an exit when nothing was requested", async () => {
		const { ctx } = withMember(member({ staked: 10n ** 18n }));
		await expect(prepareUnstake(ctx, { action: "exit", validator: "karnot" })).rejects.toEqual(
			failsWith(ErrorCode.EXIT_NOT_READY)
		);
	});

	it("requires the exit to deliver what was requested", async () => {
		const { ctx } = withMember(member({ staked: 7n, unpooling: 10n ** 18n, readyAt: now }));
		const { receives, spends } = await prepareUnstake(ctx, {
			action: "exit",
			validator: "karnot",
		});
		expect(spends).toEqual([]);
		expect(receives?.map(({ token, amount }) => [token.symbol, amount.toBase()])).toEqual([
			["STRK", 10n ** 18n],
		]);
	});

	it("counts the amount in the pool's token when only the pool is named", async () => {
		const { ctx, calls } = account({
			[`${WBTC_POOL}.get_pool_member_info_v1`]: member({ staked: 200_000_000n }),
		});
		await prepareUnstake(ctx, { action: "intent", pool: WBTC_POOL, amount: "0.5" });
		expect(calls[0]?.calldata).toEqual([50_000_000n]);
	});

	it("refuses more than the stake", async () => {
		const { ctx } = withMember(member({ staked: 10n ** 18n }));
		await expect(
			prepareUnstake(ctx, { action: "intent", validator: "karnot", amount: "1.5" })
		).rejects.toEqual(failsWith(ErrorCode.INSUFFICIENT_BALANCE));
	});

	it("does not replace a request that is already waiting", async () => {
		const { ctx } = withMember(
			member({ staked: 10n ** 18n, unpooling: 10n ** 18n, readyAt: now + DAY })
		);
		await expect(
			prepareUnstake(ctx, { action: "intent", validator: "karnot", amount: "1" })
		).rejects.toEqual(failsWith(ErrorCode.STAKING_FAILED, /start its waiting period again/));
	});
});

describe("rewards", () => {
	const rewards = 3n * 10n ** 18n;

	it("compounds exactly what is claimed, without counting it as spending", async () => {
		const { ctx, calls } = account({
			[`${STRK_POOL}.get_pool_member_info_v1`]: member({ staked: 10n ** 20n, rewards }),
		});
		const { spends, passes } = await prepareCompoundRewards(ctx, { validator: "karnot" });
		expect(spends).toEqual([]);
		expect(passes?.map(({ token, amount }) => [token.symbol, amount.toBase()])).toEqual([
			["STRK", rewards],
		]);
		expect(calls.map(({ entrypoint }) => entrypoint)).toEqual([
			"claim_rewards",
			"approve",
			"add_to_delegation_pool",
		]);
		expect(calls[1]?.calldata).toEqual([STRK_POOL, rewards]);
		expect(calls[2]?.calldata).toEqual([ACCOUNT, rewards]);
	});

	it("claims STRK from a BTC pool, and does not compound there", async () => {
		const { ctx } = account({
			[`${WBTC_POOL}.get_pool_member_info_v1`]: member({ staked: 10n ** 8n, rewards }),
		});
		const { receives } = await prepareClaimRewards(ctx, { pool: WBTC_POOL });
		expect(receives?.map(({ token, amount }) => [token.symbol, amount.toUnit()])).toEqual([
			["STRK", "3"],
		]);
		await expect(prepareCompoundRewards(ctx, { pool: WBTC_POOL })).rejects.toEqual(
			failsWith(ErrorCode.STAKING_FAILED, /paid in STRK/)
		);
	});

	it("treats rewards paid to another account as going there", async () => {
		const { ctx } = account({
			[`${STRK_POOL}.get_pool_member_info_v1`]: member({
				staked: 10n ** 20n,
				rewards,
				rewardAddress: OTHER,
			}),
		});
		const claim = await prepareClaimRewards(ctx, { validator: "karnot" });
		expect(claim.recipients).toEqual([OTHER]);
		expect(claim.receives).toBeUndefined();
		await expect(prepareCompoundRewards(ctx, { validator: "karnot" })).rejects.toEqual(
			failsWith(ErrorCode.STAKING_FAILED, /not to this account/)
		);
	});
});

describe("getStakePositions", () => {
	it("reports pools and validators that could not be read instead of hiding them", async () => {
		const { ctx } = account({
			[`${STAKING}.staker_pool_info(${AVNU})`]: failure(-32603, "Internal error"),
			[`${STRK_POOL}.get_pool_member_info_v1`]: failure(-32603, "Internal error"),
			[`${WBTC_POOL}.get_pool_member_info_v1`]: member({ staked: 10n ** 8n, rewards: 5n }),
		});
		const { positions, unavailable } = await getStakePositions(ctx);
		expect(positions).toHaveLength(1);
		expect(positions[0]).toMatchObject({ validator: "Karnot", pool: WBTC_POOL });
		expect(positions[0]?.staked.toUnit()).toBe("1");
		expect(positions[0]?.rewards.toBase()).toBe(5n);
		expect(positions[0]?.rewardToken.symbol).toBe("STRK");
		expect(unavailable).toEqual(expect.arrayContaining(["AVNU", "Karnot STRK pool"]));
	});

	it.each([
		["decoded", NO_STAKER],
		["felts", NO_STAKER_FELTS],
	])("finds stake left in the pool of a validator that has left (%s)", async (_, gone) => {
		const { ctx } = account({
			[`${STAKING}.staker_pool_info(${NANSEN})`]: gone,
			[`${NANSEN_POOL}.get_pool_member_info_v1`]: member({ staked: 10n ** 18n }),
		});
		const { positions } = await getStakePositions(ctx, { validator: "nansen" });
		expect(positions).toMatchObject([{ pool: NANSEN_POOL, validatorActive: false }]);
	});

	it("fails when the node is unreachable, rather than showing no stake", async () => {
		const { ctx } = account({
			[`${STAKING}.staker_pool_info(${KARNOT})`]: new StarkfiError(
				ErrorCode.NETWORK_ERROR,
				"unreachable"
			),
		});
		await expect(getStakePositions(ctx)).rejects.toEqual(failsWith(ErrorCode.NETWORK_ERROR));
	});

	it("leaves out memberships without funds", async () => {
		const { ctx } = account({ [`${STRK_POOL}.get_pool_member_info_v1`]: member() });
		const { positions } = await getStakePositions(ctx, { validator: "karnot" });
		expect(positions).toEqual([]);
	});
});
