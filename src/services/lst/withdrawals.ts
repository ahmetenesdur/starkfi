import { RpcError } from "starknet";
import { Amount, fromAddress, type Address } from "starkzap";
import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { sameAddress } from "../../lib/validation.js";
import { feltAt, readFelts, u256Args, u256At } from "../rpc/view.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { resolveLst, selectLsts, type LstPair } from "./lst.js";

/**
 * Redeeming an LST mints an NFT in Endur's withdrawal queue. The queue pays the
 * assets to the NFT's owner and burns it when someone calls claim_withdrawal.
 * Endur's relayer does that for everyone, but it can leave requests behind (tiny
 * amounts have stayed for months), and then the owner has to do it.
 */
export interface LstWithdrawal extends LstPair {
	requestId: bigint;
	amount: Amount;
	requestedAt: Date;
	/** From here on the contract no longer refuses a claim as too early. */
	claimableBy: Date;
	/** Whether a claim would succeed now. It can before `claimableBy`, if funds are free. */
	claimable: boolean;
}

/** Withdrawals the account has requested and not received, newest first. */
export async function getLstWithdrawals(
	ctx: WalletContext,
	asset?: string
): Promise<LstWithdrawal[]> {
	const withdrawals = await Promise.all(
		selectLsts(asset, ctx.chainId).map(async (pair) => {
			const queue = await withdrawalQueue(ctx, pair);
			const [held, state] = await Promise.all([
				readFelts(ctx, queue, "balance_of", [ctx.wallet.address]),
				readFelts(ctx, queue, "get_queue_state"),
			]);
			const ids = await findRequests(
				ctx,
				queue,
				Number(u256At(held)),
				Number(feltAt(state, 0))
			);
			return Promise.all(ids.map((id) => readWithdrawal(ctx, pair, queue, id)));
		})
	);
	// Redeeming dust can create requests worth nothing; there is nothing to receive for them.
	return withdrawals.flat().filter(({ amount }) => !amount.isZero());
}

async function withdrawalQueue(ctx: WalletContext, { lst }: LstPair): Promise<Address> {
	// Treasury, withdrawal queue, validator registry.
	const config = await readFelts(ctx, lst.address, "get_config");
	return fromAddress(`0x${feltAt(config, 1).toString(16)}`);
}

const FIRST_SCAN = 100;
const LARGEST_SCAN = 1_000;

/**
 * The queue says how many requests an account has, not which. Events would tell,
 * but public nodes need over a minute to search them, so this asks for the owner
 * of each request from the newest on. Most open requests are a few days old and
 * among the first hundred; the loop ends as soon as all are found.
 */
async function findRequests(
	ctx: WalletContext,
	queue: Address,
	count: number,
	newest: number
): Promise<bigint[]> {
	const found: bigint[] = [];
	let size = FIRST_SCAN;
	for (let top = newest; top > 0 && found.length < count;) {
		const ids = Array.from({ length: Math.min(size, top) }, (_, i) => BigInt(top - i));
		const owners = await Promise.all(ids.map((id) => ownerOf(ctx, queue, id)));
		found.push(
			...ids.filter((_, i) => owners[i] != null && sameAddress(owners[i], ctx.wallet.address))
		);
		top -= ids.length;
		size = Math.min(size * 2, LARGEST_SCAN);
	}
	if (found.length < count) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`Endur's queue reports ${count} open requests, but only ${found.length} could be found. One may have been paid out just now: try again.`
		);
	}
	return found;
}

/** The owner of a request, or null when it was paid out or never existed. */
async function ownerOf(ctx: WalletContext, queue: Address, id: bigint): Promise<string | null> {
	try {
		const owner = await readFelts(ctx, queue, "owner_of", u256Args(id));
		return `0x${feltAt(owner, 0).toString(16)}`;
	} catch (error) {
		if (explainError(error).includes("invalid token ID")) return null;
		throw error;
	}
}

