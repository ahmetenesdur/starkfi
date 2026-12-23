import { Amount, type Address, type Token } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { getGasTokenPrices } from "../price/price.js";
import type { WalletContext } from "../wallet/context.js";
import { isMax, parseAmount } from "./amount.js";
import { listTokens } from "./tokens.js";

export interface Balances {
	amounts: Map<Address, Amount>;
	/** Tokens whose contract did not answer. They must be shown as unknown, not as zero. */
	unavailable: Token[];
}

/** The account's balances of the given tokens, all of them by default. */
export async function getBalances(
	{ wallet, chainId }: Pick<WalletContext, "wallet" | "chainId">,
	tokens: readonly Token[] = listTokens(chainId)
): Promise<Balances> {
	const balances: Balances = { amounts: new Map(), unavailable: [] };
	await Promise.all(
		tokens.map(async (token) => {
			try {
				balances.amounts.set(token.address, await wallet.balanceOf(token));
			} catch (error) {
				// An unreachable node fails every token; one faulty contract must not.
				if (error instanceof StarkfiError) throw error;
				balances.unavailable.push(token);
			}
		})
	);
	return balances;
}

/**
 * Kept back when "max" is spent of the token that also pays network fees. A swap
 * costs up to $0.20 and a large batch $0.80 (2026-12), and the paymaster asks for
 * up to three times its estimate before it refunds the rest.
 */
const FEE_RESERVE_USD = 1;

/**
 * Parses the amount of a token the user wants to spend: a decimal number, or
 * "max" for everything they have. Throws when the account holds less.
 */
export async function parseSpend(
	ctx: WalletContext,
	input: string,
	token: Token,
	label = "amount"
): Promise<Amount> {
	const amount = isMax(input) ? null : parseAmount(input, token, label);
	const onChain = await ctx.wallet.balanceOf(token);
	const balance = Amount.fromRaw(
		onChain.toBase() + (ctx.pending?.get(BigInt(token.address)) ?? 0n),
		token
	);

	if (amount) {
		if (balance.lt(amount)) {
			throw new StarkfiError(
				ErrorCode.INSUFFICIENT_BALANCE,
				`Not enough ${token.symbol}: ${formatAmount(amount)} needed, ${formatAmount(balance)} available.`,
				{ token: token.symbol, needed: amount.toUnit(), available: balance.toUnit() }
			);
		}
		return amount;
	}

	const reserve = await feeReserve(ctx, token);
	const spendable = balance.toBase() - reserve;
	if (spendable <= 0n) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			balance.isZero()
				? `The account holds no ${token.symbol}.`
				: `The account holds ${formatAmount(balance)}, which is needed for network fees.`
		);
	}
	return Amount.fromRaw(spendable, token);
}

/** Base units of a token to keep back for network fees: 0 unless it is the one that pays them. */
export async function feeReserve(
	{ fees }: Pick<WalletContext, "fees">,
	token: Token
): Promise<bigint> {
	const paysFees =
		(fees.mode === "direct" && token.symbol === "STRK") ||
		(fees.mode === "gasless" && token.symbol === fees.token);
	if (!paysFees) return 0n;
	const { [token.symbol]: price } = await getGasTokenPrices([token.symbol]);
	const units = (FEE_RESERVE_USD / price!).toFixed(token.decimals);
	return Amount.parse(units, token).toBase();
}
