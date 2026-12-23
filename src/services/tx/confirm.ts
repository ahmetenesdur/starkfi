import { setTimeout as sleep } from "node:timers/promises";
import type { RpcProvider } from "starknet";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import type { EmittedEvent } from "./effects.js";

const POLL_MS = 1_500;
const TIMEOUT_MS = 180_000;
/** The node that answers next can be a few blocks behind the one that confirmed. */
const NODE_LAG_MS = 15_000;

export interface Submitted {
	hash: string;
	explorerUrl: string;
	/** Set when a paymaster submitted it. */
	paymaster?: {
		/**
		 * Asks the account whether it has done what the user signed. The hash alone proves
		 * nothing: the paymaster could name any transaction.
		 */
		isDone: () => Promise<boolean>;
		/** What the user pays the paymaster, which refunds the rest; null when someone else pays. */
		fee: PaymasterFee | null;
	};
}

export interface PaymasterFee {
	token: string;
	/** The account that gets it. */
	payee: string;
	max: bigint;
}

/** What a confirmed transaction did. */
export interface Receipt {
	events: EmittedEvent[];
	/** What the network charged whoever submitted it: a paymaster, or the account. */
	networkFee: { amount: bigint; unit: "STRK" | "ETH" };
}

/**
 * Waits until the transaction is in a block, and throws when it reverted. Returns null
 * when it went through but its receipt cannot be read.
 *
 * Starknet includes reverted transactions in blocks: they reach ACCEPTED_ON_L2
 * like successful ones, so the execution status decides, not the finality.
 */
export async function waitForConfirmation(
	provider: RpcProvider,
	{ hash, explorerUrl, paymaster }: Submitted,
	{
		onStatus,
		pollMs = POLL_MS,
		until = Date.now() + TIMEOUT_MS,
	}: { onStatus?: (status: string) => void; pollMs?: number; until?: number } = {}
): Promise<Receipt | null> {
	const start = Date.now();
	let shown = "";

	for (;;) {
		// A lookup can fail while the transaction propagates, or for network reasons.
		// Neither says anything about the transaction, so only the deadline ends the wait.
		const status = await provider.getTransactionStatus(hash).catch(() => null);

		if (status?.execution_status === "REVERTED") {
			const reason = "failure_reason" in status ? status.failure_reason : undefined;
			throw new StarkfiError(
				ErrorCode.TX_REVERTED,
				`The transaction was included but reverted${reason ? `: ${explainError(reason)}` : "."} ` +
					`${paymaster ? "Nothing left your wallet" : "Only the network fee was spent"}. Transaction: ${hash}`,
				{ txHash: hash, explorerUrl }
			);
		}
		const finality = status?.finality_status;
		if (finality === "ACCEPTED_ON_L2" || finality === "ACCEPTED_ON_L1") break;
		if (finality && finality !== shown) {
			shown = finality;
			onStatus?.(
				`Waiting for confirmation (${finality.toLowerCase().replaceAll("_", " ")})...`
			);
		}

		if (Date.now() >= until) throw notConfirmed({ hash, explorerUrl }, Date.now() - start);
		await sleep(pollMs);
	}

	if (paymaster) {
		const giveUp = Math.min(until, Date.now() + NODE_LAG_MS);
		while (!(await paymaster.isDone())) {
			if (Date.now() >= giveUp) {
				// Without the hash in the details: looking it up would only show a success.
				throw new StarkfiError(
					ErrorCode.TX_PENDING,
					`The paymaster named the transaction ${hash}, but that one did not do what you signed. ` +
						"Yours may still go through within 10 minutes. Check your balances before you send it again."
				);
			}
			await sleep(pollMs);
		}
	}

	return provider
		.getTransactionReceipt(hash)
		.then(readReceipt)
		.catch(() => null);
}

const felt = z.string().regex(/^0x[0-9a-f]+$/i);
const receiptSchema = z.object({
	events: z.array(z.object({ from_address: felt, keys: z.array(felt), data: z.array(felt) })),
	actual_fee: z.object({ amount: felt, unit: z.enum(["WEI", "FRI"]) }),
});

function readReceipt(answer: unknown): Receipt {
	const { events, actual_fee } = receiptSchema.parse(answer);
	return {
		events: events.map(({ from_address, keys, data }) => ({
			contract: from_address,
			keys,
			data,
		})),
		networkFee: {
			amount: BigInt(actual_fee.amount),
			unit: actual_fee.unit === "WEI" ? "ETH" : "STRK",
		},
	};
}

export function notConfirmed(
	{ hash, explorerUrl }: Pick<Submitted, "hash" | "explorerUrl">,
	waitedMs: number
): StarkfiError {
	return new StarkfiError(
		ErrorCode.TX_PENDING,
		`Submitted, but not confirmed within ${Math.round(waitedMs / 1000)}s. It may still succeed, so do not ` +
			`send it again before checking: starkfi tx-status ${hash}`,
		{ txHash: hash, explorerUrl }
	);
}
