import type { StakingPool } from "./pools.js";
import type { StakePosition } from "./positions.js";

/** JSON form of a stake, the same from the CLI and the MCP server. */
export function presentStakePosition(position: StakePosition) {
	const { unpooling, unpoolTime } = position;
	return {
		validator: position.validator,
		pool: position.pool,
		token: position.token.symbol,
		staked: position.staked.toUnit(),
		rewards: position.rewards.toUnit(),
		rewardToken: position.rewardToken.symbol,
		rewardAddress: position.rewardAddress,
		unpooling: unpooling.toUnit(),
		cooldownEndsAt: unpoolTime?.toISOString() ?? null,
		withdrawable: !unpooling.isZero() && unpoolTime !== null && unpoolTime <= new Date(),
		commissionPercent: position.commissionPercent,
		validatorActive: position.validatorActive,
	};
}

export function presentStakingPool(pool: StakingPool) {
	return {
		pool: pool.address,
		token: pool.token.symbol,
		delegated: pool.delegated?.toUnit() ?? null,
		commissionPercent: pool.commissionPercent,
		open: pool.open,
	};
}
