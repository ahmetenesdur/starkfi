import { rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DATA_DIR } from "../../lib/config.js";
import { readPrivateFile, writePrivateFile } from "../../lib/private-file.js";
import { ACCOUNT_CLASSES, NETWORKS } from "../../lib/types.js";

/** Signs through an auth server that holds the Privy credentials. */
const privySessionSchema = z.object({
	type: z.literal("privy"),
	network: z.enum(NETWORKS),
	address: z.string(),
	userId: z.string(),
	walletId: z.string(),
	publicKey: z.string(),
	/** Bearer token for the auth server; it can sign transactions until it expires. */
	token: z.string(),
	/** `<auth server>/sign/hash`. The Telegram bot writes this file too, so the shape is shared. */
	serverUrl: z.string(),
});

/** Signs on this machine with a key from an encrypted keystore or STARKFI_PRIVATE_KEY. */
const localSessionSchema = z.object({
	type: z.literal("local"),
	network: z.enum(NETWORKS),
	address: z.string(),
	publicKey: z.string(),
	accountClass: z.enum(ACCOUNT_CLASSES),
});

const sessionSchema = z.discriminatedUnion("type", [privySessionSchema, localSessionSchema]);

export type PrivySession = z.infer<typeof privySessionSchema>;
export type LocalSession = z.infer<typeof localSessionSchema>;
export type Session = z.infer<typeof sessionSchema>;

const SESSION_FILE = join(DATA_DIR, "session.json");

/** The session on disk, or null when there is none or it is not usable. */
export function loadSession(): Session | null {
	const raw = readPrivateFile(SESSION_FILE);
	if (raw === null) return null;
	try {
		return sessionSchema.safeParse(JSON.parse(raw)).data ?? null;
	} catch {
		return null;
	}
}

export function saveSession(session: Session): void {
	writePrivateFile(SESSION_FILE, JSON.stringify(sessionSchema.parse(session), null, 2));
}

export function clearSession(): void {
	rmSync(SESSION_FILE, { force: true });
}

/** The token's `exp`, read without verifying the signature: only the server's answer is binding. */
export function sessionTokenExpiry(token: string): Date | null {
	try {
		const payload: unknown = JSON.parse(
			Buffer.from(token.split(".")[1] ?? "", "base64url").toString()
		);
		if (typeof payload !== "object" || payload === null || !("exp" in payload)) return null;
		return typeof payload.exp === "number" && payload.exp > 0
			? new Date(payload.exp * 1000)
			: null;
	} catch {
		return null;
	}
}
