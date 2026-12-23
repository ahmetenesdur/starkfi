import { vesuPresets, type Address, type Amount, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseAddress, sameAddress } from "../../lib/validation.js";
import type { WalletContext } from "../wallet/context.js";
import { cleanName, fetchMarkets, fetchVerifiedPool, toPoolRef, toToken } from "./api.js";
import { findVToken, readPoolName, type LendingPoolRef } from "./contracts.js";

export interface LendingPool extends LendingPoolRef {
	assets: LendingAsset[];
}

export interface LendingAsset {
	token: Token;
	/** False for tokens that only serve as collateral. */
	canBeBorrowed: boolean;
	/** The rates are null when Vesu does not report them. */
	supplyApyPercent: number | null;
	borrowAprPercent: number | null;
	/** Part of the supplied tokens that is lent out. */
	utilizationPercent: number | null;
}

/** Vesu V2 pools with their tokens and rates; with a query, those whose name contains it. */
export async function listLendingPools(ctx: WalletContext, query?: string): Promise<LendingPool[]> {
	const pools = new Map<Address, LendingPool>();
	for (const { poolAddress, poolName, asset, canBeBorrowed, stats } of await fetchMarkets(ctx)) {
		const pool = pools.get(poolAddress) ?? { ...toPoolRef(poolAddress, poolName), assets: [] };
		pool.assets.push({
			token: toToken(ctx, asset),
			canBeBorrowed: canBeBorrowed === true,
			supplyApyPercent: toPercent(stats?.supplyApy),
			borrowAprPercent: toPercent(stats?.borrowApr),
			utilizationPercent: toPercent(stats?.utilization),
		});
		pools.set(poolAddress, pool);
	}
	const all = [...pools.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
	if (query === undefined) return all;

	const matches = isAddress(query)
		? all.filter(({ id }) => sameAddress(id, parseAddress(query, "pool address")))
		: all.filter(({ name }) => fold(name).includes(fold(query)));
	if (matches.length === 0) throw unknownPool(query, all);
	return matches;
}

/**
 * The one pool the user means: by address, by its exact name, or by a part of a name
 * that no other pool shares. Vesu has pools with similar names, and the wrong one
 * would hold the user's money, so an ambiguous name is an error.
 *
 * An address may be that of any pool, so that funds can be taken out of every one of
 * them. Before funds go in, requireVerifiedPool() has to accept the pool.
 */
export async function resolveLendingPool(
	ctx: WalletContext,
	input: string
): Promise<LendingPoolRef> {
	const mainPool = vesuPresets[ctx.chainId.toLiteral()].defaultPool;
	if (isAddress(input)) {
		const id = parseAddress(input, "pool address");
		const name = await readPoolName(ctx, id);
		if (name === null) {
			throw new StarkfiError(ErrorCode.POOL_NOT_FOUND, `${id} is not a Vesu V2 pool.`);
		}
		return toPoolRef(id, sameAddress(id, mainPool) ? name : null);
	}

	const wanted = fold(input);
	// Vesu's main pool is known, and its name on chain is proof enough. The list of all pools
	// takes the API three seconds or more.
	const main = toPoolRef(mainPool, await readPoolName(ctx, mainPool));
	if (fold(main.name) === wanted) return main;

	const pools = await listLendingPools(ctx);
	const exact = pools.filter(({ name }) => fold(name) === wanted);
	const similar = wanted ? pools.filter(({ name }) => fold(name).includes(wanted)) : [];
	const matches = exact.length > 0 ? exact : similar;
	const [pool] = matches;
	if (!pool) throw unknownPool(input, pools);
	if (matches.length > 1) {
		// Pools can even share a name; then only the address tells them apart.
		const labels = matches.map(({ id, name }) => (exact.length > 0 ? id : name)).join(", ");
		throw new StarkfiError(
			ErrorCode.POOL_NOT_FOUND,
			`"${input}" matches ${matches.length} pools: ${labels}. Use ${exact.length > 0 ? "the address" : "the full name or the address"}.`,
			{ matches: matches.map(({ id, name }) => ({ name, address: id })) }
		);
	}
	return { id: pool.id, name: pool.name };
}

/** The pool under Vesu's name for it, or null when Vesu's team has not verified it. */
export async function verifiedPool(
	ctx: WalletContext,
	pool: LendingPoolRef
): Promise<LendingPoolRef | null> {
	// The main pool is known. Sepolia has no record of pools, and no tokens of any value.
	const { defaultPool } = vesuPresets[ctx.chainId.toLiteral()];
	if (sameAddress(pool.id, defaultPool) || !ctx.chainId.isMainnet()) return pool;
	return fetchVerifiedPool(pool.id);
}

/**
 * Refuses to put funds into a pool that Vesu's team has not verified. Anyone can create a
 * pool, name it and choose its price oracle, and then borrow all that others supply against
 * a token worth nothing. An agent may have the address from someone who does just that and
 * would pass over a warning, so there is none, and no option to go on.
 */
export async function requireVerifiedPool(
	ctx: WalletContext,
	pool: LendingPoolRef
): Promise<LendingPoolRef> {
	const verified = await verifiedPool(ctx, pool);
	if (verified) return verified;
	throw new StarkfiError(
		ErrorCode.UNSAFE_TRANSACTION,
		`Vesu has not verified the pool ${pool.id}, so StarkFi puts no funds into it. Anyone can create a pool under any name and take what others supply to it. 'starkfi lend-pools' lists the verified pools. Withdrawing, repaying and closing a loan work in every pool.`
	);
}

/** The vToken of a pool's market. Throws unless Vesu's own factory knows the pool and the token. */
export async function requireVToken(
	ctx: WalletContext,
	pool: LendingPoolRef,
	token: Token
): Promise<Address> {
	const vToken = await findVToken(ctx, pool, token);
	if (vToken) return vToken;
	throw new StarkfiError(
		ErrorCode.POOL_NOT_FOUND,
		`Vesu has no ${token.symbol} market in ${pool.name}. 'starkfi lend-pools' lists the tokens of each pool.`
	);
}

/** What the CLI and the MCP server show of the pools. */
export function presentLendingPools(pools: LendingPool[]) {
	return {
		pools: pools.map(({ id, name, assets }) => ({
			name,
			address: id,
			assets: assets.map((asset) => ({
				token: asset.token.symbol,
				supplyApyPercent: round(asset.supplyApyPercent),
				borrowAprPercent: round(asset.borrowAprPercent),
				utilizationPercent: round(asset.utilizationPercent),
				canBeBorrowed: asset.canBeBorrowed,
			})),
		})),
	};
}

const isAddress = (input: string): boolean => /^0x/i.test(input.trim());
const fold = (name: string): string => cleanName(name).toLowerCase();
const toPercent = (ratio?: Amount) => (ratio ? Number(ratio.toUnit()) * 100 : null);
const round = (percent: number | null) =>
	percent === null ? null : Math.round(percent * 100) / 100;

function unknownPool(input: string, pools: LendingPool[]): StarkfiError {
	return new StarkfiError(
		ErrorCode.POOL_NOT_FOUND,
		`No Vesu pool matches "${input}". Pools: ${pools.map(({ name }) => name).join(", ")}.`
	);
}
