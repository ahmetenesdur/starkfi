import { tryGetContext } from "hono/context-storage";

type Level = "info" | "warn" | "error";
type LogFields = Record<string, unknown>;
type LogValue = string | number | boolean | null | undefined;

/** Upstream error bodies can be whole HTML pages; a log line keeps this much of each value. */
const MAX_VALUE_LENGTH = 2_000;

/** What may stand before the @ of an address inside JSON, a URL or a sentence. */
const LOCAL_PART = String.raw`[^\s@"<>()[\],;:\\/=?&]`;
// The lookbehind lets a match start only at the beginning of a run of such characters, so that a
// long run without an address is scanned once.
const EMAIL = new RegExp(
	String.raw`(?<!${LOCAL_PART})(${LOCAL_PART})${LOCAL_PART}*(?:@|%40)((?:[a-z\d-]+\.)+[a-z]{2,})`,
	"gi"
);
const TOKEN = /\beyJ[\w-]*(?:\.[\w-]*){0,2}|\b(?:Bearer|Basic)\s+[\w.~+/=-]{16,}/g;

/** Masks email addresses as a***@example.com and removes tokens, wherever they occur in a text. */
function redact(text: string): string {
	return text
		.slice(0, 2 * MAX_VALUE_LENGTH)
		.replace(TOKEN, "[token]")
		.replace(EMAIL, "$1***@$2")
		.slice(0, MAX_VALUE_LENGTH);
}

/** The message of an error and of its causes: fetch() reports only "fetch failed" itself. */
function describeError(error: Error): string {
	const message = error.message || ("code" in error ? String(error.code) : error.name);
	return error.cause instanceof Error ? `${message}: ${describeError(error.cause)}` : message;
}

function toLogValue(value: unknown): LogValue {
	if (value === null || value === undefined) return value;
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "string") return redact(value);
	return redact(value instanceof Error ? describeError(value) : JSON.stringify(value));
}

/** `12:30:01 ERROR SIGN_HASH_FAILED walletId=abc error="fetch failed"`, a stack trace below it. */
function formatText(level: Level, message: string, entry: Record<string, LogValue>): string {
	const { stack, ...fields } = entry;
	const pairs = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => {
			const text = String(value);
			return `${key}=${/^[^\s"]+$/.test(text) ? text : JSON.stringify(text)}`;
		});
	const time = new Date().toTimeString().slice(0, 8);
	const line = [time, level.toUpperCase(), message, ...pairs].join(" ");
	return stack === undefined ? line : `${line}\n${stack}`;
}

/**
 * Writes one log line. Inside a request the line carries the request id, which the client
 * receives as the X-Request-Id response header.
 */
function write(level: Level, message: string, fields: LogFields = {}): void {
	const entry: Record<string, LogValue> = {};
	for (const [key, value] of Object.entries(fields)) entry[key] = toLogValue(value);
	entry.requestId = tryGetContext()?.get("requestId");

	console[level](
		process.env.NODE_ENV === "production"
			? JSON.stringify({ time: new Date().toISOString(), level, message, ...entry })
			: formatText(level, message, entry)
	);
}

/**
 * The server's only way to log: one JSON object per line in production, readable text otherwise.
 * Every value is redacted, so callers may pass addresses and upstream responses as they are.
 */
export const log = {
	info: (message: string, fields?: LogFields) => write("info", message, fields),
	warn: (message: string, fields?: LogFields) => write("warn", message, fields),
	error: (message: string, fields?: LogFields) => write("error", message, fields),
};
