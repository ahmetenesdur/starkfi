import {
	Amount,
	TongoConfidential,
	type Address,
	type Call,
	type ConfidentialState,
	type Token,
} from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseAddress, sameAddress } from "../../lib/validation.js";
import { isMax, parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import { tokenAt } from "../tokens/tokens.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { parseTongoRecipient, type RecipientInput } from "./address.js";
import {
	assertTongoToken,
	defaultTongoContract,
	readTongoContract,
	toTongoUnits,
	type TongoContract,
} from "./contract.js";
import { speedUpDecryption } from "./decrypt.js";
import { findTongoKey, type TongoKeySource } from "./key.js";

export interface ConfidentialBalance {
	token: Token;
	/** Can be spent. */
	balance: Amount;
	/** Received, but only spendable after a rollover. */
	pending: Amount;
	/** Where others send confidential transfers to. */
	address: string;
}

/** null when no Tongo key is set up on this machine. */
export async function getConfidentialBalance(
	ctx: WalletContext
): Promise<ConfidentialBalance | null> {
	const source = findTongoKey();
	if (!source) return null;
	const { tongo, token, balance, pending } = await openAccount(
		ctx,
		await openContract(ctx, source),
		source
	);
	return { token, balance, pending, address: tongo.address };
}

/** The JSON form of a balance, the same in the CLI and the MCP server. */
export function presentConfidentialBalance(result: ConfidentialBalance | null) {
	const { token, balance, pending, address } = result ?? notConfigured();
	return {
		address,
		token: token.symbol,
		balance: balance.toUnit(),
		pending: pending.toUnit(),
	};
}

export async function prepareConfidentialFund(
	ctx: WalletContext,
	input: { amount: string; token?: string }
): Promise<Operation> {
	const source = findTongoKey() ?? notConfigured();
	const contract = await openContract(ctx, source, input.token);
	const { token, rate } = contract;

	let amount = await parseSpend(ctx, input.amount, token);
	const remainder = amount.toBase() % rate;
	if (isMax(input.amount) && amount.toBase() > remainder) {
		amount = Amount.fromRaw(amount.toBase() - remainder, token);
	}
	toTongoUnits(amount, contract);

	const { tongo } = await createTongo(ctx, contract, source);
	return {
		action: "confidential-fund",
		builder: ctx.wallet.tx().add(...(await tongo.fund({ amount, sender: ctx.wallet.address }))),
		spends: [{ token, amount }],
		details: { amount: formatAmount(amount), confidentialAddress: tongo.address },
		done: "Confidential account funded",
	};
}

export async function prepareConfidentialTransfer(
	ctx: WalletContext,
	input: RecipientInput & { amount: string; token?: string }
): Promise<Operation> {
	const recipient = parseTongoRecipient(input);
	const { tongo, token, amount, pending } = await openForSpending(ctx, input);
	if (recipient.address === tongo.address) {
		throw new StarkfiError(
			ErrorCode.INVALID_ADDRESS,
			"The recipient is your own confidential account."
		);
	}
	return {
		action: "confidential-transfer",
		builder: ctx.wallet.tx().add(
			...(await tongo.transfer({
				amount,
				to: { x: recipient.x, y: recipient.y },
				sender: ctx.wallet.address,
			}))
		),
		// No public token moves, but the user gives this up, so their limits count it.
		spends: [{ token, amount }],
		recipients: [recipient.address],
		details: { amount: formatAmount(amount), to: recipient.address },
		done: "Confidential transfer confirmed",
		note: [
			"The recipient can spend it after a rollover. Compare the address with theirs: a Tongo address has no checksum, so a typo can go unnoticed.",
			pendingNote(pending),
		]
			.filter(Boolean)
			.join(" "),
	};
}

export async function prepareConfidentialWithdraw(
	ctx: WalletContext,
	input: { amount: string; to?: string; token?: string }
): Promise<Operation> {
	const to = parsePublicRecipient(ctx, input.to);
	const { tongo, token, amount, pending } = await openForSpending(ctx, input);
	return payOut(ctx, {
		action: "confidential-withdraw",
		calls: await tongo.withdraw({ amount, to, sender: ctx.wallet.address }),
		token,
		amount,
		to,
		done: "Confidential withdrawal confirmed",
		note: pendingNote(pending),
	});
}

export async function prepareConfidentialRagequit(
	ctx: WalletContext,
	input: { to?: string } = {}
): Promise<Operation> {
	const to = parsePublicRecipient(ctx, input.to);
	const source = findTongoKey() ?? notConfigured();
	const contract = await openContract(ctx, source);
	const { tongo, token, balance, pending } = await openAccount(ctx, contract, source);
	if (balance.isZero()) throw nothingToSpend(balance, pending);
	return payOut(ctx, {
		action: "confidential-ragequit",
		calls: await tongo.ragequit({ to, sender: ctx.wallet.address }),
		token,
		amount: balance,
		to,
		done: "Entire confidential balance withdrawn",
		note: pending.isZero()
			? undefined
			: `The pending ${formatAmount(pending)} is not included. Roll it over with conf-rollover, then withdraw it.`,
	});
}

export async function prepareConfidentialRollover(ctx: WalletContext): Promise<Operation> {
	const source = findTongoKey() ?? notConfigured();
	const contract = await openContract(ctx, source);
	const { tongo, token, balance, pending } = await openAccount(ctx, contract, source);
	if (pending.isZero()) {
		throw new StarkfiError(
			ErrorCode.CONFIDENTIAL_FAILED,
			`There is no pending balance to roll over. ${formatAmount(balance)} can be spent already.`
		);
	}
	return {
		action: "confidential-rollover",
		builder: ctx.wallet.tx().add(...(await tongo.rollover({ sender: ctx.wallet.address }))),
		spends: [],
		details: {
			amount: formatAmount(pending),
			balanceAfter: formatAmount(Amount.fromRaw(balance.toBase() + pending.toBase(), token)),
		},
		done: "Pending balance is now spendable",
	};
}

function notConfigured(): never {
	throw new StarkfiError(
		ErrorCode.CONFIDENTIAL_NOT_CONFIGURED,
		"Confidential transfers are not set up. The user has to run 'starkfi conf-setup' in a terminal; the Tongo key it asks for must not be given to anyone, an AI assistant included."
	);
}

async function openContract(
	ctx: WalletContext,
	{ contractAddress }: TongoKeySource,
	expectedToken?: string
): Promise<TongoContract> {
	const contract = await readTongoContract(ctx, contractAddress ?? defaultTongoContract(ctx));
	assertTongoToken(contract, expectedToken, ctx.chainId);
	return contract;
}

async function createTongo(
	{ wallet }: WalletContext,
	{ address }: TongoContract,
	source: TongoKeySource
): Promise<{ tongo: TongoConfidential }> {
	const privateKey = await source.unlock();
	const tongo = await TongoConfidential.create({
		privateKey,
		contractAddress: address,
		provider: wallet.getProvider(),
	});
	speedUpDecryption(tongo, privateKey);
	return { tongo };
}

interface ConfidentialAccount {
	tongo: TongoConfidential;
	token: Token;
	balance: Amount;
	pending: Amount;
}

async function openAccount(
	ctx: WalletContext,
	contract: TongoContract,
	source: TongoKeySource
): Promise<ConfidentialAccount> {
	const { tongo } = await createTongo(ctx, contract, source);
	const state: ConfidentialState = await tongo.getState();
	const { token, rate } = contract;
	return {
		tongo,
		token,
		balance: Amount.fromRaw(state.balance * rate, token),
		pending: Amount.fromRaw(state.pending * rate, token),
	};
}

/** Parses an amount paid from the confidential balance: a decimal number, or "max". */
async function openForSpending(
	ctx: WalletContext,
	input: { amount: string; token?: string }
): Promise<ConfidentialAccount & { amount: Amount }> {
	const source = findTongoKey() ?? notConfigured();
	const contract = await openContract(ctx, source, input.token);
	const requested = isMax(input.amount) ? null : parseAmount(input.amount, contract.token);
	if (requested) toTongoUnits(requested, contract);

	const account = await openAccount(ctx, contract, source);
	const { balance, pending } = account;
	if (balance.isZero() || (requested && balance.lt(requested))) {
		throw nothingToSpend(balance, pending, requested);
	}
	return { ...account, amount: requested ?? balance };
}

function nothingToSpend(
	balance: Amount,
	pending: Amount,
	requested: Amount | null = null
): StarkfiError {
	const needed = requested ? `${formatAmount(requested)} needed, ` : "";
	const advice = pending.isZero() ? "Add funds with conf-fund." : (pendingNote(pending) ?? "");
	return new StarkfiError(
		ErrorCode.INSUFFICIENT_BALANCE,
		`Not enough in the confidential account: ${needed}${formatAmount(balance)} available. ${advice}`
	);
}

function pendingNote(pending: Amount): string | undefined {
	return pending.isZero()
		? undefined
		: `Another ${formatAmount(pending)} is pending; conf-rollover makes it spendable.`;
}

/** The Starknet account a withdrawal goes to; the user's own by default. */
function parsePublicRecipient({ wallet, chainId }: WalletContext, to?: string): Address {
	if (to === undefined) return wallet.address;
	const address = parseAddress(to, "recipient address");
	const contract = tokenAt(address, chainId);
	if (contract) {
		throw new StarkfiError(
			ErrorCode.INVALID_ADDRESS,
			`${address} is the ${contract.symbol} token contract. Tokens sent there cannot be recovered.`
		);
	}
	return address;
}

/** Confidential funds that become public tokens again, in the user's account or another. */
function payOut(
	{ wallet }: WalletContext,
	{
		action,
		calls,
		token,
		amount,
		to,
		done,
		note,
	}: {
		action: string;
		calls: Call[];
		token: Token;
		amount: Amount;
		to: Address;
		done: string;
		note: string | undefined;
	}
): Operation {
	const own = sameAddress(to, wallet.address);
	return {
		action,
		builder: wallet.tx().add(...calls),
		...(own
			? { spends: [], receives: [{ token, amount }] }
			: { spends: [{ token, amount }], recipients: [to] }),
		details: { amount: formatAmount(amount), to: own ? "own account" : to },
		done,
		...(note ? { note } : {}),
	};
}
