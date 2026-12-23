import type { Call } from "starkzap";
import { formatUnits, formatUsd } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { inFlight } from "../../lib/in-flight.js";
import { sameAddress } from "../../lib/validation.js";
import { describeFees } from "../config/settings.js";
import { checkLimits, reserveSpending } from "../limits/limits.js";
import { getUsdPrices } from "../price/price.js";
import { beforeSending } from "../rpc/submission.js";
import { resolveToken } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import { deployNow } from "../wallet/deploy.js";
import { waitForConfirmation, type Receipt, type Submitted } from "./confirm.js";
import {
	assertDeclaredEffects,
	balanceChanges,
	readEffects,
	transferred,
	type BalanceChange,
} from "./effects.js";
import type { Operation } from "./operation.js";
import { simulateCalls, type Simulation } from "./simulate.js";
import { guarded, sendCalls } from "./submit.js";

export interface SimulatedResult {
	status: "simulated";
	/** Whether the transaction would succeed. */
	success: boolean;
	action: string;
	mode: "SIMULATION (no transaction sent)";
	details: Record<string, unknown>;
	revertReason?: string;
	/** Why StarkFi would not send it even though it would succeed. */
	blockedBy?: string;
	balanceChanges: BalanceChange[];
	/** The transaction is the account's first: sending it also deploys the account. */
	deploysAccount?: true;
	estimatedFee: string;
	estimatedFeeUsd: string | null;
	feeMode: string;
	callCount: number;
	note?: string;
}

export interface ConfirmedResult {
	status: "confirmed";
	success: true;
	action: string;
	details: Record<string, unknown>;
	txHash: string;
	explorerUrl: string;
	/** What the wallet really paid and received, fees included; null when the receipt cannot be read. */
	balanceChanges: BalanceChange[] | null;
	/** What the user paid for the transaction itself, after refunds. */
	fee: string | null;
	note?: string;
}

export type OperationResult = SimulatedResult | ConfirmedResult;

export interface ApprovalRequest {
	action: string;
	details: Record<string, unknown>;
	usd: number;
}

export interface RunOptions {
	simulate?: boolean;
	onStatus?: (status: string) => void;
	/** Called as soon as the transaction has a hash, before it is confirmed. */
	onSubmitted?: (transaction: Submitted) => void;
	/** Asks the user in person. Without it, a transaction that needs approval is refused. */
	approve?: (request: ApprovalRequest) => Promise<boolean>;
	/** When to stop waiting for confirmation and report TX_PENDING. */
	confirmBefore?: number;
}

/**
 * The only way StarkFi sends a transaction. In order: the user's limits, their
 * approval, a simulation that must succeed and must match what the operation
 * declares, and only then the signature. Returns once the result is final. A process
 * that can send several at once has to take turns, see queue.ts.
 */
export function runOperation(
	ctx: WalletContext,
	operation: Operation,
	options: RunOptions = {}
): Promise<OperationResult> {
	return options.simulate
		? simulateOperation(ctx, operation)
		: sendOperation(ctx, operation, options);
}

async function simulateOperation(
	ctx: WalletContext,
	operation: Operation
): Promise<SimulatedResult> {
	const calls = await buildCalls(ctx, operation);
	const [simulation, blockedBy, prices] = await Promise.all([
		simulateCalls(ctx, calls),
		checkLimits(ctx, operation).then(
			({ needsApproval }) =>
				needsApproval ? "It needs your approval in person." : undefined,
			(error: unknown) =>
				error instanceof StarkfiError && error.code === ErrorCode.LIMIT_EXCEEDED
					? String(error.details?.reason)
					: explainError(error)
		),
		// The USD figure is a convenience; the estimate in STRK stands on its own.
		getUsdPrices([resolveToken("STRK", ctx.chainId)], ctx.chainId).catch(() => null),
	]);
	if (simulation.revertReason === null) {
		assertDeclaredEffects(simulation.effects, operation, ctx.chainId);
	}

	const strk = resolveToken("STRK", ctx.chainId);
	const price = prices?.get(strk.address);
	const fee = formatUnits(simulation.fee, strk.decimals);
	return {
		status: "simulated",
		success: simulation.revertReason === null,
		action: operation.action,
		mode: "SIMULATION (no transaction sent)",
		details: operation.details,
		...(simulation.revertReason === null ? {} : { revertReason: simulation.revertReason }),
		...(blockedBy ? { blockedBy } : {}),
		balanceChanges: balanceChanges(simulation.effects, operation, ctx.chainId),
		...(simulation.deploysAccount ? { deploysAccount: true } : {}),
		estimatedFee: `${fee} STRK`,
		estimatedFeeUsd: price === undefined ? null : formatUsd(Number(fee) * price),
		feeMode: describeFees(ctx.fees),
		callCount: calls.length,
		...(operation.note ? { note: operation.note } : {}),
	};
}

