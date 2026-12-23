import type { Call } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { ShareBurn, TokenAmount, Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";

/** Beyond this a transaction gets close to Starknet's execution limits. */
export const MAX_OPERATIONS = 10;

/** Prepares one operation of a batch, for the balances its predecessors leave behind. */
export type BatchStep = (ctx: WalletContext) => Promise<Operation>;

/**
 * Merges operations into one transaction: all of them happen, or none does. A step
 * may spend what an earlier one delivers, so they are prepared in order and each
 * sees the balances the steps before it leave. That is not so for positions such as
 * loans, which is why a step refuses one that an earlier step changes.
 */
export async function combineOperations(
	ctx: WalletContext,
	steps: readonly BatchStep[]
): Promise<Operation> {
	const pending = new Map<bigint, bigint>();
	const changed = new Set<string>();
	const earlier: Call[] = [];
	const operations: Operation[] = [];

	for (const [index, step] of steps.entries()) {
		let operation: Operation;
		try {
			operation = await step({ ...ctx, pending, changed, earlier });
			earlier.push(...(await operation.builder.calls()));
		} catch (error) {
			if (!(error instanceof StarkfiError)) throw error;
			throw new StarkfiError(
				error.code,
				`Operation ${index + 1}: ${error.message}`,
				{ ...error.details, operation: index + 1 },
				{ cause: error }
			);
		}
		operations.push(operation);
		for (const { token, amount } of operation.receives ?? [])
			add(pending, token.address, amount.toBase());
		for (const { token, amount } of operation.spends)
			add(pending, token.address, -amount.toBase());
		// Share tokens such as xSTRK can be sent and sold like any other. Only NFTs have no `max`.
		for (const { address, max = 0n } of operation.burns ?? []) add(pending, address, -max);
	}

	const notes = [...new Set(operations.flatMap(({ note }) => note ?? []))];
	return {
		action: "batch",
		builder: ctx.wallet.tx().add(...earlier),
		spends: operations.flatMap(({ spends }) => spends),
		receives: operations.flatMap(({ receives }) => receives ?? []),
		passes: operations.flatMap(({ passes }) => passes ?? []),
		burns: mergeBurns(operations.flatMap(({ burns }) => burns ?? [])),
		recipients: operations.flatMap(({ recipients }) => recipients ?? []),
		details: {
			operations: operations.map(({ action, details }) => ({ action, ...details })),
		},
		done: "Batch confirmed",
		...(notes.length > 0 ? { note: notes.join(" ") } : {}),
	};
}

function add(totals: Map<bigint, bigint>, address: TokenAmount["token"]["address"], base: bigint) {
	const key = BigInt(address);
	totals.set(key, (totals.get(key) ?? 0n) + base);
}

/** Two operations may give back the same share token; what may leave is their sum. */
function mergeBurns(burns: ShareBurn[]): ShareBurn[] {
	const merged = new Map<bigint, ShareBurn>();
	for (const burn of burns) {
		const earlier = merged.get(BigInt(burn.address));
		merged.set(
			BigInt(burn.address),
			earlier === undefined
				? burn
				: earlier.max === undefined || burn.max === undefined
					? { address: burn.address }
					: { address: burn.address, max: earlier.max + burn.max }
		);
	}
	return [...merged.values()];
}

export function assertBatchSize(count: number): void {
	if (count < 2) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"A batch needs at least 2 operations. Run a single one with its own command."
		);
	}
	if (count > MAX_OPERATIONS) {
		throw new StarkfiError(
			ErrorCode.BATCH_LIMIT_EXCEEDED,
			`A batch can hold ${MAX_OPERATIONS} operations; this one has ${count}.`
		);
	}
}
