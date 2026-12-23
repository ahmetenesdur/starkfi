import { describe, expect, it } from "vitest";
import { fromAddress } from "starkzap";
import { ErrorCode } from "./errors.js";
import {
	parseAddress,
	parseChoice,
	parseHttpUrl,
	parseNumber,
	parseSlippage,
} from "./validation.js";

const code = (run: () => unknown): string => {
	try {
		return `accepted: ${String(run())}`;
	} catch (error) {
		return (error as { code: string }).code;
	}
};

describe("parseAddress", () => {
	it("accepts any valid form and pads it", () => {
		expect(parseAddress(" 0xABC ")).toBe(fromAddress("0xabc"));
	});

	it.each(["0x0", "0x000", "abc", "0xzz", `0x${"f".repeat(64)}`, `0x${"1".repeat(65)}`, ""])(
		"rejects %j",
		(input) => {
			expect(code(() => parseAddress(input))).toBe(ErrorCode.INVALID_ADDRESS);
		}
	);
});

describe("other inputs", () => {
	it("bounds slippage", () => {
		expect(parseSlippage(undefined)).toBe(1);
		expect(parseSlippage("0.5")).toBe(0.5);
		for (const input of ["0", "51", "-1", "1%", "NaN", ""]) {
			expect(code(() => parseSlippage(input))).toBe(ErrorCode.INVALID_INPUT);
		}
	});

	it("rejects fractions where a whole number is needed", () => {
		expect(parseNumber("3", "page", { min: 0, integer: true })).toBe(3);
		expect(code(() => parseNumber("1.5", "page", { integer: true }))).toBe(
			ErrorCode.INVALID_INPUT
		);
	});

	it("matches choices without regard to case and names them in the error", () => {
		expect(parseChoice(" Sepolia ", ["mainnet", "sepolia"], "network")).toBe("sepolia");
		expect(() => parseChoice("goerli", ["mainnet", "sepolia"], "network")).toThrow(
			"Choose one of: mainnet, sepolia"
		);
	});

	it("allows plain http only for this machine", () => {
		expect(parseHttpUrl("http://localhost:5050/", "RPC URL")).toBe("http://localhost:5050");
		for (const url of [
			"http://rpc.example.com",
			"ftp://x",
			"not a url",
			"file:///etc/passwd",
		]) {
			expect(code(() => parseHttpUrl(url, "RPC URL"))).toBe(ErrorCode.INVALID_CONFIG);
		}
	});
});
