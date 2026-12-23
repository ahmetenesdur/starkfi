import type { Amount } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseChoice, sameAddress } from "../../lib/validation.js";
import { isMax, parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { readMember, readStakingParameters } from "./contracts.js";
import { findStakePool, type PoolTarget, type StakingPool } from "./pools.js";
import { toPosition, type StakePosition } from "./positions.js";

export async function prepareStake(
	ctx: WalletContext,
	input: PoolTarget & { amount: string }
): Promise<Operation> {
	// The token is never taken from the pool: "stake 10" must not become 10 WBTC.
	const pool = await findStakePool(ctx, { ...input, token: input.token ?? "STRK" });
	if (!pool.open) throw hasLeft(pool);
	const { address, token } = pool;
	const [amount, member, { exitWaitSeconds }] = await Promise.all([
		parseSpend(ctx, input.amount, token),
		readMember(ctx, address),
		readStakingParameters(ctx),
	]);
	// In a batch, an earlier stake may be what enters the pool.
	const isMember = member !== null || ctx.changed?.has(address) === true;
	ctx.changed?.add(address);

	return {
		action: "stake",
		builder: ctx.wallet
			.tx()
			.approve(token, address, amount)
			.add({
				contractAddress: address,
				// The first argument is the reward address when entering, the member when adding.
				entrypoint: isMember ? "add_to_delegation_pool" : "enter_delegation_pool",
				calldata: [ctx.wallet.address, amount.toBase()],
			}),
		spends: [{ token, amount }],
		details: {
			amount: formatAmount(amount),
			...poolDetails(pool),
			commissionPercent: pool.commissionPercent,
		},
		done: "Stake confirmed",
		note: `Getting the stake back takes two steps, with a wait of ${formatWait(exitWaitSeconds)} between them.`,
	};
}

/**
 * The two steps of unstaking: "intent" takes an amount out of the stake and starts the
 * waiting period, "exit" pays it out afterwards.
 */
export async function prepareUnstake(
	ctx: WalletContext,
	input: PoolTarget & { action: string; amount?: string }
): Promise<Operation> {
	const step = parseChoice(input.action, ["intent", "exit"], "action");
	if (step === "intent" && input.amount === undefined) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			'Unstaking needs an amount, or "max" for the whole stake.'
		);
	}
	if (step === "exit" && input.amount !== undefined) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"The exit step takes no amount: it pays out everything that was requested."
		);
	}
	const { pool, position } = await findPosition(ctx, input);
	return input.amount === undefined
		? payOut(ctx, pool, position)
		: requestExit(ctx, pool, position, input.amount);
}

async function requestExit(
	ctx: WalletContext,
	pool: StakingPool,
	{ staked, unpooling, unpoolTime }: StakePosition,
	input: string
): Promise<Operation> {
	if (!unpooling.isZero()) {
		throw new StarkfiError(
			ErrorCode.STAKING_FAILED,
			`${formatAmount(unpooling)} are already on their way out of this pool${unpoolTime ? `, ready at ${unpoolTime.toISOString()}` : ""}. ` +
				(pool.open
					? "A new request would replace that one and start its waiting period again. "
					: "") +
				"Complete it with the exit step first.",
			{ unpooling: unpooling.toUnit(), readyAt: unpoolTime?.toISOString() }
		);
	}
	const wantsAll = isMax(input);
	const amount = wantsAll ? staked : parseAmount(input, pool.token);
	if (staked.isZero() || staked.lt(amount)) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			`Not enough stake: ${wantsAll ? "" : `${formatAmount(amount)} requested, `}${formatAmount(staked)} in this pool.`,
			{ token: pool.token.symbol, staked: staked.toUnit() }
		);
	}

	const wait = pool.open ? (await readStakingParameters(ctx)).exitWaitSeconds : 0;
	const readyAt = new Date(Date.now() + wait * 1000);
	return {
		action: "unstake-intent",
		builder: ctx.wallet.tx().add({
			contractAddress: pool.address,
			entrypoint: "exit_delegation_pool_intent",
			calldata: [amount.toBase()],
		}),
		spends: [],
		details: { amount: formatAmount(amount), ...poolDetails(pool) },
		done: "Unstaking started",
		note: pool.open
			? `The tokens are not in your wallet yet. They can be withdrawn after ${formatWait(wait)}, around ${readyAt.toISOString().slice(0, 16)}Z, with the exit step.`
			: `The tokens are not in your wallet yet. ${pool.validator.name} has left staking, so there is no waiting period: withdraw them now with the exit step.`,
	};
}

