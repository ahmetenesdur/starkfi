import { afterEach, describe, expect, it, vi } from "vitest";
import { Amount, mainnetTokens } from "starkzap";
import {
	formatAmount,
	formatAmountShort,
	formatUnits,
	formatUsd,
	truncateDecimals,
	usdValue,
} from "./amounts.js";

const { USDC, STRK } = mainnetTokens;

afterEach(() => vi.unstubAllEnvs());

describe("amounts", () => {
	it("prints amounts the same way on every machine, so they can be parsed back", () => {
		vi.stubEnv("LC_ALL", "tr_TR.UTF-8");
		const amount = Amount.parse("1234567.89", USDC);
		expect(formatAmount(amount)).toBe("1234567.89 USDC");
		expect(Amount.parse(formatAmount(amount).split(" ")[0]!, USDC).eq(amount)).toBe(true);
	});

	it("converts base units exactly", () => {
		expect(formatUnits(1n, 18)).toBe("0.000000000000000001");
		expect(formatUnits(-1500000n, 6)).toBe("-1.5");
		expect(formatUnits(123456789012345678901234567890n, 18)).toBe(
			"123456789012.34567890123456789"
		);
		expect(formatUnits(42n, 0)).toBe("42");
	});

	it("never rounds a balance up or shows dust as zero", () => {
		expect(truncateDecimals("0.9999999")).toBe("0.999999");
		expect(formatAmountShort(Amount.fromRaw(1n, STRK))).toBe("<0.000001 STRK");
		expect(truncateDecimals("12.000000001")).toBe("12");
		expect(truncateDecimals("0")).toBe("0");
	});

	it("values amounts in USD", () => {
		expect(usdValue(2_500_000n, USDC, 0.998)).toBeCloseTo(2.495);
		expect([formatUsd(1234.5), formatUsd(0.001), formatUsd(-3), formatUsd(0)]).toEqual([
			"$1234.50",
			"<$0.01",
			"-$3.00",
			"$0.00",
		]);
	});
});
