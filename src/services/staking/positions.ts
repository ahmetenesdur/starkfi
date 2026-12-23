import { Amount, type Address, type Token } from "starkzap";
import { StarkfiError } from "../../lib/errors.js";
import { resolveToken } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import { readMember, readStaker, type PoolMember } from "./contracts.js";
import {
	exitedPools,
	exitedValidators,
	findStakePool,
	listPools,
	openPools,
	type PoolTarget,
	type StakingPool,
} from "./pools.js";
import { knownValidators } from "./validators.js";

export interface StakePosition {
	/** Name, or the staker address of a validator StarkFi does not know by name. */
	validator: string;
	pool: Address;
	token: Token;
	staked: Amount;
	/** In `rewardToken`, which differs from `token` in the BTC pools. */
	rewards: Amount;
	/** Always STRK. */
	rewardToken: Token;
	/** Account the rewards are paid to; the staker can choose another one. */
	rewardAddress: Address;
	/** Requested back, and paid out by the exit step once `unpoolTime` has passed. */
	unpooling: Amount;
	unpoolTime: Date | null;
	commissionPercent: number;
	/** False when the validator has left staking: the stake earns nothing any more. */
	validatorActive: boolean;
}

export interface StakePositions {
	positions: StakePosition[];
	/** Validators and pools that could not be checked. They may hold stake. */
	unavailable: string[];
}

export function toPosition(
	{ chainId }: WalletContext,
	pool: StakingPool,
	member: PoolMember
): StakePosition {
	const rewardToken = resolveToken("STRK", chainId);
	return {
		validator: pool.validator.name,
		pool: pool.address,
		token: pool.token,
		staked: Amount.fromRaw(member.staked, pool.token),
		rewards: Amount.fromRaw(member.rewards, rewardToken),
		rewardToken,
		rewardAddress: member.rewardAddress,
		unpooling: Amount.fromRaw(member.unpooling, pool.token),
		unpoolTime: member.unpoolTime,
		commissionPercent: member.commissionPercent,
		validatorActive: pool.open,
	};
}

/** One pool and the account's position in it; null when the account never staked there. */
export async function getPoolInfo(
	ctx: WalletContext,
	target: PoolTarget
): Promise<{ pool: StakingPool; position: StakePosition | null }> {
	const pool = await findStakePool(ctx, target);
	const member = await readMember(ctx, pool.address);
	return { pool, position: member && toPosition(ctx, pool, member) };
}

/**
 * The account's stake in every pool of the validators StarkFi knows, or of one
 * validator. Two rounds of reads: the pools of each validator, then the account's
 * membership of each pool.
 */
export async function getStakePositions(
	ctx: WalletContext,
	{ validator }: { validator?: string } = {}
): Promise<StakePositions> {
	const unavailable: string[] = [];
	const pools = validator
		? (await listPools(ctx, validator)).pools
		: await findAllPools(ctx, unavailable);

	const members = await Promise.all(
		pools.map((pool) =>
			attempt(readMember(ctx, pool.address), () =>
				unavailable.push(`${pool.validator.name} ${pool.token.symbol} pool`)
			)
		)
	);
	const positions = pools.flatMap((pool, index) => {
		const member = members[index];
		// Members that took everything out stay on record with zeros.
		return member && (member.staked || member.rewards || member.unpooling)
			? [toPosition(ctx, pool, member)]
			: [];
	});
	return { positions, unavailable };
}

async function findAllPools(ctx: WalletContext, unavailable: string[]): Promise<StakingPool[]> {
	const known = knownValidators(ctx.network);
	const names = new Set(known.map(({ stakerAddress }) => BigInt(stakerAddress)));
	const unnamed = exitedValidators(ctx).filter((v) => !names.has(BigInt(v.stakerAddress)));

	// Awaited as a whole: the reads of the next round then share a request too.
	const stakers = await Promise.all(
		known.map((validator) =>
			attempt(readStaker(ctx, validator.stakerAddress), () =>
				unavailable.push(validator.name)
			)
		)
	);
	const pools = await Promise.all(
		known.map(async (validator, index) => {
			const staker = stakers[index];
			if (staker === undefined) return [];
			if (staker) {
				return attempt(openPools(ctx, validator, staker), () =>
					unavailable.push(validator.name)
				);
			}
			const left = exitedPools(ctx, validator);
			// It left after the record was made, so the addresses of its pools are not known.
			if (!left) unavailable.push(`${validator.name} (has left staking)`);
			return left;
		})
	);
	return [...pools, ...unnamed.map((v) => exitedPools(ctx, v))].flatMap((found) => found ?? []);
}

/** An unreachable node fails every read and is an error; one faulty contract must not be. */
async function attempt<T>(read: Promise<T>, onFailure: () => void): Promise<T | undefined> {
	try {
		return await read;
	} catch (error) {
		if (error instanceof StarkfiError) throw error;
		onFailure();
		return undefined;
	}
}
