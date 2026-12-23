import { z } from "zod";
import {
	prepareClaimRewards,
	prepareCompoundRewards,
	prepareStake,
	prepareUnstake,
} from "../../services/staking/operations.js";
import { listPools } from "../../services/staking/pools.js";
import { getPoolInfo, getStakePositions } from "../../services/staking/positions.js";
import { presentStakePosition, presentStakingPool } from "../../services/staking/present.js";
import { listValidators } from "../../services/staking/validators.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";
import { addressInput } from "./wallet.js";

/** A pool by its address, or by validator and token, which saves the model a lookup. */
const target = {
	validator: z
		.string()
		.optional()
		.describe("Validator name, such as 'Karnot', or staker address. Give this or 'pool'"),
	pool: z.string().optional().describe("Pool address (0x...), instead of 'validator'"),
};
const poolToken = z
	.string()
	.optional()
	.describe("Token of the validator's pool, such as 'WBTC'. Default: STRK, or the pool's own");

export function registerStakingTools(tools: ToolRegistry): void {
	tools.query(
		"staking",
		"list_validators",
		{
			title: "Validators",
			description:
				"List the Starknet validators StarkFi knows by name, with their commission (the share of rewards they keep) and the tokens they take. Those under 'exited' no longer stake. Use it to choose a validator; to stake with one the user has named, call stake_tokens directly.",
			input: {},
		},
		async () => {
			const ctx = await openWallet("public");
			return { network: ctx.network, ...(await listValidators(ctx)) };
		}
	);

	tools.query(
		"staking",
		"list_pools",
		{
			title: "Staking pools of a validator",
			description:
				"List a validator's delegation pools: address, token, total delegated stake and commission. Pools with open=false belong to a validator that has left staking; stake can only be taken out of them.",
			input: {
				validator: z
					.string()
					.describe(
						"Validator name, or a part of it that fits only one, or staker address"
					),
			},
		},
		async ({ validator: query }) => {
			const { validator, pools } = await listPools(await openWallet("public"), query);
			return { ...validator, pools: pools.map(presentStakingPool) };
		}
	);

	tools.query(
		"staking",
		"get_staking_info",
		{
			title: "Stake in one pool",
			description:
				"Get one delegation pool and the account's position in it: stake, unclaimed rewards, and the amount being unstaked with the time it can be withdrawn. Rewards are always STRK. For all pools at once use get_stake_status.",
			input: { ...target, token: poolToken, address: addressInput },
		},
		async ({ address, ...pool }) => {
			const info = await getPoolInfo(await openWallet("account", { address }), pool);
			return {
				isMember: info.position !== null,
				...presentStakingPool(info.pool),
				validator: info.pool.validator.name,
				...(info.position ? presentStakePosition(info.position) : {}),
			};
		}
	);

	tools.query(
		"staking",
		"get_stake_status",
		{
			title: "All staking positions",
			description:
				"Find the account's stake with every validator StarkFi knows, including those that have left staking. Validators and pools under 'unavailable' could not be read; do not treat them as no stake. A validator that list_validators does not show is only checked when its staker address is given. Endur LST positions (xSTRK) are not included.",
			input: {
				validator: z
					.string()
					.optional()
					.describe("Only this validator: name or staker address"),
				address: addressInput,
			},
		},
		async ({ validator, address }) => {
			const ctx = await openWallet("account", { address });
			const { positions, unavailable } = await getStakePositions(ctx, { validator });
			return {
				network: ctx.network,
				address: ctx.wallet.address,
				positions: positions.map(presentStakePosition),
				...(unavailable.length ? { unavailable } : {}),
			};
		}
	);

	tools.transaction(
		"staking",
		"stake_tokens",
		{
			title: "Stake tokens",
			description:
				"Stake STRK or a BTC token with a validator, as a new stake or on top of an existing one. The stake is locked: getting it back takes a request and a waiting period, which the simulation states in 'note'. Tell the user before staking.",
			input: {
				amount: z.string().describe("Amount, such as '100', or 'max'"),
				...target,
				token: z
					.string()
					.optional()
					.describe(
						"Token to stake, such as 'WBTC'. Default: STRK. It must be the pool's token"
					),
			},
		},
		prepareStake
	);

	tools.transaction(
		"staking",
		"unstake_tokens",
		{
			title: "Unstake tokens",
			description:
				"Take stake back in two steps. action='intent' takes an amount out of the stake and starts the waiting period. action='exit' pays it out to the wallet once that is over; get_stake_status then shows withdrawable=true, and before that the call fails with EXIT_NOT_READY and the time.",
			input: {
				action: z
					.enum(["intent", "exit"])
					.describe("'intent' first, 'exit' after the wait"),
				...target,
				amount: z
					.string()
					.optional()
					.describe("Amount to unstake, or 'max'. Only for action='intent'"),
				token: poolToken,
			},
		},
		prepareUnstake
	);

	tools.transaction(
		"staking",
		"claim_rewards",
		{
			title: "Claim staking rewards",
			description:
				"Claim the unclaimed STRK rewards of one delegation pool. They go to the reward address of the stake, which is normally the account itself. Not for Endur LSTs, whose yield is part of the share price.",
			input: { ...target, token: poolToken },
		},
		prepareClaimRewards
	);

	tools.transaction(
		"staking",
		"compound_rewards",
		{
			title: "Restake staking rewards",
			description:
				"Claim the rewards of one STRK delegation pool and add them to the stake there, in one transaction. BTC pools cannot do this, because their rewards are paid in STRK. Restaked rewards are locked like the stake itself.",
			input: { ...target, token: poolToken },
		},
		prepareCompoundRewards
	);
}
