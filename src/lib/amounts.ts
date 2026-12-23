import type { Amount, Token } from "starkzap";

/**
 * Formats an amount as "1234.5 USDC".
 *
 * StarkFi never uses Amount.toFormatted(): it follows the machine's locale
 * ("1.234,5" in Turkey, "1,234.5" in the US), so its output cannot be parsed
 * back, compared, or read reliably by an agent.
 */
export function formatAmount(amount: Amount, symbol = amount.getSymbol()): string {
	return symbol ? `${amount.toUnit()} ${symbol}` : amount.toUnit();
}

/** Decimal string of a base-unit integer, without floating point. Accepts negative values. */
export function formatUnits(base: bigint, decimals: number): string {
	const negative = base < 0n;
	const digits = (negative ? -base : base).toString().padStart(decimals + 1, "0");
	const whole = digits.slice(0, digits.length - decimals);
	const fraction = decimals === 0 ? "" : digits.slice(-decimals).replace(/0+$/, "");
	return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Shortens a decimal string for tables: at most `places` decimals, never rounding up. */
export function truncateDecimals(value: string, places = 6): string {
	const [whole = "0", fraction = ""] = value.split(".");
	const kept = fraction.slice(0, places).replace(/0+$/, "");
	if (kept) return `${whole}.${kept}`;
	// A non-zero dust amount must not read as zero.
	return fraction.replace(/0+$/, "") && /^-?0+$/.test(whole)
		? `<0.${"0".repeat(places - 1)}1`
		: whole;
}

/** Table form of an amount: "1234.567891 USDC". */
export function formatAmountShort(amount: Amount, symbol = amount.getSymbol()): string {
	const value = truncateDecimals(amount.toUnit());
	return symbol ? `${value} ${symbol}` : value;
}

/**
 * USD value of an amount. Prices are floating point, so this is for display,
 * limits and allocation math, never for sizing a transfer in base units.
 */
export function usdValue(base: bigint, token: Pick<Token, "decimals">, price: number): number {
	return Number(formatUnits(base, token.decimals)) * price;
}

export function formatUsd(value: number): string {
	const abs = Math.abs(value);
	if (abs > 0 && abs < 0.01) return value < 0 ? "-<$0.01" : "<$0.01";
	return `${value < 0 ? "-" : ""}$${abs.toFixed(2)}`;
}