async function sendOperation(
	ctx: WalletContext,
	operation: Operation,
	{ onStatus, onSubmitted, approve, confirmBefore: until }: RunOptions
): Promise<ConfirmedResult> {
	const { wallet, chainId } = ctx;

	const check = await checkLimits(ctx, operation);
	if (check.needsApproval) {
		onStatus?.("Waiting for your approval...");
		const { action, details } = operation;
		if (!(await approve?.({ action, details, usd: check.usd! }))) {
			throw new StarkfiError(
				ErrorCode.APPROVAL_REQUIRED,
				`This transaction spends ${formatUsd(check.usd!)}, above the ` +
					`${formatUsd(check.limits.approvalAboveUsd!)} you allow without your approval. ` +
					"It was not approved, and nothing was sent."
			);
		}
	}

	onStatus?.("Checking the transaction...");
	let checked = await checkTransaction(ctx, operation);
	if (checked.deploysAccount && ctx.fees.mode === "direct") {
		onStatus?.("Deploying the account...");
		await deployFirst(ctx, until);
		// The deployment has taken its fee, so the balances are no longer those checked.
		checked = await checkTransaction(ctx, operation);
	}
	const { calls, fee: estimate, deploysAccount } = checked;

	onStatus?.("Sending...");
	let release: () => void = () => undefined;
	try {
		const submitted = await beforeSending(
			() => {
				release = reserveSpending(check);
			},
			// The very calls that were simulated: resolving the builder again could change them.
			() => sendCalls(ctx, calls, { estimate, deploysAccount })
		);
		const { hash, explorerUrl } = submitted;
		onSubmitted?.(submitted);
		const receipt = await waitForConfirmation(wallet.getProvider(), submitted, {
			onStatus,
			until,
		});

		const real = receipt && readEffects(receipt.events, wallet.address);
		const notes = [
			operation.note,
			receipt ? undefined : "The receipt could not be read. The link shows what was moved.",
		].filter((note) => note !== undefined);
		return {
			status: "confirmed",
			success: true,
			action: operation.action,
			details: operation.details,
			txHash: hash,
			explorerUrl,
			balanceChanges: real && balanceChanges(real, operation, chainId),
			fee: receipt && feeOf(ctx, submitted, receipt),
			...(notes.length > 0 ? { note: notes.join(" ") } : {}),
		};
	} catch (error) {
		// Refused or reverted, it spent nothing. A pending transaction still may.
		if (!(error instanceof StarkfiError && error.code === ErrorCode.TX_PENDING)) release();
		throw error;
	} finally {
		inFlight.transaction = null;
	}
}

/** Deploys the account for a transaction that cannot do it on its way. */
async function deployFirst(ctx: WalletContext, until: number | undefined): Promise<void> {
	inFlight.isPreparation = true;
	try {
		await deployNow(ctx, { until });
	} catch (error) {
		if (!(error instanceof StarkfiError && error.code === ErrorCode.TX_PENDING)) throw error;
		const { txHash } = error.details ?? {};
		throw deploymentPending(typeof txHash === "string" ? txHash : null);
	} finally {
		inFlight.isPreparation = false;
	}
}

export function deploymentPending(hash: string | null): StarkfiError {
	return new StarkfiError(
		ErrorCode.WALLET_NOT_DEPLOYED,
		"The account has to be deployed first. That was sent, but it is not confirmed yet" +
			`${hash ? `: ${hash}` : ""}. Your transaction was not sent. Try again in a minute.`
	);
}

/** The network's fee is the user's only in direct mode. A paymaster takes its own, in its token. */
function feeOf(
	{ wallet, chainId }: WalletContext,
	{ paymaster }: Submitted,
	{ events, networkFee }: Receipt
): string {
	if (!paymaster) return `${formatUnits(networkFee.amount, 18)} ${networkFee.unit}`;
	if (!paymaster.fee) return "0 STRK";
	const { token, payee, max } = paymaster.fee;
	const refund = transferred(events, { token, from: payee, to: wallet.address });
	const { decimals, symbol } = resolveToken(token, chainId);
	return `${formatUnits(refund < max ? max - refund : 0n, decimals)} ${symbol}`;
}

/** The JSON form both the CLI and the MCP server return: one flat object. */
export function presentResult({ details, ...result }: OperationResult): Record<string, unknown> {
	const { success, status, action, ...outcome } = result;
	return { success, status, action, ...details, ...outcome };
}

/** Builds the calls and simulates them. Throws unless they do what the operation declares. */
async function checkTransaction(
	ctx: WalletContext,
	operation: Operation
): Promise<Simulation & { calls: Call[] }> {
	const calls = await buildCalls(ctx, operation);
	const simulation = await simulateCalls(ctx, calls);
	if (simulation.revertReason !== null) {
		throw new StarkfiError(
			ErrorCode.SIMULATION_FAILED,
			`The transaction would fail, so it was not sent: ${simulation.revertReason}`
		);
	}
	assertDeclaredEffects(simulation.effects, operation, ctx.chainId);
	return { ...simulation, calls };
}

async function buildCalls(
	{ wallet }: WalletContext,
	{ builder, action }: Operation
): Promise<Call[]> {
	const calls = await guarded(() => builder.calls());
	if (calls.length === 0) {
		throw new StarkfiError(
			ErrorCode.TX_FAILED,
			`Nothing to do: "${action}" produced no calls.`
		);
	}
	// By calling itself an account changes its owner or its code. No operation needs
	// that, and the simulation would not show it, because no token moves.
	if (calls.some(({ contractAddress }) => sameAddress(contractAddress, wallet.address))) {
		throw new StarkfiError(
			ErrorCode.UNSAFE_TRANSACTION,
			"Refusing to sign: the transaction would change the settings of your account. Nothing was sent."
		);
	}
	return calls;
}
