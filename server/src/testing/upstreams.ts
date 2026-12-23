/** A server that accepts the request and stays silent. Rejects on abort, as fetch does. */
export const silentUpstream: typeof fetch = (_url, init) => {
	const { promise, reject } = Promise.withResolvers<Response>();
	init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
	return promise;
};

/** A server that sends the headers of a JSON response and then never completes its body. */
export const stalledUpstream: typeof fetch = async (_url, init) =>
	new Response(
		new ReadableStream({
			start(controller) {
				init?.signal?.addEventListener("abort", () =>
					controller.error(init.signal?.reason)
				);
			},
		}),
		{ headers: { "Content-Type": "application/json" } }
	);
