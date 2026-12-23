import { Amount, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { sameAddress } from "../../lib/validation.js";
import { isToken, resolveToken } from "../tokens/tokens.js";
import type { TokenAmount } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { fetchPositions, type PositionEntry } from "./api.js";
import { readPair, readSupply, type LendingPoolRef, type PairState } from "./contracts.js";
import { classifyRisk, presentHealth } from "./health.js";
import { resolveLendingPool, verifiedPool } from "./pools.js";
import { fixedHealthFactor, fixedHealthFactorToNumber, LTV_SCALE } from "./rebalance-math.js";

export interface LendingPosition {
	pool: LendingPoolRef;
	/** "earn": supplied for interest. "borrow": collateral, usually with debt against it. */
	type: "earn" | "borrow";
	/** The supplied tokens, or the collateral. */
	collateral: TokenAmount;
	/** null for "earn"; a zero amount when a loan is repaid and only its collateral is left. */
	debt: TokenAmount | null;
	/** Collateral value × max LTV / debt value. Vesu liquidates below 1. null without debt. */
	healthFactor: number | null;
	/** USD price of the collateral token at which Vesu liquidates, if the debt keeps its price. */
	liquidationPrice: number | null;
	/** Exact figures behind the ratios, and the pool's limits; null for "earn". */
	values: PairState | null;
	/** False while Vesu's own prices are too old. The ratios may then be wrong. */
	pricesCurrent: boolean;
}

/** Every field narrows the selection; an empty filter selects all positions. */
export interface LendingPositionFilter {
	pool?: string;
	collateralToken?: string;
	borrowToken?: string;
}

/** The account's positions: Vesu's API says where they are, the chain how large they are now. */
export async function getLendingPositions(
	ctx: WalletContext,
	{ pool, collateralToken, borrowToken }: LendingPositionFilter = {}
): Promise<LendingPosition[]> {
	if (pool && collateralToken && borrowToken) {
		// The chain alone can answer this, seconds before the API knows of a change.
		const position = await getLendingPosition(ctx, { pool, collateralToken, borrowToken });
		return position ? [position] : [];
	}

	const [entries, wantedPool] = await Promise.all([
		fetchPositions(ctx),
		pool ? resolveLendingPool(ctx, pool) : undefined,
	]);
	const selected = entries.filter(
		(entry) =>
			(!wantedPool || sameAddress(entry.pool.id, wantedPool.id)) &&
			(!collateralToken || isToken(entry.collateralToken, collateralToken)) &&
			(!borrowToken || (entry.debtToken && isToken(entry.debtToken, borrowToken)))
	);
	if (selected.length === 0 && wantedPool && !(await verifiedPool(ctx, wantedPool))) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Vesu does not list positions in ${wantedPool.id}, a pool it has not verified. Name the collateral token and the borrow token as well to read a loan there from the chain. To see what is supplied there, simulate a withdrawal of "max".`
		);
	}
	const positions = await Promise.all(selected.map((entry) => readEntry(ctx, entry)));
	return positions
		.filter((position) => position !== null)
		.sort(
			(a, b) =>
				a.pool.name.localeCompare(b.pool.name, "en") || a.type.localeCompare(b.type, "en")
		);
}

/** One collateral/debt pair, read from the chain. null when the account has nothing in it. */
export async function getLendingPosition(
	ctx: WalletContext,
	input: Required<LendingPositionFilter>
): Promise<LendingPosition | null> {
	const collateralToken = resolveToken(input.collateralToken, ctx.chainId);
	const debtToken = resolveToken(input.borrowToken, ctx.chainId);
	const pool = await resolveLendingPool(ctx, input.pool);
	return toLoan(
		pool,
		collateralToken,
		debtToken,
		await readPair(ctx, pool, collateralToken, debtToken)
	);
}

/** What the CLI and the MCP server show of a position. */
export function presentLendingPosition(position: LendingPosition) {
	const { pool, type, collateral, debt, healthFactor, liquidationPrice, values } = position;
	return {
		pool: pool.name,
		poolAddress: pool.id,
		type,
		collateral: { amount: collateral.amount.toUnit(), token: collateral.token.symbol },
		debt: debt && { amount: debt.amount.toUnit(), token: debt.token.symbol },
		...(values
			? {
					...presentHealth(values),
					riskLevel: classifyRisk(healthFactor),
					liquidationPriceUsd:
						liquidationPrice && Number(liquidationPrice.toPrecision(6)),
				}
			: { healthFactor }),
		...(position.pricesCurrent
			? {}
			: {
					warning:
						"Vesu's prices for this pair are out of date, so its health may be wrong.",
				}),
	};
}

export function presentLendingPositions(
	{ wallet, network }: WalletContext,
	positions: LendingPosition[]
) {
	return {
		address: wallet.address,
		network,
		positions: positions.map(presentLendingPosition),
	};
}

/** null when the position was closed since the API last looked. */
async function readEntry(
	ctx: WalletContext,
	{ pool, collateralToken: token, vToken, debtToken }: PositionEntry
): Promise<LendingPosition | null> {
	if (debtToken) {
		return toLoan(pool, token, debtToken, await readPair(ctx, pool, token, debtToken));
	}
	const { assets } = await readSupply(ctx, pool, token, vToken);
	if (assets === 0n) return null;
	return {
		pool,
		type: "earn",
		collateral: { token, amount: Amount.fromRaw(assets, token) },
		debt: null,
		healthFactor: null,
		liquidationPrice: null,
		values: null,
		pricesCurrent: true,
	};
}

function toLoan(
	pool: LendingPoolRef,
	collateralToken: Token,
	debtToken: Token,
	state: PairState
): LendingPosition | null {
	const { collateralAmount, debtAmount } = state;
	if (collateralAmount === 0n && debtAmount === 0n) return null;

	const fixed = fixedHealthFactor(state);
	const healthFactor = fixed === null ? null : fixedHealthFactorToNumber(fixed);
	return {
		pool,
		type: "borrow",
		collateral: {
			token: collateralToken,
			amount: Amount.fromRaw(collateralAmount, collateralToken),
		},
		debt: { token: debtToken, amount: Amount.fromRaw(debtAmount, debtToken) },
		healthFactor,
		// The price may fall by the factor that the health factor is above 1.
		liquidationPrice: healthFactor
			? Number(state.collateral.price) / Number(LTV_SCALE) / healthFactor
			: null,
		values: state,
		pricesCurrent: state.pricesCurrent,
	};
}
