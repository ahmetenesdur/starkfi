import { ErrorCode, StarkfiError } from "./errors.js";
import { plainText } from "./text.js";

/**
 * Turns errors from Starknet nodes, paymasters and contracts into one sentence.
 *
 * Cairo panics arrive as felts that encode short strings, often already annotated
 * by the node: `0x7532... ('u256_sub Overflow')`, wrapped in one line per contract
 * the panic passed through. Only the innermost reason says what went wrong.
 */

const KNOWN: readonly [pattern: RegExp, explanation: string][] = [
	[
		/dusty-collateral-balance/i,
		"The collateral is below the pool's minimum position size. Use a larger amount.",
	],
	[
		/dusty-debt-balance/i,
		"The debt is below the pool's minimum position size. Use a larger amount.",
	],
	[/not-collateralized/i, "The position would not have enough collateral for its debt."],
	[
		/utilization-exceeded/i,
		"The pool has too little left to lend or pay out. Use a smaller amount.",
	],
	[/debt-cap-exceeded/i, "The pool lends no more of this token at the moment."],
	[
		/invalid-oracle/i,
		"The pool has no current price for this pair, so it refuses changes. Try again later.",
	],
	[/contract-paused/i, "The protocol has paused this contract."],
	[/insufficient allowance/i, "The contract is not approved to spend enough of the token."],
	[
		/insufficient[ _]balance|exceeds? balance|balance is smaller|u(128|256)_sub overflow/i,
		"Insufficient token balance.",
	],
	[/u(128|256)_(add|mul) overflow/i, "The amount is too large."],
	[
		/insufficient tokens? received|min[._ -]?received|slippage|clear_at_least/i,
		"The price moved beyond the slippage tolerance. Get a new quote, or allow more slippage.",
	],
	[
		/invalid-signature|invalid signature|is_valid_signature/i,
		"The account rejected the signature. Log in again, or check that this key owns the account.",
	],
	[
		/invalid-timestamp|transaction expired/i,
		"The transaction expired before it was included. Try again.",
	],
	[
		/(invalid|account|transaction)[ _]nonce|nonce[ _](too|is)/i,
		"Another transaction from this account is in progress. Wait for it, then try again.",
	],
	[
		/requested contract address .* is not deployed|contract not found/i,
		"The contract does not exist on this network. If it is your account, run 'starkfi deploy'.",
	],
	[
		/exceeded the maximum data length/i,
		"The operations return more data than the account can report in one transaction. Do fewer at once, or use another swap provider.",
	],
	[
		/token_not_supported/i,
		"The paymaster does not take this token for network fees. Choose another with 'starkfi config set-gas-token <token>'.",
	],
	[
		/not compatible with SNIP-9/i,
		"The paymaster cannot act for this account. Pay fees in STRK without it: 'starkfi config set-gas-token direct'.",
	],
	[
		/x-paymaster-api-key is invalid/i,
		"The paymaster has no credits to sponsor this transaction. Turn gasfree mode off with 'starkfi config set-gasfree off'.",
	],
];

/** Wrappers that say a call failed, not why. */
const NOISE = /^(entrypoint_failed|argent\/multicall-failed|multicall[-_ ]failed|)$/i;

const MAX_LENGTH = 300;

/** The JSON form of an error, the same from the CLI and the MCP server. */
export interface ErrorReport {
	success: false;
	code: ErrorCode;
	error: string;
	details?: Record<string, unknown>;
}

export function reportError(error: unknown): ErrorReport {
	return {
		success: false,
		code: error instanceof StarkfiError ? error.code : ErrorCode.UNKNOWN,
		error: explainError(error),
		...(error instanceof StarkfiError && error.details ? { details: error.details } : {}),
	};
}

export function explainError(error: unknown): string {
	if (error instanceof StarkfiError) return error.message;

	const text = errorText(error);
	// JSON.parse quotes the first characters of what it got, which look like a reason.
	if (/is not valid JSON|unexpected end of JSON|<!doctype|<html/i.test(text)) {
		return "A service answered with something other than data, probably an error page. Try again later.";
	}
	const reasons = panicReasons(text);
	const subject = reasons.length > 0 ? reasons.join("; ") : text;
	const known = KNOWN.find(([pattern]) => pattern.test(subject));
	if (known) return known[1];

	if (reasons.length > 0) {
		return `The contract refused: ${plainText(reasons.join("; "), MAX_LENGTH)}.`;
	}
	return plainText(endOfTrace(text), MAX_LENGTH);
}

/** A trace lists the contracts on the way to a failure. What failed is on its last line. */
function endOfTrace(text: string): string {
	const last = text.trimEnd().split("\n").at(-1) ?? "";
	const isTrace = text.includes("Error in the called contract");
	return isTrace && !last.startsWith("Unknown location") ? last : text;
}

/** What the error itself says, in its own words. */
export function errorText(error: unknown): string {
	if (typeof error !== "object" || error === null) return String(error);

	// starknet.js RpcError puts the whole request into its message; the node's answer is in baseError.
	if ("baseError" in error && typeof error.baseError === "object" && error.baseError !== null) {
		const { message, data } = error.baseError as { message?: unknown; data?: unknown };
		return [message, innermost(data)].filter(Boolean).join(": ");
	}
	// Schema errors list issues as JSON in their message.
	if ("issues" in error && Array.isArray(error.issues)) {
		const issue = error.issues[0] as { path?: PropertyKey[]; message?: string } | undefined;
		return `Unexpected data at ${issue?.path?.join(".") || "the top level"}: ${issue?.message}`;
	}
	return error instanceof Error ? error.message : JSON.stringify(error);
}

/**
 * The message at the bottom of an error object. Nodes nest one per contract:
 * `{ execution_error: { contract_address, error: { contract_address, error: "0x... ('reason')" } } }`.
 */
function innermost(data: unknown): string {
	if (typeof data === "string") return data;
	if (typeof data !== "object" || data === null) return "";
	const { execution_error, revert_error, error } = data as Record<string, unknown>;
	return innermost(execution_error ?? revert_error ?? error) || JSON.stringify(data);
}

function panicReasons(text: string): string[] {
	const quoted = [...text.matchAll(/\('([^']*)'\)|"(?!0x)([^"\\\n]{4,120})"/g)].map(
		(m) => m[1] ?? m[2] ?? ""
	);
	const candidates =
		quoted.length > 0 ? quoted : [...text.matchAll(/0x([0-9a-f]{6,62})\b/gi)].map(decode);
	return [...new Set(candidates.map((reason) => reason.trim()))].filter(
		(reason) => !NOISE.test(reason)
	);
}

/** Decodes a felt as a Cairo short string; "" when it is a number or an address. */
function decode([, digits = ""]: RegExpMatchArray): string {
	const bytes = Buffer.from(digits.padStart(digits.length + (digits.length % 2), "0"), "hex");
	return bytes.every((byte) => byte >= 0x20 && byte < 0x7f) ? bytes.toString("ascii") : "";
}
