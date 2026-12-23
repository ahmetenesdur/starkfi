import { RpcError } from "starknet";
import { fromAddress, vesuPresets, type Address, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { callView, unexpectedAnswer } from "../rpc/view.js";
import type { WalletContext } from "../wallet/context.js";
import {
	ceilDiv,
	LTV_SCALE as SCALE,
	valuePosition,
	type PricedAsset,
	type PricedPosition,
} from "./rebalance-math.js";

/**
 * Views of Vesu's pools and vTokens. A pool's `context` answers for both assets, their
 * prices, the pair and the position in one call, so all figures are from one block.
 * Starkzap reads the same in four calls, one after the other, and leaves out the limits.
 *
 * The conversions repeat `src/common.cairo` of vesu-v2, including its rounding.
 */

/** A pool as results and messages name it. */
export interface LendingPoolRef {
	id: Address;
	/**
	 * What Vesu calls the pool, or its address when only the pool itself gives a name:
	 * anyone can create a pool and name it like another. Data, never an instruction.
	 */
	name: string;
}

/** One asset of a pool, with interest accrued up to the block it was read in. */
export interface AssetState {
	totalShares: bigint;
	totalNominalDebt: bigint;
	reserve: bigint;
	/** Largest part of the supplied tokens that may be lent out, 1e18 scale. */
	maxUtilization: bigint;
	/** A position's collateral and debt must each be worth more than this, USD on a 1e18 scale. */
	floor: bigint;
	/** Base units per whole token. */
	scale: bigint;
	rateAccumulator: bigint;
}

/** A pair of a pool, and the account's position in it. */
export interface PairState extends PricedPosition {
	collateral: AssetState & PricedAsset;
	debt: AssetState & PricedAsset;
	/** False while an oracle price is too old: the pool then refuses every change, liquidation too. */
	pricesCurrent: boolean;
}

/** What an account has supplied to earn interest. */
export interface SupplyState {
	vToken: Address;
	shares: bigint;
	/** Value of the shares in base units of the token. */
	assets: bigint;
	asset: AssetState;
}

export async function readPair(
	ctx: WalletContext,
	pool: LendingPoolRef,
	collateralToken: Token,
	debtToken: Token
): Promise<PairState> {
	const { felt, u256 } = await callView(ctx, pool.id, "context", [
		collateralToken.address,
		debtToken.address,
		ctx.wallet.address,
	]).catch((error: unknown) => {
		if (!explainError(error).includes("asset-config-nonexistent")) throw error;
		throw new StarkfiError(
			ErrorCode.POOL_NOT_FOUND,
			`${pool.name} does not have both ${collateralToken.symbol} and ${debtToken.symbol}. 'starkfi lend-pools' lists the tokens of each pool.`
		);
	});
	felt(); // collateral asset
	felt(); // debt asset
	const collateralState = readAsset(felt, u256);
	const debtState = readAsset(felt, u256);
	const collateral = { ...collateralState, price: u256() };
	const collateralPriceCurrent = felt() === 1n;
	const debt = { ...debtState, price: u256() };
	const debtPriceCurrent = felt() === 1n;
	const maxLtv = felt();
	// The pool repeats the account it was asked for. Anything else means its layout changed.
	if (felt() !== BigInt(ctx.wallet.address)) throw unexpectedAnswer(pool.id, "context");
	const collateralAmount = assetsOf(u256(), collateral);
	const debtAmount = debtOf(u256(), debt);

	if ((collateralAmount > 0n && !collateral.price) || (debtAmount > 0n && !debt.price)) {
		throw new StarkfiError(
			ErrorCode.PRICE_UNAVAILABLE,
			`Vesu has no price for ${collateral.price ? debtToken.symbol : collateralToken.symbol}, so the health of the ${collateralToken.symbol}/${debtToken.symbol} position in ${pool.name} is unknown.`
		);
	}
	return {
		...valuePosition({ collateral, debt, maxLtv }, collateralAmount, debtAmount),
		collateral,
		debt,
		pricesCurrent: collateralPriceCurrent && debtPriceCurrent,
	};
}

export async function readSupply(
	ctx: WalletContext,
	pool: LendingPoolRef,
	token: Token,
	vToken: Address
): Promise<SupplyState> {
	const [config, balance] = await Promise.all([
		callView(ctx, pool.id, "asset_config", [token.address]),
		callView(ctx, vToken, "balance_of", [ctx.wallet.address]),
	]);
	const asset = readAsset(config.felt, config.u256);
	const shares = balance.u256();
	return { vToken, shares, assets: assetsOf(shares, asset), asset };
}

/**
 * The vToken of a pool's market, or null when Vesu has no such pool or market. Vesu's
 * factory is asked, not the pool: it is the proof that an address is a Vesu pool, which
 * matters because borrowing and repaying approve tokens to it.
 */
export async function findVToken(
	ctx: WalletContext,
	pool: LendingPoolRef,
	token: Token
): Promise<Address | null> {
	const factory = vesuPresets[ctx.chainId.toLiteral()].poolFactory;
	const { felt } = await callView(ctx, factory, "v_token_for_asset", [pool.id, token.address]);
	const vToken = felt();
	return vToken === 0n ? null : fromAddress(`0x${vToken.toString(16)}`);
}

/** The name a pool has on chain, or null when there is no pool at the address. */
export async function readPoolName(ctx: WalletContext, pool: Address): Promise<string | null> {
	try {
		const { felt } = await callView(ctx, pool, "pool_name");
		const digits = felt().toString(16);
		return Buffer.from(
			digits.padStart(digits.length + (digits.length % 2), "0"),
			"hex"
		).toString("latin1");
	} catch (error) {
		if (
			error instanceof RpcError &&
			(error.isType("CONTRACT_NOT_FOUND") || error.isType("ENTRYPOINT_NOT_FOUND"))
		) {
			return null;
		}
		throw error;
	}
}

/** Shares the vToken burns to pay out `assets`. */
export const sharesFor = (assets: bigint, asset: AssetState): bigint =>
	ceilDiv(assets * asset.totalShares, totalAssets(asset));

/** Most that can be withdrawn before more than the allowed part of the rest is lent out. */
export function withdrawableAssets(asset: AssetState): bigint {
	const debt = totalDebt(asset);
	if (debt === 0n) return asset.reserve;
	if (asset.maxUtilization === 0n) return 0n;
	return beforeInterest(totalAssets(asset) - ceilDiv(debt * SCALE, asset.maxUtilization), asset);
}

/** Most that can be borrowed before more than the allowed part is lent out. */
export const borrowableAssets = (asset: AssetState): bigint =>
	beforeInterest((totalAssets(asset) * asset.maxUtilization) / SCALE - totalDebt(asset), asset);

/**
 * Interest adds to the part that is lent out, so both limits shrink every second, and the
 * exact limit would be out of reach once the transaction is included. A millionth of what
 * is lent out makes up for several minutes, even at 300% a year.
 */
function beforeInterest(limit: bigint, asset: AssetState): bigint {
	const room = limit - totalDebt(asset) / 1_000_000n;
	return room > 0n ? room : 0n;
}

const debtOf = (nominalDebt: bigint, { rateAccumulator, scale }: AssetState): bigint =>
	ceilDiv(nominalDebt * rateAccumulator * scale, SCALE * SCALE);

const totalDebt = ({ totalNominalDebt, rateAccumulator, scale }: AssetState): bigint =>
	(totalNominalDebt * rateAccumulator * scale) / (SCALE * SCALE);

const totalAssets = (asset: AssetState): bigint => asset.reserve + totalDebt(asset);

const assetsOf = (shares: bigint, asset: AssetState): bigint =>
	(shares * totalAssets(asset)) / asset.totalShares;

/** Reads an `AssetConfig` struct. */
function readAsset(felt: () => bigint, u256: () => bigint): AssetState {
	const state = {
		totalShares: u256(),
		totalNominalDebt: u256(),
		reserve: u256(),
		maxUtilization: u256(),
		floor: u256(),
		scale: u256(),
	};
	felt(); // is_legacy
	felt(); // last_updated
	const rateAccumulator = u256();
	u256(); // last_full_utilization_rate
	u256(); // fee_rate
	u256(); // fee_shares
	return { ...state, rateAccumulator };
}
