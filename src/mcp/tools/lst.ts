import { z } from "zod";
import {
	getLstPositions,
	getLstStats,
	prepareLstExit,
	prepareLstRedeem,
	prepareLstStake,
} from "../../services/lst/lst.js";
import {
	presentLstPosition,
	presentLstStats,
	presentLstWithdrawal,
} from "../../services/lst/present.js";
import { getLstWithdrawals, prepareLstClaim } from "../../services/lst/withdrawals.js";
import { openWallet } from "../../services/wallet/context.js";
import type { ToolRegistry } from "../registry.js";
import { addressInput } from "./wallet.js";

const anyAsset = z
	.string()
	.optional()
	.describe("One asset, such as 'STRK' or 'WBTC'. Default: all of them");
const oneAsset = z.string().optional().describe("Asset, such as 'STRK' or 'WBTC'. Default: STRK");

export function registerLstTools(tools: ToolRegistry): void {
	tools.query(
		"lst",
		"get_lst_position",
		{
			title: "Liquid staking position",
			description:
				"Get the Endur liquid staking tokens (such as xSTRK) an account holds, and what they are worth in the underlying asset. Shares already redeemed are not included; see get_lst_withdrawals.",
			input: { asset: anyAsset, address: addressInput },
		},
		async ({ asset, address }) => {
			const ctx = await openWallet("account", { address });
			const positions = await getLstPositions(ctx, asset);
			return {
				address: ctx.wallet.address,
				network: ctx.network,
				positions: positions.map(presentLstPosition),
			};
		}
	);

	tools.query(
		"lst",
		"get_lst_stats",
		{
			title: "Liquid staking statistics",
			description:
				"Get APY, total value locked and exchange rate of Endur liquid staking. open: false means Endur no longer offers the asset for new stakes; a stake may earn nothing.",
			input: { asset: anyAsset },
		},
		async ({ asset }) => {
			const { stats, unavailable } = await getLstStats(await openWallet("public"), asset);
			return {
				stats: stats.map(presentLstStats),
				...(unavailable.length > 0 ? { unavailable } : {}),
			};
		}
	);

	tools.query(
		"lst",
		"get_lst_withdrawals",
		{
			title: "Open liquid staking withdrawals",
			description:
				"List redemptions of liquid staking tokens that Endur has not paid out yet. Endur normally pays them by itself, after which they disappear from this list. Use lst_claim for a request that is claimable but stays unpaid.",
			input: { asset: anyAsset, address: addressInput },
		},
		async ({ asset, address }) => {
			const ctx = await openWallet("account", { address });
			const withdrawals = await getLstWithdrawals(ctx, asset);
			return {
				address: ctx.wallet.address,
				network: ctx.network,
				withdrawals: withdrawals.map(presentLstWithdrawal),
			};
		}
	);

	tools.transaction(
		"lst",
		"lst_stake",
		{
			title: "Stake for a liquid staking token",
			description:
				"Stake an asset with Endur and receive its liquid staking token (STRK gives xSTRK). Rewards raise the token's value. Check the APY, and that the asset is open, with get_lst_stats first. Getting the asset back takes days; see lst_redeem.",
			input: {
				amount: z.string().describe("Amount of the asset, such as '100', or 'max'"),
				asset: oneAsset,
			},
		},
		prepareLstStake
	);

	tools.transaction(
		"lst",
		"lst_redeem",
		{
			title: "Redeem liquid staking tokens",
			description:
				"Give liquid staking tokens back to Endur and request the underlying asset. The asset does NOT arrive in this transaction: Endur pays the request later, which can take a week. Tell the user before sending. To get the asset at once, the tokens can be swapped instead, at the market price.",
			input: {
				amount: z
					.string()
					.describe(
						"Amount of LST shares, not of the asset: '50' means 50 xSTRK. Or 'max'"
					),
				asset: oneAsset,
			},
		},
		prepareLstRedeem
	);

	tools.transaction(
		"lst",
		"lst_exit_all",
		{
			title: "Redeem all liquid staking tokens",
			description:
				"Redeem every liquid staking token of one asset. Like lst_redeem, this only requests the asset; Endur pays it later, which can take a week. Check get_lst_position first.",
			input: { asset: oneAsset },
		},
		prepareLstExit
	);

	tools.transaction(
		"lst",
		"lst_claim",
		{
			title: "Claim liquid staking withdrawals",
			description:
				"Collect redemptions that are claimable but that Endur has not paid out by itself. Check get_lst_withdrawals first.",
			input: {
				asset: oneAsset,
				request_id: z
					.string()
					.optional()
					.describe("One request from get_lst_withdrawals. Default: every claimable one"),
			},
		},
		(ctx, { asset, request_id }) => prepareLstClaim(ctx, { asset, requestId: request_id })
	);
}
