let last: Promise<unknown> = Promise.resolve();

/**
 * Transactions run one at a time: in direct mode they share the account nonce, and a
 * second one would be built on balances the first is about to change.
 */
export function inTurn<T>(step: () => Promise<T>): Promise<T> {
	const run = last.then(step);
	last = run.catch(() => undefined);
	return run;
}
