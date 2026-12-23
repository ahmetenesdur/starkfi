import { setTimeout as sleep } from "node:timers/promises";
import { TransactionType, type Invocations } from "starknet";
import type { Call } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { errorText, explainError } from "../../lib/explain-error.js";
import type { WalletContext } from "../wallet/context.js";
import { deploymentOf } from "../wallet/local.js";
import { readEffects, type Effects, type EmittedEvent } from "./effects.js";

export interface Simulation {
	/** Why the transaction would revert, or null when it would succeed. */
	revertReason: string | null;
	effects: Effects;
	/** Estimated network fee in STRK base units, with that of a deployment. */
	fee: bigint;
	/** The account is not on chain yet, so its deployment was simulated as well. */
	deploysAccount: boolean;
}

const RETRY_MS = 2_000;
const RETRIES = 2;

/** starknet.js adds 50 % to the amount and to the price of gas, as headroom for the limits it signs. */
const withoutHeadroom = (fee: bigint): bigint => (fee * 4n) / 9n;

/** The part of a trace's call tree that carries events. */
interface Invocation {
	contract_address: string;
	events?: { keys: string[]; data: string[] }[];
	calls?: Invocation[];
}

/**
 * Runs the calls against current state without signing. One request answers all
 * three questions: would it succeed, what would it move, and what would it cost.
 */
export async function simulateCalls(
	ctx: Pick<WalletContext, "wallet" | "fees" | "session">,
	calls: Call[]
): Promise<Simulation> {
	const { wallet, fees } = ctx;
	const account = wallet.getAccount();
	const request = async () => {
		const transactions: Invocations = [{ type: TransactionType.INVOKE, payload: calls }];
		if (!(await wallet.isDeployed())) {
			transactions.unshift({ type: TransactionType.DEPLOY_ACCOUNT, ...deploymentOf(ctx) });
		}
		const response = await account.simulateTransaction(
			transactions,
			// Without a tip starknet.js downloads four blocks to suggest one. The
			// paymaster sets its own, so only direct transactions need the suggestion.
			fees.mode === "direct" ? {} : { tip: 0 }
		);
		return response.simulated_transactions;
	};

	let results;
	try {
		for (let retry = 0; ; retry++) {
			try {
				results = await request();
				break;
			} catch (error) {
				// Public endpoints spread requests over nodes that can be a block apart. One
				// of them may not know the latest nonce, or a deployment, yet.
				const isBehind = /nonce|contract not found|already deployed/i.test(
					errorText(error)
				);
				if (!isBehind || retry === RETRIES) throw error;
				await sleep(RETRY_MS);
			}
		}
	} catch (error) {
		if (error instanceof StarkfiError) throw error;
		throw new StarkfiError(
			ErrorCode.SIMULATION_FAILED,
			`The transaction could not be simulated: ${explainError(error)}`,
			undefined,
			{ cause: error }
		);
	}

	const result = results.at(-1);
	const trace = result?.transaction_trace;
	const invocation =
		trace && "execute_invocation" in trace ? trace.execute_invocation : undefined;
	if (!result || !invocation) {
		// Without a trace there is nothing to check the transaction against.
		throw new StarkfiError(
			ErrorCode.SIMULATION_FAILED,
			"The RPC endpoint returned no execution trace, so the transaction cannot be checked."
		);
	}

	const isReverted = "revert_reason" in invocation;
	return {
		revertReason: isReverted ? explainError(invocation.revert_reason) : null,
		effects: readEffects(isReverted ? [] : eventsOf(invocation as Invocation), wallet.address),
		fee: withoutHeadroom(results.reduce((sum, { overall_fee }) => sum + overall_fee, 0n)),
		deploysAccount: results.length > 1,
	};
}

function* eventsOf(invocation: Invocation): Generator<EmittedEvent> {
	for (const { keys, data } of invocation.events ?? []) {
		yield { contract: invocation.contract_address, keys, data };
	}
	for (const call of invocation.calls ?? []) yield* eventsOf(call);
}
