import { inFlight } from "../../lib/in-flight.js";
import { waitForConfirmation } from "../tx/confirm.js";
import { sendDeployment } from "../tx/submit.js";
import type { WalletContext } from "./context.js";

export interface Deployment {
	success: true;
	alreadyDeployed: boolean;
	address: string;
	network: string;
	txHash?: string;
	explorerUrl?: string;
}

/** Puts the account contract on chain. Does nothing when it is already there. */
export async function deployAccount(
	ctx: WalletContext,
	options: { until?: number } = {}
): Promise<Deployment> {
	const { wallet, network } = ctx;
	const alreadyDeployed = await wallet.isDeployed();
	const transaction = alreadyDeployed ? {} : await deployNow(ctx, options);
	return { success: true, alreadyDeployed, address: wallet.address, network, ...transaction };
}

/** Deploys the account and waits until it is on chain, or until the given time. */
export async function deployNow(
	ctx: WalletContext,
	options: { until?: number } = {}
): Promise<{ txHash: string; explorerUrl: string }> {
	const submitted = await sendDeployment(ctx);
	try {
		await waitForConfirmation(ctx.wallet.getProvider(), submitted, options);
	} finally {
		inFlight.transaction = null;
	}
	return { txHash: submitted.hash, explorerUrl: submitted.explorerUrl };
}
