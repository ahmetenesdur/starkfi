import { createMiddleware } from "hono/factory";
import { log } from "../lib/logger.js";

/** Logs one line per request when its response is ready. The query string is left out. */
export const requestLog = createMiddleware(async (c, next) => {
	const start = performance.now();
	await next();
	log.info("request", {
		method: c.req.method,
		path: c.req.path,
		status: c.res.status,
		durationMs: Math.round(performance.now() - start),
	});
});
