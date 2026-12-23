import { Hono } from "hono";
import { jsonBody, signHashSchema } from "../lib/validation.js";
import { signHash as privySignHash } from "../services/privy.js";
import { authMiddleware, requireWalletOwnership, type JwtPayload } from "../middleware/auth.js";
import { createRateLimiter, enforceRateLimit, rateLimit } from "../middleware/rate-limit.js";

type Variables = { jwtPayload: JwtPayload };

const sign = new Hono<{ Variables: Variables }>();

const signRateLimit = rateLimit({ maxRequests: 30, windowMs: 60_000 });
const userLimiter = createRateLimiter({ maxRequests: 30, windowMs: 60_000 });

sign.use("/*", authMiddleware);

sign.post("/hash", signRateLimit, jsonBody(signHashSchema), async (c) => {
	const { walletId, hash } = c.req.valid("json");

	enforceRateLimit(c, userLimiter, c.get("jwtPayload").userId);
	requireWalletOwnership(c, walletId);

	const result = await privySignHash(walletId, hash);
	return c.json(result);
});

export default sign;
