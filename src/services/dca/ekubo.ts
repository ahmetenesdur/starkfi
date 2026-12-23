import {
	EkuboDcaProvider,
	ekuboDcaPresets,
	getEkuboDcaPreset,
	type Amount,
	type Token,
} from "starkzap";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { fetchJson } from "../../lib/http.js";
import { callView } from "../rpc/view.js";
import type { WalletContext } from "../wallet/context.js";

export const EKUBO_API = "https://prod-api.ekubo.org";
/** Ekubo's core contract, which holds the pools. */
const CORE = "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
/** The one tick spacing a pool for recurring orders can have: its liquidity covers every price. */
const FULL_RANGE = "354892";

const Q128 = 1n << 128n;
/** Fees are fractions of 2^128. */
const MAX_FEE = Q128 / 100n;
/** A pool counts from this part of the deepest pool's liquidity on. */
const LIQUIDITY_SHARE = 10n;

/** A pool that takes recurring orders for one pair. An order stays in its pool until it ends. */
export interface EkuboPool {
	fee: bigint;
	liquidity: bigint;
	/** What the pool holds of the token that is sold, and of the one that is bought. */
	reserves: { sell: bigint; buy: bigint };
}

export function feePercent(fee: bigint): number {
	return Math.round((Number(fee) / Number(Q128)) * 1e6) / 1e4;
}

const poolsSchema = z.object({
	topPools: z.array(z.object({ fee: z.string(), extension: z.string() })),
});

/**
 * Chooses the pool for a recurring order. Anyone can open one, with any fee up to 100%,
 * and Ekubo's API lists them in no useful order.
 *
 * The fee is taken from everything the order sells, so the cheapest pool wins. But a pool
 * with little liquidity follows the market badly and gives a bad price however low its fee
 * is, so only pools with at least a tenth of the deepest one's liquidity count. Liquidity
 * is read from the contract. It is the geometric mean of both reserves, which nobody can
 * raise without depositing that much value, whatever price they give the pool.
 */
export async function findEkuboPool(
	ctx: WalletContext,
	sell: Token,
	buy: Token
): Promise<EkuboPool> {
	const { twammExtension } = getEkuboDcaPreset(ctx.chainId);
	const chain = BigInt(ctx.chainId.toFelt252()).toString();
	const { topPools } = poolsSchema.parse(
		await fetchJson(`${EKUBO_API}/pair/${chain}/${sell.address}/${buy.address}/pools`, {
			service: "Ekubo API",
		})
	);
	const pools = await Promise.all(
		topPools
			.filter(({ extension }) => BigInt(extension) === BigInt(twammExtension))
			.map(({ fee }) => readPool(ctx, BigInt(fee), sell, buy, twammExtension))
	);

	const deepest = pools.reduce(
		(most, { liquidity }) => (liquidity > most ? liquidity : most),
		0n
	);
	const [cheapest] = pools
		.filter(({ liquidity }) => liquidity > 0n && liquidity * LIQUIDITY_SHARE >= deepest)
		.sort((a, b) => (a.fee < b.fee ? -1 : 1));
	const pair = `${sell.symbol}/${buy.symbol}`;
	if (!cheapest) {
		throw new StarkfiError(
			ErrorCode.NO_ROUTE_FOUND,
			`Ekubo has no pool that takes recurring orders for ${pair}. Use the provider avnu.`
		);
	}
	if (cheapest.fee > MAX_FEE) {
		const poolFeePercent = feePercent(cheapest.fee);
		throw new StarkfiError(
			ErrorCode.NO_ROUTE_FOUND,
			`The cheapest Ekubo pool with enough liquidity for recurring ${pair} orders takes ${poolFeePercent}% of everything you sell. StarkFi accepts at most ${feePercent(MAX_FEE)}%. Use the provider avnu.`,
			{ poolFeePercent }
		);
	}
	return cheapest;
}

async function readPool(
	ctx: WalletContext,
	fee: bigint,
	sell: Token,
	buy: Token,
	extension: string
): Promise<EkuboPool> {
	const sellsFirst = BigInt(sell.address) < BigInt(buy.address);
	const pair = sellsFirst ? [sell.address, buy.address] : [buy.address, sell.address];
	const key = [...pair, fee.toString(), FULL_RANGE, extension];
	const [price, depth] = await Promise.all([
		callView(ctx, CORE, "get_pool_price", key),
		callView(ctx, CORE, "get_pool_liquidity", key),
	]);
	// The square root of the second token per first token, as a fraction of 2^128. A pool
	// nobody has opened answers with zeros.
	const ratio = price.u256();
	const liquidity = ratio === 0n ? 0n : depth.felt();
	const first = ratio === 0n ? 0n : (liquidity * Q128) / ratio;
	const second = (liquidity * ratio) / Q128;
	return {
		fee,
		liquidity,
		reserves: sellsFirst ? { sell: first, buy: second } : { sell: second, buy: first },
	};
}

/** Base units bought by selling the amount to the pool at once, after its fee. */
export function quoteEkuboPool({ fee, reserves }: EkuboPool, amount: Amount): bigint {
	const base = amount.toBase();
	const sold = base - (base * fee + Q128 - 1n) / Q128;
	return (reserves.buy * sold) / (reserves.sell + sold);
}

/**
 * Starkzap's provider, bound to one pool. On its own it takes the first pool Ekubo's API
 * lists, whatever the fee, so this answer replaces that request.
 */
export function ekuboDcaIn({ fee }: EkuboPool): EkuboDcaProvider {
	const { twammExtension } = ekuboDcaPresets.SN_MAIN;
	const topPools = [{ fee: fee.toString(), extension: twammExtension }];
	return new EkuboDcaProvider({
		fetcher: () => Promise.resolve(Response.json({ topPools })),
	});
}

/** For cancelling, which takes the pool from the order itself. */
export const ekuboDca = new EkuboDcaProvider();
