import { ChainId, type Address, type Call, type StarkZap } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { Network } from "../../lib/types.js";
import { parseAddress } from "../../lib/validation.js";
import { getSession, requireSession } from "../auth/active.js";
import type { Session } from "../auth/session.js";
import { resolveSettings, type FeeSetting, type Settings } from "../config/settings.js";
import { connectAccount, createSdk, type StarkZapWallet } from "../starkzap/client.js";

/** What a command needs from the wallet. */
export type Access =
	/** Protocol data only. Works without a session. */
	| "public"
	/** Reads one account: the session's, or any address the user names. */
	| "account"
	/** Reads the session's own account, as simulations do. Its token may be expired. */
	| "own"
	/** Signs transactions: needs a session that is not expired. */
	| "sign";

export interface WalletContext {
	network: Network;
	chainId: ChainId;
	sdk: StarkZap;
	/** `wallet.address` is the account to act on; with "public" access it is a placeholder. */
	wallet: StarkZapWallet;
	fees: FeeSetting;
	/** null when there is no session, or when another address is being watched. */
	session: Session | null;
	/**
	 * Set while a batch is prepared: what its earlier operations add to (or take from)
	 * the balances on chain, in base units by token address.
	 */
	pending?: ReadonlyMap<bigint, bigint>;
	/** Set while a batch is prepared: the calls of its earlier operations. */
	earlier?: readonly Call[];
	/**
	 * Set while a batch is prepared: ids of the positions, such as a loan, that its operations
	 * change. Operations are checked against the state on chain, so each may change only once.
	 */
	changed?: Set<string>;
}

/**
 * Contexts by settings and account. A new one costs a chain check and a
 * deployment lookup, which a long-running MCP server would repeat on every call.
 */
const contexts = new Map<string, Promise<WalletContext>>();
const MAX_CONTEXTS = 8;

export async function openWallet(
	access: Access,
	{ address, network }: { address?: string; network?: Network } = {}
): Promise<WalletContext> {
	const watched = address === undefined ? undefined : parseAddress(address);
	const active =
		access === "own" || access === "sign"
			? requireSession({ mayBeExpired: access === "own" })
			: getSession();
	if (access === "account" && !active && !watched) {
		throw new StarkfiError(
			ErrorCode.AUTH_REQUIRED,
			"No wallet connected. Name the address of an account to read, or connect a wallet with " +
				"'starkfi auth create' or 'starkfi auth login <email>'."
		);
	}

	const settings = resolveSettings(active, network);
	const session = watched ? null : active;
	const key = JSON.stringify([settings, session, watched ?? null]);

	let context = contexts.get(key);
	if (!context) {
		context = connect(settings, session, watched);
		// A failed connection must not be remembered: the next call may succeed.
		context.catch(() => contexts.delete(key));
		if (contexts.size >= MAX_CONTEXTS) contexts.delete(contexts.keys().next().value!);
		contexts.set(key, context);
	}
	return context;
}

async function connect(
	settings: Settings,
	session: Session | null,
	watched: Address | undefined
): Promise<WalletContext> {
	const { network, fees } = settings;
	const chainId = network === "sepolia" ? ChainId.SEPOLIA : ChainId.MAINNET;
	const sdk = createSdk(settings, session);
	const wallet = await connectAccount(sdk, fees, session, chainId, watched).catch(
		(error: unknown) => {
			if (!(error instanceof Error && /chain mismatch/i.test(error.message))) throw error;
			throw new StarkfiError(
				ErrorCode.INVALID_CONFIG,
				`The RPC endpoint does not serve ${network}. Set one that does with 'starkfi config set-rpc <url>', or "default".`,
				undefined,
				{ cause: error }
			);
		}
	);
	return { network, chainId, sdk, wallet, fees, session };
}
