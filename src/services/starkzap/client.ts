import { config as starknetConfig, LibraryError, type PaymasterOptions } from "starknet";
import {
	accountPresets,
	AvnuDcaProvider,
	AvnuSwapProvider,
	EkuboSwapProvider,
	fromAddress,
	PrivySigner,
	StarkZap,
	VesuLendingProvider,
	type Address,
	type ChainId,
	type FeeMode,
	type Logger,
	type SignerInterface,
	type WalletInterface,
} from "starkzap";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { cachedFetch } from "../../lib/http.js";
import type { Network } from "../../lib/types.js";
import { apiSignHash, authServerFetch, sessionServerUrl } from "../api/client.js";
import type { Session } from "../auth/session.js";
import type { FeeSetting, Settings } from "../config/settings.js";
import { rpcFetch } from "../rpc/fetch.js";
import { isSubmission, submitOnce } from "../rpc/submission.js";
import { resolveToken } from "../tokens/tokens.js";
import { SIGNATURE_VALID_SECONDS } from "../tx/paymaster.js";
import { LocalSigner } from "../wallet/local.js";

export type StarkZapWallet = WalletInterface;

// Starkzap builds its RPC provider without a fetch option; starknet.js takes it from here.
starknetConfig.set("fetch", rpcFetch);
// starknet.js logs INFO to stdout, which carries command results and the MCP protocol.
starknetConfig.set("logLevel", "ERROR");
// Errors thrown by the fetch functions given to starknet.js pass through its RPC and
// paymaster clients. Those rethrow LibraryErrors as they are, but reduce any other
// error to its message; code and details, and with them the exit code, would be lost.
Object.setPrototypeOf(StarkfiError.prototype, LibraryError.prototype);

const AVNU_PAYMASTER_URLS: Record<Network, string> = {
	mainnet: "https://starknet.paymaster.avnu.fi",
	sepolia: "https://sepolia.paymaster.avnu.fi",
};

/** Longer than the auth server waits for AVNU (30 s), so that its own answer arrives first. */
const PAYMASTER_TIMEOUT_MS = 45_000;

/** STARKFI_DEBUG=1 prints the SDK's diagnostics to stderr; stdout stays machine-readable. */
const stderrLogger: Logger = {
	debug: (...args) => console.error(...args),
	info: (...args) => console.error(...args),
	warn: (...args) => console.error(...args),
	error: (...args) => console.error(...args),
};

export function createSdk(settings: Settings, session: Session | null): StarkZap {
	return new StarkZap({
		network: settings.network,
		rpcUrl: settings.rpcUrl,
		...(settings.fees.mode === "direct"
			? {}
			: { paymaster: paymasterOptions(settings.network, session) }),
		...(process.env.STARKFI_DEBUG
			? { logging: { logger: stderrLogger, logLevel: "debug" as const } }
			: {}),
	});
}

/**
 * Privy sessions reach the paymaster through their auth server, which holds the
 * credits for sponsored gas. Local wallets talk to AVNU directly; that needs an
 * API key only for sponsored gas.
 */
function paymasterOptions(network: Network, session: Session | null): PaymasterOptions {
	if (session?.type === "privy") {
		const baseUrl = sessionServerUrl(session);
		return {
			nodeUrl: `${baseUrl}/paymaster`,
			headers: { Authorization: `Bearer ${session.token}` },
			// Reports an unreachable or replaced auth server clearly instead of a
			// JSON-RPC parse error from the paymaster client.
			baseFetch: (input: string | URL | Request, init?: RequestInit) =>
				authServerFetch(baseUrl, input, { ...init, timeoutMs: PAYMASTER_TIMEOUT_MS, send }),
		};
	}
	const apiKey = process.env.AVNU_PAYMASTER_API_KEY;
	return {
		nodeUrl: AVNU_PAYMASTER_URLS[network],
		...(apiKey ? { headers: { "x-paymaster-api-key": apiKey } } : {}),
		baseFetch: async (input: string | URL | Request, init?: RequestInit) => {
			let response: Response;
			try {
				const signal = AbortSignal.timeout(PAYMASTER_TIMEOUT_MS);
				response = await send(input, { ...init, signal });
			} catch (error) {
				if (error instanceof StarkfiError) throw error;
				throw paymasterUnavailable("no connection", error);
			}
			// starknet.js would report how it stumbled over a web page.
			const body: unknown = await response
				.clone()
				.json()
				.catch(() => undefined);
			if (response.status === 429 || !rpcAnswerSchema.safeParse(body).success) {
				throw paymasterUnavailable(`HTTP ${response.status}`);
			}
			return response;
		},
	};
}

