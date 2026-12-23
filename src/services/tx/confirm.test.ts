import { describe, expect, it, vi } from "vitest";
import type { RpcProvider } from "starknet";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { waitForConfirmation } from "./confirm.js";

const submitted = { hash: "0xabc", explorerUrl: "https://voyager.online/tx/0xabc" };
const fast = { pollMs: 1, timeoutMs: 200 };

function provider(...statuses: unknown[]): RpcProvider {
	const getTransactionStatus = vi.fn();
	for (const status of statuses.slice(0, -1)) {
		if (status instanceof Error) getTransactionStatus.mockRejectedValueOnce(status);
		else getTransactionStatus.mockResolvedValueOnce(status);
	}
	getTransactionStatus.mockResolvedValue(statuses.at(-1));
	return {
		getTransactionStatus,
		getTransactionReceipt: vi.fn().mockResolvedValue({
			events: [{ from_address: "0x1", keys: ["0x2"], data: ["0x3"] }],
			actual_fee: { amount: "0x64", unit: "FRI" },
		}),
	} as unknown as RpcProvider;
}

describe("waitForConfirmation", () => {
	it("reports a reverted transaction as failed although its block is accepted", async () => {
		const reverted = {
			finality_status: "ACCEPTED_ON_L2",
			execution_status: "REVERTED",
			failure_reason: "0x753235365f737562204f766572666c6f77 ('u256_sub Overflow')",
		};
		const error: unknown = await waitForConfirmation(provider(reverted), submitted, fast).catch(
			(e: unknown) => e
		);
		expect(error).toBeInstanceOf(StarkfiError);
		expect((error as StarkfiError).code).toBe(ErrorCode.TX_REVERTED);
		expect((error as StarkfiError).message).toContain("Insufficient token balance");
		expect((error as StarkfiError).details).toEqual({
			txHash: "0xabc",
			explorerUrl: submitted.explorerUrl,
		});
	});

	it("waits through lookup failures and early states, then returns events and fee", async () => {
		const result = await waitForConfirmation(
			provider(
				new Error("Transaction hash not found"),
				{ finality_status: "RECEIVED" },
				{ finality_status: "PRE_CONFIRMED", execution_status: "SUCCEEDED" },
				{ finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED" }
			),
			submitted,
			fast
		);
		expect(result).toEqual({
			events: [{ contract: "0x1", keys: ["0x2"], data: ["0x3"] }],
			networkFee: { amount: 100n, unit: "STRK" },
		});
	});

	describe("sent by a paymaster, which can name any transaction", () => {
		const accepted = { finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED" };
		const paid = (isDone: () => Promise<boolean>) => ({
			...submitted,
			paymaster: { isDone, fee: null },
		});

		it("confirms it once the account has done what the user signed", async () => {
			// The node that answers can be behind the one that confirmed.
			const isDone = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
			await expect(
				waitForConfirmation(provider(accepted), paid(isDone), fast)
			).resolves.toMatchObject({ networkFee: { amount: 100n } });
			expect(isDone).toHaveBeenCalledTimes(2);
		});

		it("says that the outcome is open when the account has not", async () => {
			const isDone = () => Promise.resolve(false);
			await expect(
				waitForConfirmation(provider(accepted), paid(isDone), {
					pollMs: 1,
					until: Date.now() + 20,
				})
			).rejects.toMatchObject({
				code: ErrorCode.TX_PENDING,
				message: expect.stringContaining("did not do what you signed") as string,
			});
		});
	});

	it("goes without a receipt that it cannot read", async () => {
		const node = provider({ finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED" });
		const actual_fee = { amount: "0x64", unit: "FRI" };
		for (const receipt of [{ events: [] }, { events: [{ from_address: "0x1" }], actual_fee }]) {
			vi.mocked(node.getTransactionReceipt).mockResolvedValue(receipt as never);
			await expect(waitForConfirmation(node, submitted, fast)).resolves.toBeNull();
		}
	});

	it("says a slow transaction is pending and warns against sending it again", async () => {
		const error: unknown = await waitForConfirmation(
			provider({ finality_status: "RECEIVED" }),
			submitted,
			{ pollMs: 1, until: Date.now() + 20 }
		).catch((e: unknown) => e);
		expect((error as StarkfiError).code).toBe(ErrorCode.TX_PENDING);
		expect((error as StarkfiError).message).toContain("starkfi tx-status 0xabc");
	});
});