function payOut(
	ctx: WalletContext,
	pool: StakingPool,
	{ unpooling, unpoolTime }: StakePosition
): Operation {
	if (unpooling.isZero() || !unpoolTime) {
		throw new StarkfiError(
			ErrorCode.EXIT_NOT_READY,
			"Nothing is waiting to be withdrawn from this pool. Start with the intent step and an amount."
		);
	}
	if (Date.now() < unpoolTime.getTime()) {
		throw new StarkfiError(
			ErrorCode.EXIT_NOT_READY,
			`${formatAmount(unpooling)} cannot be withdrawn before ${unpoolTime.toISOString()}.`,
			{ unpooling: unpooling.toUnit(), readyAt: unpoolTime.toISOString() }
		);
	}
	return {
		action: "unstake-exit",
		builder: ctx.wallet.tx().add({
			contractAddress: pool.address,
			entrypoint: "exit_delegation_pool_action",
			calldata: [ctx.wallet.address],
		}),
		spends: [],
		receives: [{ token: pool.token, amount: unpooling }],
		details: { amount: formatAmount(unpooling), ...poolDetails(pool) },
		done: "Withdrawal confirmed",
	};
}

export async function prepareClaimRewards(
	ctx: WalletContext,
	target: PoolTarget
): Promise<Operation> {
	const { pool, position } = await findPosition(ctx, target);
	const { rewards, rewardToken, rewardAddress } = position;
	assertRewards(rewards);
	const own = sameAddress(rewardAddress, ctx.wallet.address);
	return {
		action: "claim-rewards",
		builder: ctx.wallet.tx().add(claimCall(ctx, pool)),
		spends: [],
		...(own
			? { receives: [{ token: rewardToken, amount: rewards }] }
			: { recipients: [rewardAddress] }),
		details: {
			amount: formatAmount(rewards),
			...poolDetails(pool),
			...(own ? {} : { rewardAddress }),
		},
		done: "Rewards claimed",
		...(own
			? {}
			: {
					note: `The rewards of this stake are paid to ${rewardAddress}, not to this account.`,
				}),
	};
}

/** Claims the rewards and adds them to the same stake. */
export async function prepareCompoundRewards(
	ctx: WalletContext,
	target: PoolTarget
): Promise<Operation> {
	const { pool, position } = await findPosition(ctx, target);
	const { rewards, rewardToken, rewardAddress } = position;
	if (!pool.open) throw hasLeft(pool);
	if (!sameAddress(pool.token.address, rewardToken.address)) {
		throw new StarkfiError(
			ErrorCode.STAKING_FAILED,
			`Rewards are paid in ${rewardToken.symbol}, which this ${pool.token.symbol} pool does not take. Claim them, then stake them in a ${rewardToken.symbol} pool.`
		);
	}
	if (!sameAddress(rewardAddress, ctx.wallet.address)) {
		throw new StarkfiError(
			ErrorCode.STAKING_FAILED,
			`The rewards of this stake are paid to ${rewardAddress}, not to this account, so this account cannot restake them.`,
			{ rewardAddress }
		);
	}
	assertRewards(rewards);
	return {
		action: "compound-rewards",
		builder: ctx.wallet
			.tx()
			.add(claimCall(ctx, pool))
			.approve(rewardToken, pool.address, rewards)
			.add({
				contractAddress: pool.address,
				entrypoint: "add_to_delegation_pool",
				calldata: [ctx.wallet.address, rewards.toBase()],
			}),
		spends: [],
		passes: [{ token: rewardToken, amount: rewards }],
		details: { amount: formatAmount(rewards), ...poolDetails(pool) },
		done: "Rewards restaked",
	};
}

async function findPosition(
	ctx: WalletContext,
	target: PoolTarget
): Promise<{ pool: StakingPool; position: StakePosition }> {
	const pool = await findStakePool(ctx, target);
	const member = await readMember(ctx, pool.address);
	if (!member) {
		throw new StarkfiError(
			ErrorCode.STAKING_FAILED,
			`This account has no stake in the ${pool.token.symbol} pool of ${pool.validator.name}.`
		);
	}
	return { pool, position: toPosition(ctx, pool, member) };
}

function assertRewards(rewards: Amount): void {
	if (rewards.isZero()) {
		throw new StarkfiError(ErrorCode.STAKING_FAILED, "This stake has no rewards to claim yet.");
	}
}

function claimCall(ctx: WalletContext, pool: StakingPool) {
	return {
		contractAddress: pool.address,
		entrypoint: "claim_rewards",
		calldata: [ctx.wallet.address],
	};
}

function poolDetails(pool: StakingPool) {
	return { validator: pool.validator.name, pool: pool.address };
}

function hasLeft(pool: StakingPool): StarkfiError {
	return new StarkfiError(
		ErrorCode.STAKING_FAILED,
		`${pool.validator.name} has left staking. Its pools take no new stake and earn no rewards; stake can only be taken out.`
	);
}

/** "7 days", in the largest unit that divides the time evenly. */
function formatWait(seconds: number): string {
	const units = [
		["day", 86_400],
		["hour", 3_600],
		["minute", 60],
	] as const;
	const [unit, size] = units.find(([, length]) => seconds % length === 0) ?? ["second", 1];
	const count = seconds / size;
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
