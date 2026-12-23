import { Hono, type Context } from "hono";
import { config } from "../lib/config.js";
import { isEmailAllowed, mailboxOf } from "../lib/email.js";
import { ApiError } from "../lib/errors.js";
import { log } from "../lib/logger.js";
import { jsonBody, loginSchema, verifySchema } from "../lib/validation.js";
import {
	sendOtp,
	verifyOtp,
	findExistingWallet,
	createAgentWallet,
	saveWalletIdToUser,
	getSessionEpoch,
	revokeSessions,
} from "../services/privy.js";
import { authMiddleware, generateToken, type JwtPayload } from "../middleware/auth.js";
import {
	createRateLimiter,
	enforceRateLimit,
	getClientKey,
	rateLimit,
	type RateLimiter,
} from "../middleware/rate-limit.js";

type Variables = { jwtPayload: JwtPayload };

const auth = new Hono<{ Variables: Variables }>();

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * The client that a limit on these routes counts for. An IPv6 client is a /48 here, the most that
 * a provider usually gives to a customer. It holds 65,536 networks of the size /64. If each of
 * them was a client, one customer could be all of the 10 that lock an address.
 */
const clientOf = (c: Context) => getClientKey(c, 48);

// One budget per client for all routes below together.
const authRateLimit = rateLimit({ maxRequests: 5, windowMs: MINUTE_MS, keyFn: clientOf });

interface AddressLimits {
	/** Counts a request, or throws 429. */
	enforce(c: Context, email: string): void;
	/** Gives a client its full share back, once it has proved that the address is its own. */
	reset(c: Context, email: string): void;
}

/**
 * Limits for requests about one email address, which anyone can send for anybody's address.
 *
 * Each client has its own small share per address, so a stranger who uses his up stops himself and
 * not the owner. What all clients do together is limited too, but it takes 4 of them to lock an
 * address for 10 minutes, and 10 to lock it for a day.
 *
 * The limits for all clients keep a mailbox usable, with at most 100 mails a day, and codes safe
 * from guessing. A code has 6 digits, so 100 guesses a day find it with a probability of 0.01 %.
 * Privy does not say whether a new code ends the 10 minutes for which the earlier ones are valid.
 * If it does not, up to 40 can be valid at once, 20 from each of two windows, and the probability
 * is still below 0.4 % a day.
 */
function createAddressLimits(): AddressLimits {
	const perClient = [
		createRateLimiter({ maxRequests: 5, windowMs: 10 * MINUTE_MS }),
		createRateLimiter({ maxRequests: 10, windowMs: DAY_MS }),
	];
	const allClients = [
		createRateLimiter({ maxRequests: 20, windowMs: 10 * MINUTE_MS }),
		createRateLimiter({ maxRequests: 100, windowMs: DAY_MS }),
	];

	return {
		enforce(c, email) {
			const mailbox = mailboxOf(email);
			// The client's own limits come last, because the X-RateLimit headers describe the last one.
			const limits: [RateLimiter, key: string][] = [];
			for (const limiter of allClients) limits.push([limiter, mailbox]);
			for (const limiter of perClient) limits.push([limiter, `${clientOf(c)} ${mailbox}`]);

			// A request that one limit refuses must not count for the others. Refused requests of a
			// stranger could lock the address, and an owner who keeps trying would lock himself out.
			const exhausted = limits.find(([limiter, key]) => limiter.isExhausted(key));
			for (const [limiter, key] of exhausted ? [exhausted] : limits) {
				enforceRateLimit(c, limiter, key);
			}
		},
		reset(c, email) {
			for (const limiter of perClient) limiter.reset(`${clientOf(c)} ${mailboxOf(email)}`);
		},
	};
}

const loginLimits = createAddressLimits();
const verifyLimits = createAddressLimits();

/** Rejects addresses that ALLOWED_EMAILS excludes and requests that are over a limit. */
function admitEmail(c: Context, email: string, limits: AddressLimits): void {
	if (!isEmailAllowed(email, config.ALLOWED_EMAILS)) {
		throw new ApiError(
			403,
			"This email address is not allowed to log in to this server.",
			"EMAIL_NOT_ALLOWED"
		);
	}
	limits.enforce(c, email);
}

auth.post("/login", authRateLimit, jsonBody(loginSchema), async (c) => {
	const { email } = c.req.valid("json");
	admitEmail(c, email, loginLimits);

	await sendOtp(email);

	return c.json({
		success: true,
		message: "OTP sent successfully",
	});
});

auth.post("/verify", authRateLimit, jsonBody(verifySchema), async (c) => {
	const { email, code } = c.req.valid("json");
	admitEmail(c, email, verifyLimits);

	const { userId } = await verifyOtp(email, code);
	loginLimits.reset(c, email);
	verifyLimits.reset(c, email);

	let wallet = await findExistingWallet(userId);
	let isExisting = true;

	if (wallet) {
		// Never swap in a new wallet for an existing one: the user's funds live at
		// the old address. Surface the problem instead. An owned wallet needs the
		// owner's authorization signature for every signing request, so the server
		// cannot use it; this is read from the wallet record, without signing.
		if (wallet.ownerId !== null) {
			log.warn("WALLET_NOT_SERVER_SIGNABLE", {
				email,
				walletId: wallet.id,
				ownerId: wallet.ownerId,
			});
			throw new ApiError(
				409,
				"Your existing wallet requires owner authorization and cannot be used by StarkFi. " +
					"No new wallet was created. Please contact support.",
				"WALLET_REQUIRES_OWNER_AUTHORIZATION"
			);
		}
	} else {
		wallet = await createAgentWallet();
		await saveWalletIdToUser(userId, wallet.id);
		isExisting = false;
	}

	const token = await generateToken({
		userId,
		walletId: wallet.id,
		walletAddress: wallet.address,
		sessionEpoch: await getSessionEpoch(userId),
	});

	return c.json({
		userId,
		walletId: wallet.id,
		walletAddress: wallet.address,
		walletPublicKey: wallet.publicKey,
		token,
		isExisting,
	});
});

// Revokes every session token of the caller's account (all devices), not only
// the one presented. The CLI's `auth logout` calls this.
auth.post("/logout", authRateLimit, authMiddleware, async (c) => {
	await revokeSessions(c.get("jwtPayload").userId);
	return c.json({ success: true });
});

export default auth;
