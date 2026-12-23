import { RpcError } from "starknet";
import { fromAddress, getStakingPreset, type Address } from "starkzap";
import { explainError } from "../../lib/explain-error.js";
import { callView } from "../rpc/view.js";
import type { WalletContext } from "../wallet/context.js";

/**
 * Views of the staking contract and its delegation pools, one call each. Starkzap's
 * pool object costs four calls in sequence before the first answer, and it counts
 * rewards in the pool's token, although every pool pays them in STRK.
 */

export interface StakerPools {
	/** null when the validator has not opened a pool. */
	commissionPercent: number | null;
	pools: { address: Address; token: Address; delegated: bigint }[];
}

export interface PoolParameters {
	staker: Address;
	/** The validator has left staking. */
	stakerRemoved: boolean;
	token: Address;
	commissionPercent: number;
}

export interface PoolMember {
	rewardAddress: Address;
	staked: bigint;
	/** STRK base units, whatever the pool's token is. */
	rewards: bigint;
	commissionPercent: number;
	unpooling: bigint;
	unpoolTime: Date | null;
}

export function stakingContract(chainId: WalletContext["chainId"]): Address {
	return getStakingPreset(chainId).contract;
}

/** The validator's pools, or null when nobody stakes from this address (any more). */
export async function readStaker(ctx: WalletContext, staker: Address): Promise<StakerPools | null> {
	let next: () => bigint;
	try {
		({ felt: next } = await callView(ctx, stakingContract(ctx.chainId), "staker_pool_info", [
			staker,
		]));
	} catch (error) {
		if (explainError(error).includes("Staker does not exist")) return null;
		throw error;
	}
	const commissionPercent = isSome(next) ? Number(next()) / 100 : null;
	const pools = Array.from({ length: Number(next()) }, () => ({
		address: toAddress(next()),
		token: toAddress(next()),
		delegated: next(),
	}));
	return { commissionPercent, pools };
}

/** The settings of a delegation pool, or null when the contract is not one. */
export async function readPool(ctx: WalletContext, pool: Address): Promise<PoolParameters | null> {
	let next: () => bigint;
	try {
		({ felt: next } = await callView(ctx, pool, "contract_parameters_v1"));
	} catch (error) {
		// No contract at the address, or none with this function.
		if (
			error instanceof RpcError &&
			(error.isType("CONTRACT_NOT_FOUND") || error.isType("ENTRYPOINT_NOT_FOUND"))
		) {
			return null;
		}
		throw error;
	}
	const staker = next();
	const stakerRemoved = next() !== 0n;
	const contract = next();
	if (contract !== BigInt(stakingContract(ctx.chainId))) return null;
	return {
		staker: toAddress(staker),
		stakerRemoved,
		token: toAddress(next()),
		commissionPercent: Number(next()) / 100,
	};
}

/** An account's membership of a pool, or null when it never staked there. */
export async function readMember(
	ctx: WalletContext,
	pool: Address,
	account: Address = ctx.wallet.address
): Promise<PoolMember | null> {
	const { felt: next } = await callView(ctx, pool, "get_pool_member_info_v1", [account]);
	if (!isSome(next)) return null;
	return {
		rewardAddress: toAddress(next()),
		staked: next(),
		rewards: next(),
		commissionPercent: Number(next()) / 100,
		unpooling: next(),
		unpoolTime: isSome(next) ? new Date(Number(next()) * 1000) : null,
	};
}

export interface StakingParameters {
	/** Code the staking contract deploys its pools with. */
	poolClassHash: string;
	/** How long unstaked tokens stay locked. Governance can change it. */
	exitWaitSeconds: number;
}

export async function readStakingParameters(ctx: WalletContext): Promise<StakingParameters> {
	const { felt: next } = await callView(
		ctx,
		stakingContract(ctx.chainId),
		"contract_parameters_v1"
	);
	// Minimum stake, token and attestation contract.
	for (let field = 0; field < 3; field++) next();
	const poolClassHash = toHex(next());
	next(); // reward supplier
	return { poolClassHash, exitWaitSeconds: Number(next()) };
}

/** Cairo's Option::Some is variant 0. */
const isSome = (next: () => bigint): boolean => next() === 0n;
const toHex = (felt: bigint): string => `0x${felt.toString(16)}`;
const toAddress = (felt: bigint): Address => fromAddress(toHex(felt));
