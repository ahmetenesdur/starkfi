import { Amount, type Address, type Token } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { feltAt, readFelts, u256Args, u256At } from "../rpc/view.js";
import { isMax, parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import { isToken } from "../tokens/tokens.js";
import { readToken } from "../tokens/unlisted.js";
import type { Operation, TokenAmount } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { fetchTrovesCalls } from "./api.js";
import { checkDepositCalls, checkWithdrawalCalls, unsafe } from "./calls.js";
import { assetsToShares, readShares, sharesToAssets } from "./positions.js";
import { assertKnownVault, findTrovesStrategy, strategyTokens } from "./strategies.js";

export interface TrovesAmounts {
	strategyId: string;
	amount: string;
	/** Default: STRK. */
	token?: string;
	/** For strategies that hold two tokens. The order of the two does not matter. */
	amount2?: string;
	token2?: string;
}

export async function prepareTrovesDeposit(
	ctx: WalletContext,
	input: TrovesAmounts
): Promise<Operation> {
	const strategy = await findTrovesStrategy(ctx, input.strategyId);
	assertKnownVault(strategy);
	if (strategy.closed !== null) throw new StarkfiError(ErrorCode.TROVES_FAILED, strategy.closed);
	// A deposit does not depend on the position, so it may follow other changes to it.
	ctx.changed?.add(positionKey(strategy.id));

	const { id, vault } = strategy;
	const entries = matchTokens(id, await strategyTokens(ctx, strategy), input);
	const [paused, ...spends] = await Promise.all([
		readFelts(ctx, vault, "is_paused"),
		...entries.map(async ({ token, amount, label }) => ({
			token,
			amount: await parseSpend(ctx, amount, token, label),
		})),
	]);
	if (feltAt(paused, 0) !== 0n) {
		throw new StarkfiError(
			ErrorCode.TROVES_FAILED,
			`The vault of the Troves strategy "${id}" is paused and takes no deposits.`
		);
	}

	const { calls, taken } = checkDepositCalls(
		await fetchTrovesCalls(ctx, id, "deposit", baseAmounts(spends)),
		{ vault, account: ctx.wallet.address, limits: spends }
	);
	if (taken.every((amount) => amount === 0n)) throw tooSmall(id);

	const shares = spends.length === 1 ? await previewShares(ctx, vault, taken[0]!) : null;
	if (shares?.amount.isZero()) throw tooSmall(id);
	const deposits = spends.map(({ token }, i) => Amount.fromRaw(taken[i] ?? 0n, token));
	return {
		action: "troves-deposit",
		builder: ctx.wallet.tx().add(...calls),
		spends,
		...(shares ? { receives: [shares] } : {}),
		details: {
			strategyId: id,
			vault,
			...(spends.length === 1
				? { amount: formatAmount(deposits[0]!) }
				: {
						amounts: spends.map(({ amount }) => formatAmount(amount)),
						deposits: deposits.map((amount) => formatAmount(amount)),
					}),
		},
		done: "Deposit confirmed",
		...(spends.length === 1
			? {}
			: {
					note: "The vault takes the two tokens in its current ratio; the rest stays in your wallet.",
				}),
	};
}

/**
 * The least shares a deposit must bring. Vaults for one token follow ERC-4626 and can
 * tell; those for two tokens have no preview.
 */
async function previewShares(
	ctx: WalletContext,
	vault: Address,
	assets: bigint
): Promise<TokenAmount> {
	const [token, preview] = await Promise.all([
		readToken(ctx, vault),
		readFelts(ctx, vault, "preview_deposit", u256Args(assets)),
	]);
	// Yield that arrives before the transaction does makes each share a little more expensive.
	return { token, amount: Amount.fromRaw((u256At(preview) * 999n) / 1000n, token) };
}

export async function prepareTrovesWithdraw(
	ctx: WalletContext,
	input: TrovesAmounts
): Promise<Operation> {
	const strategy = await findTrovesStrategy(ctx, input.strategyId);
	assertKnownVault(strategy);
	const { id, vault } = strategy;
	// The shares are read from the chain, where earlier operations have not happened yet.
	if (ctx.changed?.has(positionKey(id))) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`An earlier operation of this batch already changes the position in the Troves strategy "${id}". Combine withdrawals into one, and send a withdrawal that follows a deposit in a separate transaction.`
		);
	}
	ctx.changed?.add(positionKey(id));
	const tokens = await strategyTokens(ctx, strategy);
	const wanted = parseWithdrawal(id, tokens, input);

	const owned = await readShares(ctx, vault);
	if (owned === 0n) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			`This account has no position in the Troves strategy "${id}".`
		);
	}
	// The API converts amounts into shares with the vault's own rate; so does this.
	const [position, needed] = await Promise.all([
		sharesToAssets(ctx, vault, tokens, owned),
		wanted ? assetsToShares(ctx, vault, wanted) : owned,
	]);
	if (needed === 0n) throw tooSmall(id);
	// Converting a whole position into tokens and back can end a few units above the balance.
	if (needed > owned + owned / 1_000_000n) {
		throw new StarkfiError(
			ErrorCode.INSUFFICIENT_BALANCE,
			`Not enough in the Troves strategy "${id}": ${list(wanted ?? position)} requested, the position is worth ${list(position)}. Use "max" to withdraw all of it.`,
			{ available: position.map(({ amount }) => formatAmount(amount)) }
		);
	}

	const requested = wanted ?? position;
	const call = checkWithdrawalCalls(
		await fetchTrovesCalls(ctx, id, "withdraw", baseAmounts(requested)),
		{ vault, account: ctx.wallet.address }
	);
	// The API converts with the rate of its own moment, so shares may differ by one percent
	// either way. Tokens are not converted: more than requested is never right.
	const mostShares = (needed * 101n) / 100n;
	const [target, most] =
		call.unit === "assets"
			? [requested[0]!.amount.toBase(), requested[0]!.amount.toBase()]
			: [needed, mostShares];
	let { quantity } = call;
	if (quantity > most) throw unsafe("it withdraws more than requested");
	if (call.unit === "shares" && !wanted) quantity = owned;
	// One unit more for rounding, which is all there is to tiny amounts.
	if (quantity + 1n < target - target / 100n) throw unsafe("it withdraws less than requested");
	if (call.unit === "shares") quantity = min(quantity, owned);
	if (quantity === 0n) throw tooSmall(id);

	const expected =
		call.unit === "assets"
			? requested.map(({ token }) => ({ token, amount: Amount.fromRaw(quantity, token) }))
			: await sharesToAssets(ctx, vault, tokens, quantity);
	return {
		action: "troves-withdraw",
		builder: ctx.wallet.tx().add(call.build(quantity)),
		spends: [],
		...(call.delayed ? {} : { receives: expected.map(leastOf).filter(isPositive) }),
		burns: [
			{ address: vault, max: call.unit === "assets" ? min(mostShares, owned) : quantity },
		],
		details: {
			strategyId: id,
			vault,
			amount: wanted ? list(wanted) : "max",
			expected: list(expected),
		},
		done: call.delayed ? "Withdrawal requested" : "Withdrawal confirmed",
		...(call.delayed
			? {
					note: "The tokens do not arrive in this transaction: the vault issues a request, and Troves pays it out by itself. It states 1-2 hours as typical.",
				}
			: tokens.length === 2 && wanted
				? {
						note: "The vault pays both tokens in its current ratio, up to the amounts you named.",
					}
				: {}),
	};
}

