import { fromAddress, vesuPresets, type Address, type LendingMarket, type Token } from "starkzap";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { fetchJson } from "../../lib/http.js";
import { plainText } from "../../lib/text.js";
import { tokenAt } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import type { LendingPoolRef } from "./contracts.js";

/**
 * Vesu's HTTP API says which pools exist and where an account has positions. Amounts
 * and health are read from the chain: the API rounds to 15 digits, sometimes up.
 */
const SERVICE = "Vesu API";

export async function fetchMarkets({ wallet, network }: WalletContext): Promise<LendingMarket[]> {
	const markets = await wallet
		.lending()
		.getMarkets()
		.catch((cause: unknown) => {
			throw new StarkfiError(
				ErrorCode.PROVIDER_UNAVAILABLE,
				`Vesu's list of pools is unavailable (${explainError(cause)}). You can still withdraw, repay and close a loan if you name the pool by its address.`,
				{ service: SERVICE },
				{ cause }
			);
		});
	if (markets.length === 0) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`Vesu lists no pools for ${network}. Name the pool by its address instead.`,
			{ service: SERVICE }
		);
	}
	return markets;
}

const poolSchema = z.object({
	data: z.object({ name: z.string().nullish(), isVerified: z.boolean() }),
});

/** A mainnet pool under Vesu's name for it, or null when Vesu's team has not verified it. */
export async function fetchVerifiedPool(id: Address): Promise<LendingPoolRef | null> {
	const { href } = new URL(`/pools/${id}`, vesuPresets.SN_MAIN.marketsApiUrl);
	const answer = await fetchJson(href, { service: SERVICE }).catch((error: unknown) => {
		// Vesu does not know the pool.
		if (error instanceof StarkfiError && error.details?.status === 404) return null;
		throw error;
	});
	const pool = answer === null ? null : poolSchema.parse(answer).data;
	return pool?.isVerified ? toPoolRef(id, pool.name) : null;
}

const tokenSchema = z.object({
	address: z.string(),
	symbol: z.string(),
	name: z.string().nullish(),
	decimals: z.number().int().nonnegative(),
});
const positionsSchema = z.object({
	pagination: z.object({ nextPage: z.number().nullable() }),
	data: z.array(
		z.object({
			pool: z.object({ id: z.string(), name: z.string().nullish() }),
			collateral: tokenSchema,
			collateralShares: z.object({ address: z.string() }),
			debt: tokenSchema.optional(),
		})
	),
});

/** Where an account has a position. Without a debt token it is supplied to earn interest. */
export interface PositionEntry {
	pool: LendingPoolRef;
	collateralToken: Token;
	vToken: Address;
	debtToken?: Token;
}

/** More than there are markets and pairs on Vesu, so one page holds every position. */
const PAGE_SIZE = 500;

/**
 * Everything the account has open on Vesu V2, in one request. Starkzap's getPositions()
 * drops what it does not know, such as the leveraged "multiply" positions, which are
 * loans like any other and the first to be liquidated.
 */
export async function fetchPositions(ctx: WalletContext): Promise<PositionEntry[]> {
	const { wallet, chainId, network } = ctx;
	const preset = vesuPresets[chainId.toLiteral()];
	if (!("positionsApiUrl" in preset)) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`Vesu does not list positions on ${network}. Name the pool, the collateral token and the borrow token to read one from the chain.`,
			{ service: SERVICE }
		);
	}
	const types = ["earn", "borrow", "multiply"].map((type) => `type=${type}`).join("&");
	const { data, pagination } = positionsSchema.parse(
		await fetchJson(
			`${preset.positionsApiUrl}?walletAddress=${wallet.address}&${types}&pageSize=${PAGE_SIZE}`,
			{ service: SERVICE }
		)
	);
	if (pagination.nextPage !== null) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`The account has more positions than Vesu returns at once (${data.length}). Name a pool, a collateral token and a borrow token.`,
			{ service: SERVICE }
		);
	}
	return data.map(({ pool, collateral, collateralShares, debt }) => ({
		pool: toPoolRef(pool.id, pool.name),
		collateralToken: toToken(ctx, collateral),
		vToken: fromAddress(collateralShares.address),
		...(debt ? { debtToken: toToken(ctx, debt) } : {}),
	}));
}

/** Anyone can create a pool and name it. */
export const cleanName = (text: string): string => plainText(text, 40);

export function toPoolRef(address: string, name?: string | null): LendingPoolRef {
	const id = fromAddress(address);
	return { id, name: cleanName(name ?? "") || id };
}

/** StarkFi's own entry for a token; Vesu also has tokens that StarkFi does not list. */
export function toToken(
	{ chainId }: WalletContext,
	{ address, symbol, name, decimals }: z.infer<typeof tokenSchema>
): Token {
	return (
		tokenAt(address, chainId) ?? {
			address: fromAddress(address),
			symbol: cleanName(symbol),
			name: cleanName(name ?? symbol),
			decimals,
		}
	);
}
