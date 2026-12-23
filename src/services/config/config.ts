import { join } from "node:path";
import { z } from "zod";
import { CONFIG_DIR } from "../../lib/config.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { readPrivateFile, writePrivateFile } from "../../lib/private-file.js";
import { NETWORKS } from "../../lib/types.js";

const CONFIG_FILE = join(CONFIG_DIR, "config.json");

const configSchema = z.object({
	rpcUrl: z.string().optional(),
	network: z.enum(NETWORKS).optional(),
	/** Sponsored gas: the auth server's (or AVNU_PAYMASTER_API_KEY's) credits pay. */
	gasfreeMode: z.boolean().optional(),
	/** Symbol of the token that pays gas through the paymaster. Default: STRK. */
	gasToken: z.string().optional(),
	/** Pay network fees in STRK straight from the account, without a paymaster. */
	directFees: z.boolean().optional(),
});

export type StarkfiConfig = z.infer<typeof configSchema>;

/** Settings on disk. An unreadable file is an error: ignoring it could switch the network silently. */
export function readConfig(): StarkfiConfig {
	const raw = readPrivateFile(CONFIG_FILE);
	if (raw === null) return {};
	try {
		return configSchema.parse(JSON.parse(raw));
	} catch (error) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`${CONFIG_FILE} is not a valid StarkFi configuration. Fix it, or run 'starkfi config reset'.`,
			undefined,
			{ cause: error }
		);
	}
}

/** Applies a partial change; `undefined` removes a setting. */
export function updateConfig(change: Partial<StarkfiConfig>): StarkfiConfig {
	const next = configSchema.parse({ ...readConfig(), ...change });
	writePrivateFile(CONFIG_FILE, JSON.stringify(next, null, 2));
	return next;
}

export function resetConfig(): void {
	writePrivateFile(CONFIG_FILE, "{}");
}