async function readWithdrawal(
	ctx: WalletContext,
	pair: LstPair,
	queue: Address,
	requestId: bigint
): Promise<LstWithdrawal> {
	const id = [requestId.toString()];
	const [request, claimable] = await Promise.all([
		readFelts(ctx, queue, "get_request_info", id),
		// Anyone may claim for the owner, so a dry call answers whether it would work.
		readFelts(ctx, queue, "claim_withdrawal", id).then(
			() => true,
			(error: unknown) => {
				if (error instanceof RpcError && error.isType("CONTRACT_ERROR")) return false;
				throw error;
			}
		),
	]);
	// Assets (u256), shares (u256), claimed, time of the request, claim time.
	return {
		...pair,
		requestId,
		amount: Amount.fromRaw(u256At(request, 0), pair.asset),
		requestedAt: new Date(Number(feltAt(request, 5)) * 1000),
		claimableBy: new Date(Number(feltAt(request, 6)) * 1000),
		claimable,
	};
}

/** Collects one request, or every claimable request of the asset. */
export async function prepareLstClaim(
	ctx: WalletContext,
	input: { asset?: string; requestId?: string }
): Promise<Operation> {
	const pair = resolveLst(input.asset ?? "STRK", ctx.chainId);
	const queue = await withdrawalQueue(ctx, pair);
	const requests =
		input.requestId === undefined
			? await claimableRequests(ctx, pair)
			: [await ownRequest(ctx, pair, queue, input.requestId)];

	const total = Amount.fromRaw(
		requests.reduce((sum, { amount }) => sum + amount.toBase(), 0n),
		pair.asset
	);
	return {
		action: "lst-claim",
		builder: ctx.wallet.tx().add(
			...requests.map(({ requestId }) => ({
				contractAddress: queue,
				entrypoint: "claim_withdrawal",
				calldata: [requestId.toString()],
			}))
		),
		spends: [],
		receives: [{ token: pair.asset, amount: total }],
		burns: [{ address: queue }],
		details: {
			amount: formatAmount(total),
			requests: requests.map(({ requestId }) => requestId.toString()),
		},
		done: "Withdrawal claimed",
	};
}

async function claimableRequests(ctx: WalletContext, { asset }: LstPair): Promise<LstWithdrawal[]> {
	const open = await getLstWithdrawals(ctx, asset.symbol);
	const ready = open.filter(({ claimable }) => claimable);
	if (ready.length > 0) return ready;

	const next = open.toSorted((a, b) => a.claimableBy.getTime() - b.claimableBy.getTime())[0];
	if (!next) {
		throw new StarkfiError(
			ErrorCode.EXIT_NOT_READY,
			`This account has no open ${asset.symbol} withdrawal at Endur. Paid requests disappear from the queue, so check the ${asset.symbol} balance.`
		);
	}
	throw notReady(next);
}

async function ownRequest(
	ctx: WalletContext,
	pair: LstPair,
	queue: Address,
	input: string
): Promise<LstWithdrawal> {
	if (!/^[1-9]\d{0,17}$/.test(input.trim())) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Invalid request id "${input}". Expected a number, as listed by lst-withdrawals.`
		);
	}
	const id = BigInt(input.trim());
	const owner = await ownerOf(ctx, queue, id);
	if (owner === null || !sameAddress(owner, ctx.wallet.address)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			owner === null
				? `There is no open ${pair.asset.symbol} withdrawal request ${id}. It may have been paid out already.`
				: `The ${pair.asset.symbol} withdrawal request ${id} belongs to another account.`
		);
	}
	const request = await readWithdrawal(ctx, pair, queue, id);
	if (!request.claimable) throw notReady(request);
	return request;
}

function notReady({ requestId, amount, claimableBy }: LstWithdrawal): StarkfiError {
	return new StarkfiError(
		ErrorCode.EXIT_NOT_READY,
		`Withdrawal request ${requestId} (${formatAmount(amount)}) cannot be claimed yet. It becomes claimable by ${claimableBy.toISOString()}, or sooner if Endur has the funds.`,
		{ requestId: requestId.toString(), claimableBy: claimableBy.toISOString() }
	);
}
