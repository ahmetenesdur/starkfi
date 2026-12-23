import { describe, expect, it } from "vitest";
import { mainnetTokens } from "starkzap";
import { ErrorCode } from "../../lib/errors.js";
import { parseAmount } from "./amount.js";

const { USDC } = mainnetTokens;

describe("parseAmount", () => {
	it("keeps every digit", () => {
		expect(parseAmount("0.000001", USDC).toBase()).toBe(1n);
	});

	it.each(["0", "0.0", "-1", "1,5", "1e3", "abc", "", "1.0000001", "Infinity", "0x10"])(
		"rejects %j",
		(input) => {
			expect(() => parseAmount(input, USDC)).toThrow(
				expect.objectContaining({ code: ErrorCode.INVALID_AMOUNT })
			);
		}
	);
});
