import { z } from "zod";
import { normalizeEmail } from "./email.js";
import { log } from "./logger.js";

export type TrustProxy = { mode: "none" } | { mode: "cloudflare" } | { mode: "hops"; hops: number };

export const trustProxySchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(
		/^(false|cloudflare|[1-9][0-9]*)$/,
		'TRUST_PROXY must be "false", "cloudflare", or the number of trusted proxy hops'
	)
	.default("false")
	.transform((value): TrustProxy => {
		if (value === "false") return { mode: "none" };
		if (value === "cloudflare") return { mode: "cloudflare" };
		return { mode: "hops", hops: Number(value) };
	});

const allowedEmailsSchema = z
	.string()
	.transform((value) => value.split(",").map(normalizeEmail).filter(Boolean))
	.pipe(
		z
			.array(
				z
					.string()
					.regex(
						/^[^\s@]*@[^\s@]+\.[^\s@]+$/,
						'Every ALLOWED_EMAILS entry must be an email address or "@domain"'
					)
			)
			.min(1, "ALLOWED_EMAILS is set but has no entry")
	)
	.transform((entries): ReadonlySet<string> => new Set(entries));

const envSchema = z
	.object({
		PORT: z.coerce.number().int().min(0).max(65_535).default(3001),
		// Address to bind. The default depends on NODE_ENV, see below.
		HOST: z.string().optional(),
		NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
		ALLOWED_ORIGINS: z.string().default(""),
		// Origin header of the OTP requests to Privy.
		PUBLIC_URL: z.string().optional(),
		// Which reverse proxy (if any) may set the client IP used for rate limiting.
		TRUST_PROXY: trustProxySchema,
		// Who may log in: addresses and "@domain" entries. Unset allows everyone.
		ALLOWED_EMAILS: allowedEmailsSchema.optional(),

		PRIVY_APP_ID: z.string("PRIVY_APP_ID is required"),
		PRIVY_APP_SECRET: z.string("PRIVY_APP_SECRET is required"),

		JWT_SECRET: z
			.string("JWT_SECRET is required")
			.min(32, "JWT_SECRET must be at least 32 characters long"),

		AVNU_API_KEY: z.string().optional(),
		AVNU_PAYMASTER_URL: z.string().default("https://starknet.paymaster.avnu.fi/v1"),
		// How many transactions AVNU_API_KEY pays for, per user.
		SPONSORED_TRANSACTIONS_PER_DAY: z.coerce.number().int().min(1).default(50),
	})
	.transform((env) => ({
		...env,
		// A development server signs with real wallets too, so it stays off the local network.
		HOST: env.HOST ?? (env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1"),
	}));

export type Config = z.infer<typeof envSchema>;

/** Parses the environment. A variable that is set to an empty string counts as unset. */
export function parseEnv(env: NodeJS.ProcessEnv) {
	return envSchema.safeParse(
		Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""))
	);
}

function loadConfig(): Config {
	const result = parseEnv(process.env);

	if (!result.success) {
		for (const issue of result.error.issues) {
			log.error("Invalid environment variable", {
				variable: issue.path.join("."),
				problem: issue.message,
			});
		}
		process.exit(1);
	}

	return result.data;
}

export const config = loadConfig();
