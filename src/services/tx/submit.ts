import { Tx, type Call } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { inFlight } from "../../lib/in-flight.js";
import { isDeployed } from "../rpc/view.js";
import type { WalletContext } from "../wallet/context.js";
import { deploymentOf } from "../wallet/local.js";
import type { Submitted } from "./confirm.js";
import { executeWithPaymaster, isNonceUsed, type PaymasterReceipt } from "./paymaster.js";

/**
 * Runs a step that talks to the RPC, a paymaster or a protocol SDK. Their errors
 * carry whole requests and call stacks; the user gets the reason.
 */
export async function guarded<T>(step: () => Promise<T>): Promise<T> {
	try {
		return await step();
	} catch (error) {
		if (error instanceof StarkfiError) throw error;
		throw new StarkfiError(ErrorCode.TX_FAILED, explainError(error), undefined, {
			cause: error,
		});
	}
}

/**
 * Sends calls that passed their simulation. `estimate` is the fee it found, in STRK base
 * units. A paymaster can deploy the account in the same transaction; without one the
 * account has to be on chain already.
 */
export async function sendCalls(
	ctx: WalletContext,
	calls: Call[],
	{ estimate, deploysAccount }: { estimate: bigint; deploysAccount: boolean }
): Promise<Submitted> {
	const { wallet, fees } = ctx;
	return submit(ctx, async () => {
		if (fees.mode === "direct") return wallet.execute(calls);
		const deployment = deploysAccount ? { deployment: deploymentOf(ctx) } : {};
		return toSubmitted(
			ctx,
			await executeWithPaymaster(ctx, { calls, estimate, ...deployment })
		);
	});
}

/** A deployment costs about 0.05 STRK (2026-12). */
const DEPLOYMENT_ESTIMATE = 10n ** 18n;

/** Puts the account contract on chain, without any other call. */
export async function sendDeployment(ctx: WalletContext): Promise<Submitted> {
	const { wallet, fees } = ctx;
	const deployment = deploymentOf(ctx, { alone: true });
	return submit(ctx, async () => {
		if (fees.mode === "direct") return wallet.deploy();
		return toSubmitted(
			ctx,
			await executeWithPaymaster(ctx, {
				calls: [],
				estimate: DEPLOYMENT_ESTIMATE,
				deployment,
			})
		);
	});
}

function toSubmitted(ctx: WalletContext, { hash, signed }: PaymasterReceipt): Submitted {
	const { wallet, chainId } = ctx;
	const provider = wallet.getProvider();
	const { explorerUrl } = new Tx(hash, provider, chainId);
	return {
		hash,
		explorerUrl,
		paymaster: {
			isDone: async () => {
				const isUsed = signed && (await isNonceUsed(ctx, signed.nonce));
				// An endpoint that fails is no sign that the paymaster is wrong.
				return isUsed ?? isDeployed(provider, wallet.address).catch(() => true);
			},
			fee: signed?.fee ?? null,
		},
	};
}

/**
 * Runs a step that charges a network fee. A simulation leaves out what the
 * paymaster takes, so a missing balance at this point means that.
 */
async function submit({ fees }: WalletContext, step: () => Promise<Submitted>): Promise<Submitted> {
	try {
		const submitted = await guarded(step);
		const { hash, explorerUrl } = submitted;
		inFlight.transaction = { hash, explorerUrl };
		return submitted;
	} catch (error) {
		inFlight.transaction = null;
		if (
			fees.mode !== "gasfree" &&
			error instanceof StarkfiError &&
			/insufficient token balance/i.test(error.message)
		) {
			const feeToken = fees.mode === "direct" ? "STRK" : fees.token;
			throw new StarkfiError(
				ErrorCode.INSUFFICIENT_BALANCE,
				`The account has too little ${feeToken} to pay the network fee. Add some, or pay with a ` +
					"token it holds: 'starkfi config set-gas-token <token>'. Nothing was sent.",
				{ feeToken },
				{ cause: error }
			);
		}
		throw error;
	}
}
