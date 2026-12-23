import { hash } from "starknet";
import type { ChainId } from "starkzap";
import { formatUnits } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { tokenAt } from "../tokens/tokens.js";
import type { Operation, TokenAmount } from "./operation.js";

/** A contract event with the contract that emitted it. */
export interface EmittedEvent {
	contract: string;
	keys: string[];
	data: string[];
}

/** What a transaction does to one account, keyed by token contract address. */
export interface Effects {
	/** Net balance change in base units; negative means the account pays. */
	changes: Map<bigint, bigint>;
	/** Largest allowance the account grants. */
	approvals: Map<bigint, bigint>;
	/** Contracts whose NFTs leave the account. */
	nftsLost: Set<bigint>;
	/** Contracts whose NFTs the account lets someone else take. */
	nftsApproved: Set<bigint>;
}

export interface BalanceChange {
	/** Signed decimal amount; base units for unknown tokens. */
	amount: string;
	/** Symbol, or the contract address of a token StarkFi does not know. */
	token: string;
}

const selector = (name: string) => BigInt(hash.getSelectorFromName(name));
const TRANSFER = selector("Transfer");
const APPROVAL = selector("Approval");
const APPROVAL_FOR_ALL = selector("ApprovalForAll");
const KINDS = [TRANSFER, APPROVAL, APPROVAL_FOR_ALL];

/** A Transfer, Approval or ApprovalForAll event of any token standard. */
interface TokenEvent {
	kind: bigint;
	token: bigint;
	/** Who had the tokens, or allows someone to take them. */
	from: bigint;
	to: bigint;
	/** Amount, or for ApprovalForAll whether it is allowed. NFTs have an id here. */
	value: bigint;
	isNft: boolean;
}

function* tokenEvents(events: Iterable<EmittedEvent>): Generator<TokenEvent> {
	for (const { contract, keys, data } of events) {
		// Contracts that do not flatten their components put the component's selector first.
		const position = keys.findIndex((key) => KINDS.includes(BigInt(key)));
		if (position === -1) continue;
		const indexed = keys.slice(position + 1);

		// All carry (from or owner, to or spender, value). Newer tokens index the first
		// two as keys, older ones put everything in the data.
		const [from, to, low, high] = [...indexed, ...data].map(BigInt);
		if (from === undefined || to === undefined || low === undefined) continue;
		yield {
			kind: BigInt(keys[position]!),
			token: BigInt(contract),
			from,
			to,
			value: low + ((high ?? 0n) << 128n),
			// ERC-721 indexes the token id as well: from, to, id low, id high.
			isNft: indexed.length === 4,
		};
	}
}

export function readEffects(events: Iterable<EmittedEvent>, account: string): Effects {
	const owner = BigInt(account);
	const effects: Effects = {
		changes: new Map(),
		approvals: new Map(),
		nftsLost: new Set(),
		nftsApproved: new Set(),
	};

	for (const { kind, token, from, to, value, isNft } of tokenEvents(events)) {
		if (kind === APPROVAL_FOR_ALL) {
			if (from === owner && value !== 0n) effects.nftsApproved.add(token);
		} else if (isNft) {
			if (from !== owner || to === owner) continue;
			if (kind === TRANSFER) effects.nftsLost.add(token);
			// Approving nobody withdraws an earlier approval.
			else if (to !== 0n) effects.nftsApproved.add(token);
		} else if (kind === APPROVAL) {
			if (from === owner && value > (effects.approvals.get(token) ?? 0n)) {
				effects.approvals.set(token, value);
			}
		} else {
			const change = (to === owner ? value : 0n) - (from === owner ? value : 0n);
			if (change !== 0n) {
				effects.changes.set(token, (effects.changes.get(token) ?? 0n) + change);
			}
		}
	}
	return effects;
}

/** The sum of the transfers of a token from one account to another. */
export function transferred(
	events: Iterable<EmittedEvent>,
	{ token, from, to }: { token: string; from: string; to: string }
): bigint {
	let sum = 0n;
	for (const event of tokenEvents(events)) {
		const isOne =
			event.kind === TRANSFER &&
			event.token === BigInt(token) &&
			event.from === BigInt(from) &&
			event.to === BigInt(to);
		if (isOne) sum += event.value;
	}
	return sum;
}

