import { CallData, uint256 } from "starknet";
import { Amount, type Token } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { isMax, parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import { resolveToken } from "../tokens/tokens.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import {
	borrowableAssets,
	readSupply,
	sharesFor,
	withdrawableAssets,
	type LendingPoolRef,
	type SupplyState,
} from "./contracts.js";
import { DEFAULT_WARNING_THRESHOLD, presentHealth } from "./health.js";
import {
	assertAboveMinimum,
	buildRepayment,
	claimPosition,
	compareHealth,
	openPair,
	pairName,
	parseRepayment,
	withHeadroom,
	type LendingPair,
} from "./pair.js";
import { requireVerifiedPool, requireVToken, resolveLendingPool } from "./pools.js";
import {
	borrowAmountForTarget,
	fixedHealthFactor,
	HF_SCALE,
	valuePosition,
	type PositionValues,
} from "./rebalance-math.js";

export async function prepareLendSupply(
	ctx: WalletContext,
	input: { pool: string; amount: string; token: string }
): Promise<Operation> {
	const token = resolveToken(input.token, ctx.chainId);
	const pool = await requireVerifiedPool(ctx, await resolveLendingPool(ctx, input.pool));
	claimPosition(ctx, pool, token);
	const [amount] = await Promise.all([
		parseSpend(ctx, input.amount, token),
		requireVToken(ctx, pool, token),
	]);
	return {
		action: "lend-supply",
		builder: ctx.wallet.tx().lendDeposit({ token, amount, poolAddress: pool.id }),
		spends: [{ token, amount }],
		details: { amount: formatAmount(amount), ...poolFields(pool) },
		done: "Supply confirmed",
	};
}

export async function prepareLendWithdraw(
	ctx: WalletContext,
	input: { pool: string; amount: string; token: string }
): Promise<Operation> {
	const token = resolveToken(input.token, ctx.chainId);
	const pool = await resolveLendingPool(ctx, input.pool);
	const supply = await openSupply(ctx, pool, token);
	const amount = parseWithdrawal(input.amount, pool, token, supply);
	const left = Amount.fromRaw(supply.assets - amount.toBase(), token);

	const builder = ctx.wallet.tx();
	if (left.isZero()) {
		// Giving back the shares leaves no dust. Starkzap's lendWithdrawMax() does the same, but
		// fails for tokens that only serve as collateral: their vToken reports a maximum of zero.
		const { address } = ctx.wallet;
		builder.add({
			contractAddress: supply.vToken,
			entrypoint: "redeem",
			calldata: CallData.compile([uint256.bnToUint256(supply.shares), address, address]),
		});
	} else {
		builder.lendWithdraw({ token, amount, poolAddress: pool.id });
	}
	return {
		action: "lend-withdraw",
		builder,
		spends: [],
		receives: [{ token, amount }],
		burns: [
			{
				address: supply.vToken,
				max: left.isZero() ? supply.shares : sharesFor(amount.toBase(), supply.asset),
			},
		],
		details: {
			amount: formatAmount(amount),
			stillSupplied: formatAmount(left),
			...poolFields(pool),
		},
		done: "Withdrawal confirmed",
		...(isMax(input.amount) && !left.isZero()
			? {
					note: `${pool.name} can pay out no more than this right now, because the rest is lent out. ${formatAmount(left)} stays supplied.`,
				}
			: {}),
	};
}

