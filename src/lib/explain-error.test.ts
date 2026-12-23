import { describe, expect, it } from "vitest";
import { RpcError } from "starknet";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "./errors.js";
import { explainError, reportError } from "./explain-error.js";

const wrapped = (reason: string) =>
	`Error in contract (contract address: 0x01, class hash: 0x02, selector: 0x03):
(0x617267656e742f6d756c746963616c6c2d6661696c6564 ('argent/multicall-failed'), 0x0 (''), ${reason}, 0x454e545259504f494e545f4641494c4544 ('ENTRYPOINT_FAILED')).`;

describe("explainError", () => {
	it("finds the reason inside a nested panic", () => {
		expect(
			explainError(wrapped("0x753235365f737562204f766572666c6f77 ('u256_sub Overflow')"))
		).toBe("Insufficient token balance.");
		expect(explainError(wrapped("0x1 ('Pool is paused')"))).toBe(
			"The contract refused: Pool is paused."
		);
	});

	it.each(["<!DOCTYPE html><title>502 Bad Gateway</title>", "Too many requests", ""])(
		"does not take the answer %j of a service for one of a contract",
		(answer) => {
			let error: unknown;
			try {
				JSON.parse(answer);
			} catch (reason) {
				error = reason;
			}
			expect(explainError(error)).toMatch(
				/^A service answered with something other than data/
			);
		}
	);

	it("recognizes a missing balance, whichever check of the node finds it", () => {
		for (const message of [
			"Account balance is smaller than the transaction's maximal fee",
			"Resources bounds ({ l1_gas: 1 }) exceed balance (0).",
		]) {
			expect(explainError(new Error(message))).toBe("Insufficient token balance.");
		}
	});

	it("decodes a reason the node left as felts, and leaves numbers and addresses alone", () => {
		expect(explainError("Execution failed: 0x506f6f6c20697320706175736564")).toBe(
			"The contract refused: Pool is paused."
		);
		// Some nodes put the felts into a list.
		expect(explainError('Contract error: ["0x506f6f6c20697320706175736564"]')).toBe(
			"The contract refused: Pool is paused."
		);
		const address = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
		expect(explainError(`Unknown pool ${address}`)).toBe(`Unknown pool ${address}`);
	});

	it("shows the end of a long trace, where the reason is", () => {
		const frame = (depth: number) =>
			`${depth}: Error in the called contract (contract address: 0x0${depth}, class hash: 0x02, selector: 0x03):
Error at pc=0:4691:
Cairo traceback (most recent call last):
Unknown location (pc=0:74)

`;
		const reason = "Entry point EntryPointSelector(0x3) not found in contract.";
		const trace = `Transaction execution has failed:\n${[0, 1, 2, 3].map(frame).join("")}${reason}`;
		expect(explainError(trace)).toBe(reason);
	});

	it("reads the node's answer from an RPC error, not the request it repeats", () => {
		const error = new RpcError(
			{
				code: 41,
				message: "Transaction execution error",
				data: {
					transaction_index: 0,
					execution_error: {
						contract_address: "0x1",
						class_hash: "0x2",
						selector: "0x3",
						error: "0x496e76616c6964 ('Pool is paused')",
					},
				},
			} as never,
			"starknet_simulateTransactions",
			{ nonce: "0x5" }
		);
		// The word "nonce" in the request used to hide every such error.
		expect(explainError(error)).toBe("The contract refused: Pool is paused.");
	});

	it("explains real nonce conflicts", () => {
		expect(
			explainError(new Error("Invalid transaction nonce of contract at address 0x1"))
		).toContain("Another transaction from this account is in progress");
	});

	it("shows one readable line for schema errors", () => {
		const { error } = z.object({ apy: z.number() }).safeParse({ apy: "high" });
		expect(explainError(error)).toMatch(/^Unexpected data at apy: /);
	});
});

describe("reportError", () => {
	it("keeps the code and details agents branch on", () => {
		expect(
			reportError(new StarkfiError(ErrorCode.TX_PENDING, "Wait.", { txHash: "0x1" }))
		).toEqual({
			success: false,
			code: "TX_PENDING",
			error: "Wait.",
			details: { txHash: "0x1" },
		});
		expect(reportError(new Error("boom"))).toEqual({
			success: false,
			code: "UNKNOWN",
			error: "boom",
		});
	});
});