/** The amounts to withdraw, or null for the whole position. */
function parseWithdrawal(id: string, tokens: Token[], input: TrovesAmounts): TokenAmount[] | null {
	if (isMax(input.amount)) {
		for (const symbol of [input.token, input.token2]) {
			if (symbol !== undefined && !tokens.some((token) => isToken(token, symbol)))
				throw wrongTokens(id, tokens, `, not ${symbol}.`);
		}
		if (input.amount2 !== undefined && !isMax(input.amount2))
			throw wrongTokens(
				id,
				tokens,
				`. "max" withdraws all of it; leave out the second amount.`
			);
		return null;
	}
	return matchTokens(id, tokens, input).map(({ token, amount, label }) => ({
		token,
		amount: parseAmount(amount, token, label),
	}));
}

interface Entry {
	token: Token;
	amount: string;
	/** Name of the argument, for error messages. */
	label: string;
}

/** Puts what the user typed into the strategy's token order, which the API and the vault use. */
function matchTokens(id: string, tokens: readonly Token[], input: TrovesAmounts): Entry[] {
	const { amount, token = "STRK", amount2, token2 } = input;
	const fail = (reason: string) => wrongTokens(id, tokens, reason);
	const typed = [{ symbol: token, amount, label: "amount" }];
	if (tokens.length === 1) {
		if (amount2 !== undefined || token2 !== undefined)
			throw fail(" only. Leave out the second amount and token.");
	} else {
		if (amount2 === undefined || token2 === undefined) {
			throw fail(
				", so it needs an amount of each. Give the second one as amount2 with token2 (--amount2 and --token2)."
			);
		}
		typed.push({ symbol: token2, amount: amount2, label: "amount2" });
	}

	for (const { symbol } of typed) {
		if (!tokens.some((candidate) => isToken(candidate, symbol)))
			throw fail(`, not ${symbol}. Choose it with token (--token).`);
	}
	return tokens.map((candidate) => {
		const entry = typed.find(({ symbol }) => isToken(candidate, symbol));
		if (!entry) throw fail(`, but both amounts are in ${typed[0]?.symbol}.`);
		return { token: candidate, amount: entry.amount, label: entry.label };
	});
}

function wrongTokens(id: string, tokens: readonly Token[], reason: string): StarkfiError {
	const accepted = tokens.map(({ symbol }) => symbol).join(" and ");
	return new StarkfiError(
		ErrorCode.INVALID_INPUT,
		`The Troves strategy "${id}" holds ${accepted}${reason}`
	);
}

/** The position in `ctx.changed`. */
const positionKey = (id: string) => `troves/${id}`;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const baseAmounts = (amounts: readonly TokenAmount[]) =>
	amounts.map(({ amount }) => amount.toBase());
const list = (amounts: readonly TokenAmount[]) =>
	amounts.map(({ amount }) => formatAmount(amount)).join(" + ");
const isPositive = ({ amount }: TokenAmount) => amount.isPositive();

/** The vault's rate can move a little before the transaction runs. */
const leastOf = ({ token, amount }: TokenAmount): TokenAmount => ({
	token,
	amount: Amount.fromRaw((amount.toBase() * 99n) / 100n, token),
});

function tooSmall(id: string): StarkfiError {
	return new StarkfiError(
		ErrorCode.INVALID_AMOUNT,
		`The amount is too small for the Troves strategy "${id}".`
	);
}