export async function prepareLendBorrow(
	ctx: WalletContext,
	input: {
		pool: string;
		/** "0" borrows against the collateral that is already in the position. */
		collateralAmount: string;
		collateralToken: string;
		/** "0" only adds collateral. */
		borrowAmount: string;
		borrowToken: string;
		/** Take the collateral out of the account's supplied tokens instead of the wallet. */
		useSupplied?: boolean;
	}
): Promise<Operation> {
	const token = resolveToken(input.collateralToken, ctx.chainId);
	const debtToken = resolveToken(input.borrowToken, ctx.chainId);
	const [adds, borrows] = [!isZero(input.collateralAmount), !isZero(input.borrowAmount)];
	if (!adds && !borrows) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			"Nothing to do: the collateral amount and the borrow amount are both 0."
		);
	}
	const borrowed = borrows
		? parseAmount(input.borrowAmount, debtToken, "borrow amount")
		: Amount.fromRaw(0n, debtToken);
	const named = await resolveLendingPool(ctx, input.pool);
	// Supplied tokens are in the pool already; collateral from the wallet is new to it.
	const pool = adds && !input.useSupplied ? await requireVerifiedPool(ctx, named) : named;

	const [pair, supply, fromWallet] = await Promise.all([
		openPair(ctx, pool, token, debtToken),
		adds && input.useSupplied ? openSupply(ctx, pool, token) : undefined,
		adds && !input.useSupplied
			? parseSpend(ctx, input.collateralAmount, token, "collateral amount")
			: undefined,
	]);
	const collateral = supply
		? parseWithdrawal(input.collateralAmount, pool, token, supply)
		: (fromWallet ?? Amount.fromRaw(0n, token));

	const { state } = pair;
	const after = valuePosition(
		state,
		state.collateralAmount + collateral.toBase(),
		state.debtAmount + borrowed.toBase()
	);
	// More collateral always helps; only new debt has to be checked.
	if (borrows) assertCanBorrow(pair, borrowed, after);
	const { details, warning } = compareHealth(state, after);

	const builder = ctx.wallet.tx();
	// Exactly the collateral asked for. Starkzap's `useEarnPosition` would redeem everything
	// the user has supplied and add it on top of this amount.
	if (supply) builder.lendWithdraw({ token, amount: collateral, poolAddress: pool.id });
	builder.lendBorrow({
		collateralToken: token,
		debtToken,
		amount: borrowed,
		collateralAmount: collateral,
		poolAddress: pool.id,
	});
	return {
		action: "lend-borrow",
		builder,
		spends: fromWallet ? [{ token, amount: collateral }] : [],
		receives: borrows ? [{ token: debtToken, amount: borrowed }] : [],
		...(supply
			? {
					passes: [{ token, amount: collateral }],
					burns: [
						{
							address: supply.vToken,
							max: sharesFor(collateral.toBase(), supply.asset),
						},
					],
				}
			: {}),
		details: {
			borrowed: formatAmount(borrowed),
			collateralAdded: formatAmount(collateral),
			...(adds ? { collateralFrom: supply ? "supplied tokens" : "wallet" } : {}),
			...poolFields(pool),
			...details,
		},
		done: borrows ? "Borrow confirmed" : "Collateral added",
		...(warning ? { note: warning } : {}),
	};
}

export async function prepareLendRepay(
	ctx: WalletContext,
	input: { pool: string; amount: string; token: string; collateralToken: string }
): Promise<Operation> {
	const token = resolveToken(input.token, ctx.chainId);
	const collateralToken = resolveToken(input.collateralToken, ctx.chainId);
	const pool = await resolveLendingPool(ctx, input.pool);
	const pair = await openPair(ctx, pool, collateralToken, token);
	const { state } = pair;
	const repayment = await parseRepayment(ctx, pair, input.amount);
	const { repaid, offered } = repayment;

	const after = valuePosition(state, state.collateralAmount, state.debtAmount - repaid.toBase());
	assertAboveMinimum(pair, after, 'Repay everything with "max", or a smaller amount.');
	const { details, warning } = compareHealth(state, after);
	const collateral = Amount.fromRaw(after.collateralAmount, collateralToken);
	const note =
		after.debtAmount === 0n && !collateral.isZero()
			? `This pays the debt, but ${formatAmount(collateral)} of collateral stays in the pool. Closing the position takes it out.`
			: warning;
	return {
		action: "lend-repay",
		builder: buildRepayment(ctx, pair, repayment),
		spends: [{ token, amount: offered }],
		details: {
			repaid: formatAmount(repaid),
			debtLeft: formatAmount(Amount.fromRaw(after.debtAmount, token)),
			...poolFields(pool),
			...details,
		},
		done: "Repayment confirmed",
		...(note ? { note } : {}),
	};
}

/** Repays all debt and takes out all collateral in one transaction. */
export async function prepareLendClose(
	ctx: WalletContext,
	input: { pool: string; collateralToken: string; borrowToken: string }
): Promise<Operation> {
	const collateralToken = resolveToken(input.collateralToken, ctx.chainId);
	const debtToken = resolveToken(input.borrowToken, ctx.chainId);
	const pool = await resolveLendingPool(ctx, input.pool);
	const pair = await openPair(ctx, pool, collateralToken, debtToken);
	const { state } = pair;
	const collateral = Amount.fromRaw(state.collateralAmount, collateralToken);
	if (collateral.isZero() && state.debtAmount === 0n) {
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`The account has no ${pairName(pair)} position in ${pool.name}.`
		);
	}
	const payable = Amount.fromRaw(withdrawableAssets(state.collateral), collateralToken);
	if (collateral.gt(payable)) {
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`${pool.name} can pay out no more than ${formatAmount(payable)} right now, and the ${pairName(pair)} position holds ${formatAmount(collateral)}. Repay the debt now and close the position later.`,
			{ available: payable.toUnit() }
		);
	}

	const nothing = Amount.fromRaw(0n, debtToken);
	const repayment =
		state.debtAmount === 0n
			? { repaid: nothing, offered: nothing }
			: await parseRepayment(ctx, pair, "max");
	const { repaid, offered } = repayment;
	return {
		action: "lend-close",
		builder: buildRepayment(
			ctx,
			pair,
			repayment,
			Amount.fromRaw(withHeadroom(state.collateralAmount), collateralToken)
		),
		spends: offered.isZero() ? [] : [{ token: debtToken, amount: offered }],
		receives: [{ token: collateralToken, amount: collateral }],
		details: {
			repaid: formatAmount(repaid),
			withdrawn: formatAmount(collateral),
			...poolFields(pool),
		},
		done: "Position closed",
	};
}

