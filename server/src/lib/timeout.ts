/**
 * Runs `call` with a signal that aborts after `ms` milliseconds. When that happens the result is
 * a TimeoutError, the error AbortSignal.timeout() causes, even if `call` ignores the signal.
 */
export async function withTimeout<T>(
	ms: number,
	call: (signal: AbortSignal) => Promise<T>
): Promise<T> {
	const controller = new AbortController();
	const { promise: expired, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const error = new DOMException(`No response within ${ms / 1000} seconds`, "TimeoutError");
		reject(error);
		controller.abort(error);
	}, ms);

	try {
		return await Promise.race([call(controller.signal), expired]);
	} finally {
		clearTimeout(timer);
	}
}

export function isTimeoutError(error: unknown): boolean {
	return error instanceof Error && error.name === "TimeoutError";
}
