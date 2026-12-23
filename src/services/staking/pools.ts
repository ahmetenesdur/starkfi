import { Amount, fromAddress, type Address, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseAddress, sameAddress } from "../../lib/validation.js";
import { resolveToken } from "../tokens/tokens.js";
import { readToken } from "../tokens/unlisted.js";
import type { WalletContext } from "../wallet/context.js";
import { readPool, readStaker, readStakingParameters, type StakerPools } from "./contracts.js";
import { EXITED_VALIDATORS } from "./exited-validators.js";
import { findValidator, type Validator } from "./validators.js";

export interface StakingPool {
	address: Address;
	validator: Validator;
	token: Token;
	/** All stake in the pool; null once the validator has left. */
	delegated: Amount | null;
	/** Share of the rewards the validator keeps; null once it has left. */
	commissionPercent: number | null;
	/** False once the validator has left staking: funds can only be taken out. */
	open: boolean;
}

/** How a user names a pool: by address, or by validator and token. */
export interface PoolTarget {
	pool?: string;
	validator?: string;
	token?: string;
}

const EXITED = new Map(
	Object.entries(EXITED_VALIDATORS).map(([staker, pools]) => [BigInt(staker), pools])
);

/** Pools a validator left behind, or null when StarkFi has no record of it leaving. */
export function exitedPools(ctx: WalletContext, validator: Validator): StakingPool[] | null {
	const pools = ctx.chainId.isMainnet() ? EXITED.get(BigInt(validator.stakerAddress)) : undefined;
	if (!pools) return null;
	return Object.entries(pools).map(([symbol, address]) => ({
		address: fromAddress(address),
		validator,
		token: resolveToken(symbol, ctx.chainId),
		delegated: null,
		commissionPercent: null,
		open: false,
	}));
}

/** Every validator on record as having left, named by its address. */
export function exitedValidators(ctx: WalletContext): Validator[] {
	if (!ctx.chainId.isMainnet()) return [];
	return Object.keys(EXITED_VALIDATORS).map((staker) => {
		const stakerAddress = fromAddress(staker);
		return { name: stakerAddress, stakerAddress };
	});
}

export function openPools(
	ctx: WalletContext,
	validator: Validator,
	{ pools, commissionPercent }: StakerPools
): Promise<StakingPool[]> {
	return Promise.all(
		pools.map(async ({ address, token: tokenAddress, delegated }) => {
			const token = await readToken(ctx, tokenAddress);
			return {
				address,
				validator,
				token,
				delegated: Amount.fromRaw(delegated, token),
				commissionPercent,
				open: true,
			};
		})
	);
}

export async function listPools(
	ctx: WalletContext,
	query: string
): Promise<{ validator: Validator; pools: StakingPool[] }> {
	const validator = findValidator(query, ctx.network);
	const staker = await readStaker(ctx, validator.stakerAddress);
	const pools = staker ? await openPools(ctx, validator, staker) : exitedPools(ctx, validator);
	if (!pools) {
		throw new StarkfiError(
			ErrorCode.VALIDATOR_NOT_FOUND,
			validator.name === validator.stakerAddress
				? `No validator stakes from ${validator.stakerAddress}.`
				: `${validator.name} has left staking. If you have funds in its pool, name the pool by its address.`
		);
	}
	return { validator, pools };
}

/** Finds the pool the user means and makes sure it is one of the staking contract's. */
export async function findStakePool(
	ctx: WalletContext,
	{ pool: address, validator: query, token }: PoolTarget
): Promise<StakingPool> {
	if (address === undefined) {
		if (query === undefined) {
			throw new StarkfiError(
				ErrorCode.INVALID_INPUT,
				"Name a validator, or a pool by its address."
			);
		}
		const { validator, pools } = await listPools(ctx, query);
		const symbol = token ?? "STRK";
		const pool = pools.find((candidate) => isToken(candidate.token, symbol));
		if (pool) return pool;
		const offered = pools.map((candidate) => candidate.token.symbol).join(", ");
		throw new StarkfiError(
			ErrorCode.POOL_NOT_FOUND,
			`${validator.name} has no pool for ${symbol}. ${offered ? `It has pools for ${offered}.` : "It has no pools."}`
		);
	}

	const validator = query === undefined ? null : findValidator(query, ctx.network);
	const pool = await verifyPool(ctx, parseAddress(address, "pool address"));
	if (validator && !sameAddress(validator.stakerAddress, pool.validator.stakerAddress)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`The pool ${pool.address} belongs to ${pool.validator.name}, not to ${validator.name}.`
		);
	}
	if (token !== undefined && !isToken(pool.token, token)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`The pool ${pool.address} takes ${pool.token.symbol}, not ${token}.`,
			{ poolToken: pool.token.symbol }
		);
	}
	return pool;
}

/**
 * Staking approves tokens to the pool, so an address is only accepted when the staking
 * contract itself lists it for the validator it names. What the pool says is no proof.
 */
async function verifyPool(ctx: WalletContext, address: Address): Promise<StakingPool> {
	const refuse = () =>
		new StarkfiError(
			ErrorCode.POOL_NOT_FOUND,
			`${address} is not a delegation pool of Starknet's staking contract. 'starkfi pools <validator>' lists the pools of a validator.`
		);

	const claimed = await readPool(ctx, address);
	if (!claimed) throw refuse();
	const validator = findValidator(claimed.staker, ctx.network);

	if (claimed.stakerRemoved) {
		const known = exitedPools(ctx, validator)?.some((pool) =>
			sameAddress(pool.address, address)
		);
		if (!known) {
			// The staking contract no longer lists it. In its own pool code only the staking
			// contract can mark the validator as removed, so that code is proof enough.
			const [{ poolClassHash }, classHash] = await Promise.all([
				readStakingParameters(ctx),
				ctx.wallet.getProvider().getClassHashAt(address),
			]);
			if (!sameAddress(poolClassHash, classHash)) throw refuse();
		}
		return {
			address,
			validator,
			token: await readToken(ctx, claimed.token),
			delegated: null,
			commissionPercent: null,
			open: false,
		};
	}

	const staker = await readStaker(ctx, claimed.staker);
	const pools = staker ? await openPools(ctx, validator, staker) : [];
	const pool = pools.find((candidate) => sameAddress(candidate.address, address));
	if (!pool) throw refuse();
	return pool;
}

/** By symbol or address. Not every pool token is in StarkFi's token list. */
function isToken(token: Token, query: string): boolean {
	const wanted = query.trim().toLowerCase();
	return /^0x[0-9a-f]+$/.test(wanted)
		? sameAddress(token.address, wanted)
		: token.symbol.toLowerCase() === wanted;
}