const poolFields = ({ id, name }: LendingPoolRef) => ({ pool: name, poolAddress: id });
const isZero = (amount: string): boolean => /^0+(\.0+)?$/.test(amount.trim());

function assertCanBorrow(pair: LendingPair, borrowed: Amount, after: PositionValues): void {
	const { pool, collateralToken, debtToken, state } = pair;
	if (state.maxLtv === 0n) {
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`${pool.name} does not lend ${debtToken.symbol} against ${collateralToken.symbol}.`
		);
	}
	const lendable = Amount.fromRaw(borrowableAssets(state.debt), debtToken);
	if (borrowed.gt(lendable)) {
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`${pool.name} can lend out no more than ${formatAmount(lendable)} right now, and you asked for ${formatAmount(borrowed)}.`,
			{ available: lendable.toUnit() }
		);
	}
	assertAboveMinimum(pair, after, "Use a larger amount.");

	const healthFactor = fixedHealthFactor(after);
	// At exactly 1 the interest of the next second is enough for a liquidation.
	if (healthFactor === null || healthFactor > HF_SCALE) return;
	const room = borrowAmountForTarget(
		{ ...state, collateralValue: after.collateralValue },
		DEFAULT_WARNING_THRESHOLD
	);
	const { debtValue } = valuePosition(state, after.collateralAmount, state.debtAmount + room);
	const suggested = Amount.fromRaw(debtValue > state.debt.floor ? room : 0n, debtToken);
	const health = presentHealth(after);
	throw new StarkfiError(
		ErrorCode.LENDING_FAILED,
		`Borrowing ${formatAmount(borrowed)} against ${collateralToken.symbol} in ${pool.name} would bring the health factor to ${health.healthFactor}, and Vesu liquidates positions below 1. ` +
			(suggested.isZero()
				? "Add more collateral."
				: `Add collateral, or borrow at most ${formatAmount(suggested)} to stay at ${DEFAULT_WARNING_THRESHOLD}.`),
		{ ...health, suggestedAmount: suggested.toUnit() }
	);
}

/** Reads supplied tokens to take some of them out. */
async function openSupply(
	ctx: WalletContext,
	pool: LendingPoolRef,
	token: Token
): Promise<SupplyState> {
	claimPosition(ctx, pool, token);
	return readSupply(ctx, pool, token, await requireVToken(ctx, pool, token));
}

/** Amount to take out of the supplied tokens: no more than is there, and can be paid out now. */
function parseWithdrawal(
	input: string,
	pool: LendingPoolRef,
	token: Token,
	{ assets, asset }: SupplyState
): Amount {
	const supplied = Amount.fromRaw(assets, token);
	const limit = withdrawableAssets(asset);
	const payable = limit < assets ? Amount.fromRaw(limit, token) : supplied;
	const amount = isMax(input) ? payable : parseAmount(input, token);

	if (supplied.isZero()) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			`The account has no ${token.symbol} supplied to ${pool.name}.`,
			{ token: token.symbol, available: "0" }
		);
	}
	if (amount.gt(supplied)) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			`Not enough ${token.symbol} supplied to ${pool.name}: ${formatAmount(amount)} needed, ${formatAmount(supplied)} available.`,
			{ token: token.symbol, needed: amount.toUnit(), available: supplied.toUnit() }
		);
	}
	if (payable.isZero() || amount.gt(payable)) {
		throw new StarkfiError(
			ErrorCode.LENDING_FAILED,
			`${pool.name} can pay out no more than ${formatAmount(payable)} right now, because the rest is lent out. Take out less, or try again later.`,
			{ available: payable.toUnit(), supplied: supplied.toUnit() }
		);
	}
	return amount;
}
