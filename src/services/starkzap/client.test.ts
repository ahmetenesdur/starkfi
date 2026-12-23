import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChainId, mainnetTokens } from "starkzap";
import type { PaymasterOptions } from "starknet";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { Session } from "../auth/session.js";
import type { Settings } from "../config/settings.js";
import { connectAccount, createSdk } from "./client.js";

const settings: Settings = {
	network: "mainnet",
	rpcUrl: "https://rpc.example.com/v0_10",
	customRpc: true,
	fees: { mode: "gasless", token: "STRK" },
};

const session: Session = {
	type: "privy",
	network: "mainnet",
	address: "0x1",
	userId: "u",
	walletId: "w",
	publicKey: "0x1ef15c18599971b7beced415a40f0c7deacfd9b0d1819e03d723d8bc943cfca",
	token: "jwt",
	serverUrl: "https://auth.example.com/sign/hash",
};

const network = vi.fn<typeof fetch>();

/** Answers the reads every connection starts with; everything else is up to the test. */
function node(answer: (url: string, method: string) => Response) {
	network.mockImplementation((url, init) => {
		const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
		if (method === "starknet_chainId") {
			return Promise.resolve(
				Response.json({ jsonrpc: "2.0", id, result: "0x534e5f4d41494e" })
			);
		}
		if (method === "starknet_getClassHashAt") {
			return Promise.resolve(Response.json({ jsonrpc: "2.0", id, result: "0x1" }));
		}
		return Promise.resolve(answer(String(url), method));
	});
}

beforeEach(() => vi.stubGlobal("fetch", network));
afterEach(() => vi.unstubAllGlobals());

describe("errors that pass through starknet.js", () => {
	it("keep the code of an unreachable RPC endpoint", async () => {
		node(() => new Response("overloaded", { status: 503 }));
		const wallet = await connectAccount(
			createSdk(settings, null),
			settings.fees,
			null,
			ChainId.MAINNET
		);
		const error: unknown = await wallet
			.balanceOf(mainnetTokens.STRK)
			.catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(StarkfiError);
		expect(error).toMatchObject({ code: ErrorCode.NETWORK_ERROR });
	});

	it("keep the code of an auth server that is offline while it should sponsor a transaction", async () => {
		node((_url, method) =>
			// The account answers that it supports transactions sent by a paymaster.
			method === "starknet_call"
				? Response.json({ jsonrpc: "2.0", id: 0, result: ["0x1"] })
				: Response.json({ message: "Application not found" }, { status: 404 })
		);
		const wallet = await connectAccount(
			createSdk(settings, session),
			settings.fees,
			session,
			ChainId.MAINNET
		);
		const call = { contractAddress: "0x1", entrypoint: "transfer", calldata: [] };
		await expect(wallet.execute([call])).rejects.toMatchObject({
			code: ErrorCode.AUTH_SERVER_UNAVAILABLE,
			details: { serverUrl: "https://auth.example.com" },
		});
	});

	it("say that AVNU's paymaster is unavailable, and not that a contract refused", async () => {
		const sdk = createSdk(settings, null);
		const { paymaster } = (sdk as unknown as { config: { paymaster: PaymasterOptions } })
			.config;
		const post = (method: string) =>
			paymaster.baseFetch!("https://paymaster.example.com", {
				method: "POST",
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
			});
		const refused = new TypeError("fetch failed", {
			cause: Object.assign(new Error(), { code: "ECONNREFUSED" }),
		});
		for (const answer of [
			() => Promise.resolve(new Response("Forbidden", { status: 403 })),
			() => Promise.resolve(Response.json({ error: { code: -32005 } }, { status: 429 })),
			() => Promise.reject(refused),
		]) {
			network.mockImplementation(answer);
			for (const method of ["paymaster_buildTransaction", "paymaster_executeTransaction"]) {
				await expect(post(method)).rejects.toMatchObject({
					code: ErrorCode.PROVIDER_UNAVAILABLE,
					message: expect.stringContaining("so nothing was sent") as string,
				});
			}
		}

		// Without the version of the protocol it is still a transaction that was taken.
		const taken = { result: { transaction_hash: "0xabc" } };
		network.mockResolvedValue(Response.json(taken));
		const answer = await post("paymaster_executeTransaction");
		await expect(answer.json()).resolves.toEqual(taken);
	});

	it("report a transaction as pending when the auth server gives no clear answer", async () => {
		const internal = {
			jsonrpc: "2.0",
			id: 1,
			error: { code: -32603, message: "no answer in 30 s" },
		};
		node(() => Response.json(internal, { status: 504 }));
		const sdk = createSdk(settings, session);
		const { paymaster } = (sdk as unknown as { config: { paymaster: PaymasterOptions } })
			.config;
		const post = (method: string) =>
			paymaster.baseFetch!("https://auth.example.com/paymaster", {
				method: "POST",
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
			});
		await expect(post("paymaster_executeTransaction")).rejects.toMatchObject({
			code: ErrorCode.TX_PENDING,
		});
		await expect(post("paymaster_buildTransaction")).resolves.toMatchObject({ status: 504 });

		// The session was revoked while the transaction was prepared.
		const unauthorized = { error: { code: "UNAUTHORIZED", message: "Unauthorized" } };
		node(() => Response.json(unauthorized, { status: 401 }));
		await expect(post("paymaster_executeTransaction")).rejects.toMatchObject({
			code: ErrorCode.SESSION_EXPIRED,
		});

		// The server is gone, so it cannot have sent anything.
		node(() => Response.json({ message: "Application not found" }, { status: 404 }));
		await expect(post("paymaster_executeTransaction")).rejects.toMatchObject({
			code: ErrorCode.AUTH_SERVER_UNAVAILABLE,
		});
	});
});
