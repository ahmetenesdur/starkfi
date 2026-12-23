import { Tx } from "starkzap";
import { formatUnits } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import type { WalletContext } from "../wallet/context.js";

export interface TransactionStatus {
	hash: string;
	/** "confirmed" and "reverted" are final; "pending" means it is not in a block yet. */
	status: "confirmed" | "reverted" | "pending";
	/** Starknet's own finality status, such as ACCEPTED_ON_L2. */
	finality: string;
	revertReason?: string;
	fee?: string;
	blockNumber?: number;
	network: string;
	explorerUrl: string;
}

export async function getTransactionStatus(
	{ wallet, chainId, network }: WalletContext,
	input: string
): Promise<TransactionStatus> {
	const hash = input.trim();
	if (!/^0x[0-9a-fA-F]{1,64}$/.test(hash)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Invalid transaction hash "${input}". Expected 0x followed by up to 64 hex digits.`
		);
	}

	const provider = wallet.getProvider();
	let outcome;
	try {
		outcome = await provider.getTransactionStatus(hash);
	} catch (error) {
		if (error instanceof Error && /hash not found/i.test(error.message)) {
			throw new StarkfiError(
				ErrorCode.TX_NOT_FOUND,
				`${network} does not know the transaction ${hash}. If it was just sent, try again in a few seconds.`
			);
		}
		throw error;
	}

	const result: TransactionStatus = {
		hash,
		status: "pending",
		finality: outcome.finality_status,
		network,
		explorerUrl: new Tx(hash, provider, chainId).explorerUrl,
	};
	if (!["ACCEPTED_ON_L2", "ACCEPTED_ON_L1"].includes(outcome.finality_status)) return result;

	const reverted = outcome.execution_status === "REVERTED";
	const receipt = await provider.getTransactionReceipt(hash);
	return {
		...result,
		status: reverted ? "reverted" : "confirmed",
		...(reverted && "failure_reason" in outcome
			? { revertReason: explainError(outcome.failure_reason) }
			: {}),
		...("actual_fee" in receipt
			? {
					fee: `${formatUnits(BigInt(receipt.actual_fee.amount), 18)} ${receipt.actual_fee.unit === "WEI" ? "ETH" : "STRK"}`,
				}
			: {}),
		...("block_number" in receipt ? { blockNumber: receipt.block_number } : {}),
	};
}
