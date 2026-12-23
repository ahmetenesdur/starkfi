/**
 * A transaction that is on its way: "sending" from the request until its hash is known,
 * then the hash, until the result is final. Whoever stops waiting before that has to tell
 * the user, because sending it again would pay twice.
 */
export const inFlight: {
	transaction: "sending" | { hash: string; explorerUrl: string } | null;
	/** It only deploys the account, and the transaction the user wants comes after it. */
	isPreparation: boolean;
} = { transaction: null, isPreparation: false };