/** Accepts whatever submitOnce() does, or a transaction that was taken would count as not sent. */
const rpcAnswerSchema = z.union([
	z.object({ result: z.looseObject({}) }),
	z.object({ error: z.looseObject({ code: z.number() }) }),
]);

function paymasterUnavailable(reason: string, cause?: unknown): StarkfiError {
	return new StarkfiError(
		ErrorCode.PROVIDER_UNAVAILABLE,
		`AVNU's paymaster is unavailable (${reason}), so nothing was sent. Try again later, or pay ` +
			"fees in STRK without it: 'starkfi config set-gas-token direct'.",
		{ service: "paymaster" },
		{ cause }
	);
}

/** Carries the paymaster client's requests, which are JSON-RPC and never batched. */
const send: typeof fetch = (input, init) => {
	const { method } = JSON.parse(String(init?.body)) as { method: string };
	return isSubmission(method)
		? submitOnce(
				() => fetch(input, init),
				`for ${SIGNATURE_VALID_SECONDS / 60} minutes after it was signed`
			)
		: fetch(input, init);
};

export function feeModeOf(fees: FeeSetting, chainId: ChainId): FeeMode {
	switch (fees.mode) {
		case "direct":
			return "user_pays";
		case "gasfree":
			return { type: "paymaster" };
		case "gasless":
			return { type: "paymaster", gasToken: resolveToken(fees.token, chainId).address };
	}
}

/** Opens an account that can be read but not signed for. */
const readOnlySigner: SignerInterface = {
	getPubKey: () => Promise.resolve("0x1"),
	signRaw: () =>
		Promise.reject(
			new StarkfiError(ErrorCode.AUTH_REQUIRED, "This account is open for reading only.")
		),
};

/** Starkzap wallets always have an address; public reads never use it. */
const PLACEHOLDER_ADDRESS = fromAddress("0x1");

/**
 * Shared cache for protocol APIs. Starkzap asks them once per item it looks up,
 * and market data changes slowly enough for a command or a burst of tool calls.
 */
export const protocolFetch = cachedFetch(60_000);

/**
 * Connects the account the settings describe: the session's own account, a
 * watched address (read-only), or no particular account at all.
 */
export async function connectAccount(
	sdk: StarkZap,
	fees: FeeSetting,
	session: Session | null,
	chainId: ChainId,
	watched?: Address
): Promise<StarkZapWallet> {
	const wallet = await sdk.connectWallet({
		feeMode: feeModeOf(fees, chainId),
		...accountOf(session, watched),
	});

	wallet.lending().registerProvider(new VesuLendingProvider({ fetcher: protocolFetch }), true);
	wallet.registerSwapProvider(new AvnuSwapProvider(), true);
	wallet.registerSwapProvider(new EkuboSwapProvider());
	wallet.dca().registerProvider(new AvnuDcaProvider(), true);
	// The options of the first call stick to the wallet.
	if (chainId.isMainnet()) wallet.troves({ fetcher: protocolFetch });

	return wallet;
}

function accountOf(session: Session | null, watched?: Address) {
	if (watched || !session) {
		return {
			account: { signer: readOnlySigner },
			accountAddress: watched ?? PLACEHOLDER_ADDRESS,
		};
	}
	if (session.type === "local") {
		return {
			account: {
				signer: new LocalSigner(session),
				accountClass: accountPresets[session.accountClass],
			},
			accountAddress: fromAddress(session.address),
		};
	}
	return {
		// The address follows from the public key; see getSession().
		account: {
			signer: new PrivySigner({
				walletId: session.walletId,
				publicKey: session.publicKey,
				rawSign: (walletId, messageHash) => apiSignHash(session, walletId, messageHash),
			}),
			accountClass: accountPresets.argentXV050,
		},
	};
}
