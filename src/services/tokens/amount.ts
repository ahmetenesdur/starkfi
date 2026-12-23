import { Amount, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";

/** Whether the user asks for everything there is. */
export function isMax(input: string): boolean {
	return input.trim().toLowerCase() === "max";
}

/** Parses a user-entered token amount. Zero, negative and over-precise amounts are errors. */
export function parseAmount(input: string, token: Token, label = "amount"): Amount {
	const value = input.trim();
	if (!/^\d+(\.\d+)?$/.test(value)) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`Invalid ${label} "${input}". Use a plain decimal number such as 10 or 0.5.`
		);
	}
	const decimals = value.split(".")[1]?.length ?? 0;
	if (decimals > token.decimals) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`Invalid ${label} "${input}". ${token.symbol} has ${token.decimals} decimal places.`
		);
	}
	const amount = Amount.parse(value, token);
	if (amount.isZero()) {
		throw new StarkfiError(ErrorCode.INVALID_AMOUNT, `The ${label} must be greater than zero.`);
	}
	return amount;
}
