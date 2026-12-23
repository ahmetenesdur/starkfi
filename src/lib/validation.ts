import type { Address } from "starkzap";
import { ErrorCode, StarkfiError } from "./errors.js";

// Commands load this file before the SDKs, so it must not import them as values.

/** Contract addresses are felts below 2^251; anything above cannot exist on Starknet. */
const ADDRESS_BOUND = 1n << 251n;

/** Parses an account or contract address. Rejects the zero address, where tokens would be lost. */
export function parseAddress(input: string, label = "address"): Address {
	const value = input.trim();
	if (!/^0x[0-9a-fA-F]{1,64}$/.test(value)) {
		throw new StarkfiError(
			ErrorCode.INVALID_ADDRESS,
			`Invalid ${label} "${input}". Expected a Starknet address: 0x followed by up to 64 hex digits.`
		);
	}
	const felt = BigInt(value);
	if (felt === 0n || felt >= ADDRESS_BOUND) {
		throw new StarkfiError(
			ErrorCode.INVALID_ADDRESS,
			`Invalid ${label} "${input}". ${felt === 0n ? "The zero address cannot hold tokens." : "The value is outside the Starknet address range."}`
		);
	}
	return `0x${felt.toString(16).padStart(64, "0")}` as Address;
}

/** Compares addresses by value: padding and letter case do not matter. */
export function sameAddress(a: string, b: string): boolean {
	return BigInt(a) === BigInt(b);
}

/** Parses a finite number within [min, max], for percentages, thresholds and page numbers. */
export function parseNumber(
	input: string | number,
	label: string,
	{ min = -Infinity, max = Infinity, integer = false } = {}
): number {
	const value = typeof input === "number" ? input : input.trim() === "" ? NaN : Number(input);
	if (
		!Number.isFinite(value) ||
		value < min ||
		value > max ||
		(integer && !Number.isInteger(value))
	) {
		const kind = integer ? "a whole number" : "a number";
		const range =
			min !== -Infinity && max !== Infinity
				? ` between ${min} and ${max}`
				: min !== -Infinity
					? ` of at least ${min}`
					: max !== Infinity
						? ` of at most ${max}`
						: "";
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Invalid ${label} "${input}". Expected ${kind}${range}.`
		);
	}
	return value;
}

export const DEFAULT_SLIPPAGE = 1;
/** Above this a swap is effectively a market order at any price. */
export const MAX_SLIPPAGE = 50;

/** Parses a slippage tolerance in percent (1 = 1%), as fine as one basis point. */
export function parseSlippage(input: string | number | undefined): number {
	return input === undefined
		? DEFAULT_SLIPPAGE
		: parseNumber(input, "slippage", { min: 0.01, max: MAX_SLIPPAGE });
}

/** Matches one of a fixed set of values, ignoring case. */
export function parseChoice<const T extends string>(
	input: string,
	choices: readonly T[],
	label: string
): T {
	const match = choices.find((choice) => choice.toLowerCase() === input.trim().toLowerCase());
	if (match === undefined) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Invalid ${label} "${input}". Choose one of: ${choices.join(", ")}.`
		);
	}
	return match;
}

/** Parses an http(s) URL. Plain http is accepted only for this machine. */
export function parseHttpUrl(input: string, label: string): string {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`Invalid ${label} "${input}". Expected a URL.`
		);
	}
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`Invalid ${label} "${input}". Use https:// (http:// is allowed only for localhost).`
		);
	}
	return url.toString().replace(/\/+$/, "");
}
