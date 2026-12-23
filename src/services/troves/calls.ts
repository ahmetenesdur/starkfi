import type { Address, Call } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { sameAddress } from "../../lib/validation.js";
import { u256Args, u256At } from "../rpc/view.js";
import type { TokenAmount } from "../tx/operation.js";
import type { UntrustedCall } from "./api.js";

/**
 * Checks for the ready-made calls of the Troves API. The simulation shows what
 * leaves the wallet, but not who gets the shares or the withdrawn tokens. So
 * nothing passes that StarkFi does not fully understand: every contract, function,
 * amount and receiver has to be the expected one.
 */

/** Approvals to the vault, then one deposit for the user. Returns the amounts it takes. */
export function checkDepositCalls(
	calls: readonly UntrustedCall[],
	{ vault, account, limits }: { vault: Address; account: Address; limits: readonly TokenAmount[] }
): { calls: Call[]; taken: bigint[] } {
	const deposits: bigint[][] = [];
	for (const call of calls) {
		const { contractAddress, entrypoint, calldata } = call;
		if (sameAddress(contractAddress, vault)) {
			// deposit(assets: u256, receiver), or deposit(amount0: u256, amount1: u256, receiver)
			if (entrypoint !== "deposit" || calldata.length !== limits.length * 2 + 1) refuse(call);
			if (calldata.at(-1) !== BigInt(account)) refuse(call, "another account as receiver");
			deposits.push(limits.map((_, i) => u256At(calldata, i * 2)));
			continue;
		}
		const limit = limits.find(({ token }) => sameAddress(token.address, contractAddress));
		if (!limit) refuse(call, "a contract that is not part of the strategy");
		if (entrypoint !== "approve" || calldata.length !== 3) refuse(call);
		if (calldata[0] !== BigInt(vault)) refuse(call, "an approval for another contract");
		if (u256At(calldata, 1) > limit.amount.toBase())
			refuse(call, "an approval above the deposit");
	}

	const [taken] = deposits;
	if (!taken || deposits.length > 1) {
		throw unsafe(`it contains ${deposits.length} deposits instead of one`);
	}
	if (taken.some((amount, i) => amount > (limits[i]?.amount.toBase() ?? 0n)))
		throw unsafe("it deposits more than requested");
	return { calls: calls.map(toCall), taken };
}

export interface WithdrawalCall {
	entrypoint: string;
	/** What `quantity` counts: shares of the vault, or units of the token. */
	unit: "shares" | "assets";
	quantity: bigint;
	/** The vault issues a request and pays later. */
	delayed: boolean;
	/** The call for this or another quantity. */
	build: (quantity: bigint) => Call;
}

/** Exactly one call: the vault gives the user's shares back to the user. */
export function checkWithdrawalCalls(
	calls: readonly UntrustedCall[],
	{ vault, account }: { vault: Address; account: Address }
): WithdrawalCall {
	const [call] = calls;
	if (!call || calls.length > 1) {
		throw unsafe(`it contains ${calls.length} calls instead of one`);
	}
	const { contractAddress, entrypoint, calldata } = call;
	if (!sameAddress(contractAddress, vault))
		refuse(call, "a contract that is not the strategy's vault");

	const accounts = calldata.slice(2);
	if (accounts.some((felt) => felt !== BigInt(account)))
		refuse(call, "another account as receiver");
	// ERC-4626 vaults: withdraw(assets, receiver, owner), and the same with shares for the
	// others. Liquidity vaults: withdraw(shares, receiver).
	const signature = `${entrypoint}/${accounts.length}`;
	const unit = {
		"withdraw/1": "shares",
		"withdraw/2": "assets",
		"redeem/2": "shares",
		"request_redeem/2": "shares",
	}[signature] as WithdrawalCall["unit"] | undefined;
	if (!unit) refuse(call);

	return {
		entrypoint,
		unit,
		quantity: u256At(calldata, 0),
		delayed: entrypoint === "request_redeem",
		build: (quantity) => ({
			contractAddress: vault,
			entrypoint,
			calldata: [...u256Args(quantity), ...accounts.map(() => account)],
		}),
	};
}

const toCall = ({ contractAddress, entrypoint, calldata }: UntrustedCall): Call => ({
	contractAddress,
	entrypoint,
	calldata: calldata.map(String),
});

function refuse(
	{ contractAddress, entrypoint }: UntrustedCall,
	reason = "an unexpected call"
): never {
	throw unsafe(`it contains ${reason} (${entrypoint.slice(0, 64)} on ${contractAddress})`);
}

export function unsafe(reason: string): StarkfiError {
	return new StarkfiError(
		ErrorCode.UNSAFE_TRANSACTION,
		`Refusing the transaction prepared by the Troves API: ${reason}. Nothing was sent.`
	);
}
