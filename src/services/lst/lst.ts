import { Amount, getLSTConfig, getSupportedLSTAssets, type Token } from "starkzap";
import { z } from "zod";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { fetchJson } from "../../lib/http.js";
import { readFelts, u256Args, u256At } from "../rpc/view.js";
import { parseSpend } from "../tokens/balances.js";
import { resolveToken, STRKBTC, XSTRKBTC } from "../tokens/tokens.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";

/** An asset Endur stakes, and the token its stakers hold. */
export interface LstPair {
	asset: Token;
	/** Shares in Endur's vault, which is also the token contract. */
	lst: Token;
}

export interface LstPosition extends LstPair {
	shares: Amount;
	/** What the shares are worth in the asset, according to the vault. */
	value: Amount;
}

export interface LstStats extends LstPair {
	apyPercent: number;
	tvlUsd: number;
	/** Units of the asset staked with Endur. */
	tvl: number;
	/** Units of the asset one LST is worth; null when Endur does not say, as on sepolia. */
	exchangeRate: number | null;
	/** Whether Endur offers the asset for new stakes. The contract accepts them even when not. */
	open: boolean | null;
}

export function listLsts(chainId: WalletContext["chainId"]): LstPair[] {
	const presets = getSupportedLSTAssets(chainId).flatMap((symbol) => {
		const config = getLSTConfig(chainId, symbol);
		return config
			? {
					asset: resolveToken(config.assetAddress, chainId),
					lst: resolveToken(config.lstAddress, chainId),
				}
			: [];
	});
	return chainId.isMainnet() ? [...presets, { asset: STRKBTC, lst: XSTRKBTC }] : presets;
}

/** Finds a pair by either of its tokens: "STRK" and "xSTRK" mean the same one. */
export function resolveLst(symbol: string, chainId: WalletContext["chainId"]): LstPair {
	const pairs = listLsts(chainId);
	const query = symbol.trim().toLowerCase();
	const pair = pairs.find(({ asset, lst }) =>
		[asset.symbol, lst.symbol].some((name) => name.toLowerCase() === query)
	);
	if (!pair) {
		throw new StarkfiError(
			ErrorCode.TOKEN_NOT_FOUND,
			`Endur liquid staking does not take "${symbol}". Choose one of: ${pairs.map(({ asset }) => asset.symbol).join(", ")}.`
		);
	}
	return pair;
}

export function selectLsts(symbol: string | undefined, chainId: WalletContext["chainId"]) {
	return symbol === undefined ? listLsts(chainId) : [resolveLst(symbol, chainId)];
}

/** The LSTs the account holds, of one asset or of all. */
export async function getLstPositions(ctx: WalletContext, asset?: string): Promise<LstPosition[]> {
	const positions = await Promise.all(
		selectLsts(asset, ctx.chainId).map(async (pair) => {
			const shares = await ctx.wallet.balanceOf(pair.lst);
			return shares.isZero()
				? []
				: [{ ...pair, shares, value: await valueOf(ctx, pair, shares) }];
		})
	);
	return positions.flat();
}

async function valueOf(ctx: WalletContext, { asset, lst }: LstPair, shares: Amount) {
	const args = u256Args(shares.toBase());
	return Amount.fromRaw(
		u256At(await readFelts(ctx, lst.address, "convert_to_assets", args)),
		asset
	);
}

const statsSchema = z.array(
	z.object({
		assetAddress: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/),
		apy: z.number(),
		tvlUsd: z.number(),
		tvlAsset: z.number(),
		exchangeRate: z.number().optional(),
		isStakingDisabled: z.boolean().optional(),
	})
);

