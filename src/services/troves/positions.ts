import { Amount, fromAddress, type Address, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { readFelts, u256Args, u256At } from "../rpc/view.js";
import type { TokenAmount } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { KNOWN_TROVES_VAULTS } from "./known-vaults.js";
import {
	assertKnownVault,
	findTrovesStrategy,
	strategiesWithVault,
	strategyTokens,
	type TrovesStrategy,
} from "./strategies.js";

export interface TrovesPosition {
	strategyId: string;
	name: string;
	/** What the shares are worth now: one token, or two for liquidity strategies. */
	amounts: TokenAmount[];
	apyPercent: number | null;
}

/**
 * The account's positions, in one strategy or in all of them, deprecated ones
 * included. `unavailable` lists strategies whose vault could not be read, or is not the
 * one StarkFi has on record, and those Troves does not list although the account holds
 * shares: a short answer from its API must not pass for a smaller portfolio.
 */
export async function getTrovesPositions(
	ctx: WalletContext,
	strategyId?: string
): Promise<{ positions: TrovesPosition[]; unavailable: string[] }> {
	const strategies =
		strategyId === undefined
			? await strategiesWithVault(ctx)
			: [await findTrovesStrategy(ctx, strategyId)];
	const listed = new Set(strategies.map(({ id }) => id));
	const unlisted =
		strategyId === undefined ? [...KNOWN_TROVES_VAULTS].filter(([id]) => !listed.has(id)) : [];

	const unavailable: string[] = [];
	const reads = [
		...strategies.map((strategy) => ({
			id: strategy.id,
			read: () => readPosition(ctx, strategy),
		})),
		...unlisted.map(([id, vault]) => ({
			id,
			read: () => assertNoShares(ctx, id, fromAddress(vault)),
		})),
	];
	const positions = await Promise.all(
		reads.map(async ({ id, read }) => {
			try {
				return await read();
			} catch (error) {
				// An unreachable node fails every vault; one unusual contract must not.
				if (error instanceof StarkfiError && error.code === ErrorCode.NETWORK_ERROR)
					throw error;
				unavailable.push(id);
				return null;
			}
		})
	);
	return { positions: positions.filter((position) => position !== null), unavailable };
}

async function readPosition(
	ctx: WalletContext,
	strategy: TrovesStrategy
): Promise<TrovesPosition | null> {
	assertKnownVault(strategy);
	if (strategy.vault === null) return null;
	const shares = await readShares(ctx, strategy.vault);
	if (shares === 0n) return null;
	const tokens = await strategyTokens(ctx, strategy);
	const { id, name, apyPercent } = strategy;
	return {
		strategyId: id,
		name,
		amounts: await sharesToAssets(ctx, strategy.vault, tokens, shares),
		apyPercent,
	};
}

/** Without the API's tokens the shares cannot be valued, but no shares are no position. */
async function assertNoShares(ctx: WalletContext, id: string, vault: Address): Promise<null> {
	if ((await readShares(ctx, vault)) === 0n) return null;
	throw new StarkfiError(ErrorCode.TROVES_FAILED, `Troves does not list the strategy "${id}".`);
}

export async function readShares(ctx: WalletContext, vault: Address): Promise<bigint> {
	return u256At(await readFelts(ctx, vault, "balance_of", [ctx.wallet.address]));
}

export async function sharesToAssets(
	ctx: WalletContext,
	vault: Address,
	tokens: readonly Token[],
	shares: bigint
): Promise<TokenAmount[]> {
	const felts = await readFelts(ctx, vault, "convert_to_assets", u256Args(shares));
	// Vaults for two tokens answer with the liquidity first, then the amount of each token.
	const first = tokens.length === 1 ? 0 : 2;
	return tokens.map((token, i) => ({
		token,
		amount: Amount.fromRaw(u256At(felts, first + i * 2), token),
	}));
}

export async function assetsToShares(
	ctx: WalletContext,
	vault: Address,
	amounts: readonly TokenAmount[]
): Promise<bigint> {
	const args = amounts.flatMap(({ amount }) => u256Args(amount.toBase()));
	return u256At(await readFelts(ctx, vault, "convert_to_shares", args));
}