function describe(address: bigint, base: bigint, chainId: ChainId): string {
	const token = tokenAt(`0x${address.toString(16)}`, chainId);
	return token
		? `${formatUnits(base, token.decimals)} ${token.symbol}`
		: `${base} units of the token at 0x${address.toString(16)}`;
}

/**
 * Refuses a transaction that would do more than the operation declares.
 *
 * Several protocols deliver ready-made calls over HTTP (Fibrous and AVNU routes,
 * Troves deposits). If such an API is wrong or compromised, its calls could move
 * any token. The simulation shows what would really leave the wallet, so StarkFi
 * compares that with what the user asked for before anything is signed.
 */
export function assertDeclaredEffects(
	effects: Effects,
	{
		spends,
		receives = [],
		passes = [],
		burns = [],
	}: Pick<Operation, "spends" | "receives" | "passes" | "burns">,
	chainId: ChainId
): void {
	/** Least net change per token. An operation can both pay and receive one, as in a batch. */
	const floors = new Map<bigint, bigint>();
	const approvable = new Map<bigint, bigint>();
	const add = (totals: Map<bigint, bigint>, { token, amount }: TokenAmount, sign = 1n) => {
		const address = BigInt(token.address);
		totals.set(address, (totals.get(address) ?? 0n) + sign * amount.toBase());
	};
	for (const spend of spends) add(floors, spend, -1n);
	for (const receipt of receives) add(floors, receipt);
	for (const used of [...spends, ...passes]) add(approvable, used);
	const burnable = new Map(burns.map(({ address, max }) => [BigInt(address), max]));

	const problems: string[] = [];
	for (const token of new Set([...effects.changes.keys(), ...floors.keys()])) {
		const change = effects.changes.get(token) ?? 0n;
		const floor = floors.get(token) ?? 0n;
		const burn = burnable.has(token) ? (burnable.get(token) ?? -change) : 0n;
		if (change >= floor - burn) continue;
		problems.push(
			change < 0n
				? `${describe(token, -change, chainId)} would leave your wallet (expected at most ${describe(token, floor < 0n ? -floor : 0n, chainId)})`
				: `only ${describe(token, change, chainId)} would arrive (expected at least ${describe(token, floor, chainId)})`
		);
	}
	for (const [token, approval] of effects.approvals) {
		const limit = approvable.get(token) ?? 0n;
		if (approval > limit) {
			problems.push(
				`a contract would be allowed to take ${describe(token, approval, chainId)} (expected at most ${describe(token, limit, chainId)})`
			);
		}
	}
	for (const contract of effects.nftsLost) {
		if (!burnable.has(contract)) {
			problems.push(`an NFT of 0x${contract.toString(16)} would leave your wallet`);
		}
	}
	for (const contract of effects.nftsApproved) {
		if (!burnable.has(contract)) {
			problems.push(
				`someone would be allowed to take your NFTs of 0x${contract.toString(16)}`
			);
		}
	}

	if (problems.length > 0) {
		throw new StarkfiError(
			ErrorCode.UNSAFE_TRANSACTION,
			`Refusing to sign: the transaction does more than requested. In the simulation, ${problems.join("; ")}. Nothing was sent.`,
			{ problems }
		);
	}
}

/**
 * The changes for display, what is paid first. Unlisted tokens that arrive, or that the
 * operation gives back, are left out: they are vault shares and position NFTs, whose
 * raw units say nothing to a reader.
 */
export function balanceChanges(
	{ changes }: Effects,
	{ burns = [] }: Pick<Operation, "burns">,
	chainId: ChainId
): BalanceChange[] {
	const shares = new Set(burns.map(({ address }) => BigInt(address)));
	return [...changes]
		.filter(
			([address, change]) =>
				change !== 0n &&
				(tokenAt(`0x${address.toString(16)}`, chainId) !== null ||
					(change < 0n && !shares.has(address)))
		)
		.sort(([, a], [, b]) => Number(a > 0n) - Number(b > 0n))
		.map(([address, change]) => {
			const token = tokenAt(`0x${address.toString(16)}`, chainId);
			const amount = token ? formatUnits(change, token.decimals) : change.toString();
			return {
				amount: change > 0n ? `+${amount}` : amount,
				token: token?.symbol ?? `0x${address.toString(16)}`,
			};
		});
}
