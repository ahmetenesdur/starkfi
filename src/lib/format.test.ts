import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { formatFields } from "./format.js";

const plain = (fields: Record<string, unknown>) =>
	stripVTControlCharacters(formatFields(fields)).split("\n");

describe("formatFields", () => {
	it("prints lists of objects one per line, with names where values alone would be unclear", () => {
		expect(
			plain({
				swaps: [
					{ amountIn: "100 USDC", amountOut: "0.03 ETH", provider: "avnu" },
					{ amountIn: "50 USDC", amountOut: "900 STRK", provider: null },
				],
				balanceChanges: [
					{ amount: "-150", token: "USDC" },
					{ amount: "+0.03", token: "ETH" },
				],
				operations: [{ action: "stake", amount: "50 STRK", validator: "Karnot" }],
			})
		).toEqual([
			"  Swaps            amount in 100 USDC, amount out 0.03 ETH, provider avnu",
			"                   50 USDC 900 STRK",
			"  Balance changes  -150 USDC",
			"                   +0.03 ETH",
			"  Operations       stake: 50 STRK Karnot",
		]);
	});

	it("leaves out what is not known, but not zero or false", () => {
		expect(
			plain({ price: null, note: undefined, items: [], estimatedFeeUsd: 0, deployed: false })
		).toEqual(["  Estimated fee USD  0", "  Deployed           no"]);
	});
});