/** Yield and size of Endur's vaults, from its API. `unavailable` names assets it does not cover. */
export async function getLstStats(
	{ chainId }: Pick<WalletContext, "chainId">,
	asset?: string
): Promise<{ stats: LstStats[]; unavailable: string[] }> {
	const pairs = selectLsts(asset, chainId);
	const host = chainId.isMainnet() ? "app" : "testnet";
	const rows = statsSchema.parse(
		await fetchJson(`https://${host}.endur.fi/api/lst/stats`, { service: "Endur API" })
	);

	const stats: LstStats[] = [];
	const unavailable: string[] = [];
	for (const pair of pairs) {
		const row = rows.find((r) => BigInt(r.assetAddress) === BigInt(pair.asset.address));
		if (!row) {
			unavailable.push(pair.asset.symbol);
			continue;
		}
		stats.push({
			...pair,
			apyPercent: Number((row.apy * 100).toFixed(2)),
			tvlUsd: Number(row.tvlUsd.toFixed(2)),
			tvl: row.tvlAsset,
			exchangeRate: row.exchangeRate ?? null,
			open: row.isStakingDisabled === undefined ? null : !row.isStakingDisabled,
		});
	}
	return { stats, unavailable };
}

const DEFAULT_ASSET = "STRK";

export async function prepareLstStake(
	ctx: WalletContext,
	input: { amount: string; asset?: string }
): Promise<Operation> {
	const { asset, lst } = resolveLst(input.asset ?? DEFAULT_ASSET, ctx.chainId);
	const amount = await parseSpend(ctx, input.amount, asset);
	const args = u256Args(amount.toBase());
	const shares = u256At(await readFelts(ctx, lst.address, "preview_deposit", args));
	if (shares === 0n) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`${formatAmount(amount)} is too little to receive any ${lst.symbol}.`
		);
	}
	return {
		action: "lst-stake",
		builder: ctx.wallet
			.tx()
			.approve(asset, lst.address, amount)
			.add({
				contractAddress: lst.address,
				entrypoint: "deposit",
				calldata: [...args, ctx.wallet.address],
			}),
		spends: [{ token: asset, amount }],
		// Rewards that arrive before the transaction does make each LST a little more expensive.
		receives: [{ token: lst, amount: Amount.fromRaw((shares * 999n) / 1000n, lst) }],
		details: {
			amount: formatAmount(amount),
			expected: formatAmount(Amount.fromRaw(shares, lst)),
		},
		done: "Stake confirmed",
		note: `Rewards raise what each ${lst.symbol} is worth; there is nothing to claim.`,
	};
}

/** Redeems an amount of LST shares, such as xSTRK. */
export async function prepareLstRedeem(
	ctx: WalletContext,
	input: { amount: string; asset?: string }
): Promise<Operation> {
	return redeem(ctx, input, { action: "lst-redeem", done: "Redemption requested" });
}

/** Redeems every LST share of an asset. */
export async function prepareLstExit(
	ctx: WalletContext,
	{ asset }: { asset?: string }
): Promise<Operation> {
	return redeem(
		ctx,
		{ amount: "max", asset },
		{ action: "lst-exit-all", done: "Redemption of all shares requested" }
	);
}

async function redeem(
	ctx: WalletContext,
	input: { amount: string; asset?: string },
	names: Pick<Operation, "action" | "done">
): Promise<Operation> {
	const pair = resolveLst(input.asset ?? DEFAULT_ASSET, ctx.chainId);
	const { asset, lst } = pair;
	const shares = await parseSpend(ctx, input.amount, lst);
	const { address } = ctx.wallet;
	return {
		...names,
		builder: ctx.wallet.tx().add({
			contractAddress: lst.address,
			entrypoint: "redeem",
			calldata: [...u256Args(shares.toBase()), address, address],
		}),
		spends: [],
		burns: [{ address: lst.address, max: shares.toBase() }],
		details: {
			amount: formatAmount(shares),
			expected: formatAmount(await valueOf(ctx, pair, shares)),
		},
		note:
			`The ${asset.symbol} does not arrive in this transaction: it creates a withdrawal request. ` +
			"Endur pays requests out by itself as funds become free. If it does not, the contract " +
			"accepts a claim from 7 days after the request, or sooner. lst-withdrawals lists open " +
			"requests, and lst-claim collects those that are claimable.",
	};
}
