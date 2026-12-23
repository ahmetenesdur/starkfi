import { fromAddress, type Address, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { plainText } from "../../lib/text.js";
import { sameAddress } from "../../lib/validation.js";
import { tokenAt } from "../tokens/tokens.js";
import { readToken } from "../tokens/unlisted.js";
import type { WalletContext } from "../wallet/context.js";
import { fetchTrovesStrategies, type ApiStrategy } from "./api.js";
import { unsafe } from "./calls.js";
import { KNOWN_TROVES_VAULTS } from "./known-vaults.js";

export interface TrovesStrategy {
	id: string;
	name: string;
	/** null when Troves states no number. */
	apyPercent: number | null;
	tvlUsd: number;
	/** Troves' own rating; higher is riskier. */
	riskFactor: number;
	status: string;
	/** One token, or the two sides of a liquidity position. */
	tokens: { symbol: string; address: Address }[];
	/** Holds the funds and is the share token. Some retired strategies have none left. */
	vault: Address | null;
	/** The API names another vault than the one StarkFi has on record. */
	vaultChanged: boolean;
	/** Why StarkFi makes no deposits, or null when it does. */
	closed: string | null;
}

/** The strategies Troves still runs; deprecated and retired ones are left out. */
export async function listTrovesStrategies(
	ctx: Pick<WalletContext, "chainId">
): Promise<TrovesStrategy[]> {
	assertMainnet(ctx);
	return (await fetchTrovesStrategies())
		.filter(({ isRetired, isDeprecated }) => !isRetired && !isDeprecated)
		.map((strategy) => toStrategy(strategy, ctx));
}

/** Every strategy that has a vault, including those that only allow withdrawals. */
export async function strategiesWithVault(ctx: WalletContext): Promise<TrovesStrategy[]> {
	assertMainnet(ctx);
	return (await fetchTrovesStrategies())
		.map((strategy) => toStrategy(strategy, ctx))
		.filter(({ vault, vaultChanged }) => vault !== null || vaultChanged);
}

export async function findTrovesStrategy(
	ctx: WalletContext,
	id: string
): Promise<TrovesStrategy & { vault: Address }> {
	assertMainnet(ctx);
	const query = id.trim().toLowerCase();
	const match = (await fetchTrovesStrategies()).find((s) => s.id.toLowerCase() === query);
	if (!match) {
		const known = KNOWN_TROVES_VAULTS.get(query);
		if (known !== undefined) {
			throw new StarkfiError(
				ErrorCode.TROVES_FAILED,
				`Troves does not list the strategy "${query}" at the moment, so StarkFi cannot use it. Shares in its vault ${fromAddress(known)} are not affected. Try again later.`
			);
		}
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Troves has no strategy "${id}". The strategy list shows the ids.`
		);
	}
	const strategy = toStrategy(match, ctx);
	if (strategy.vault === null) {
		throw new StarkfiError(
			ErrorCode.TROVES_FAILED,
			strategy.closed ?? `Troves names no vault contract for "${strategy.id}".`
		);
	}
	return { ...strategy, vault: strategy.vault };
}

/**
 * Refuses a vault that is not the one StarkFi has on record. Strategies it has no record
 * of pass: `closed` keeps deposits out of them, and withdrawals have to stay possible.
 */
export function assertKnownVault({ id, vault, vaultChanged }: TrovesStrategy): void {
	const known = KNOWN_TROVES_VAULTS.get(id);
	if (!vaultChanged || known === undefined) return;
	throw unsafe(
		`it names ${vault ?? "no contract"} as the vault of "${id}", but StarkFi knows ${fromAddress(known)}. If Troves has announced a new vault, update StarkFi`
	);
}

/** The strategy's tokens with decimals from StarkFi's list or the chain, never from the API. */
export function strategyTokens(ctx: WalletContext, strategy: TrovesStrategy): Promise<Token[]> {
	return Promise.all(strategy.tokens.map(({ address }) => readToken(ctx, address)));
}

function assertMainnet({ chainId }: Pick<WalletContext, "chainId">): void {
	if (chainId.isMainnet()) return;
	throw new StarkfiError(
		ErrorCode.INVALID_CONFIG,
		"Troves runs on mainnet only, and StarkFi is set to sepolia. Switch with 'starkfi config set-network mainnet'."
	);
}

/** States in which Troves takes deposits. Any other, also one added later, counts as closed. */
const OPEN_STATUSES = new Set(["active", "hot"]);

function toStrategy(raw: ApiStrategy, { chainId }: Pick<WalletContext, "chainId">): TrovesStrategy {
	const status = plainText(raw.status.value, 24);
	// Lower case, so that another spelling of a known id is not taken for a new strategy.
	const id = raw.id.toLowerCase();
	const vault = raw.contract.find(({ name }) => name === "Vault")?.address;
	const known = KNOWN_TROVES_VAULTS.get(id);
	return {
		id,
		name: plainText(raw.name, 48),
		apyPercent: typeof raw.apy === "number" ? Number((raw.apy * 100).toFixed(2)) : null,
		tvlUsd: Number(raw.tvlUsd.toFixed(2)),
		riskFactor: Number(raw.riskFactor.toFixed(1)),
		status,
		tokens: raw.depositToken.map((token) => ({
			// The API spells some symbols its own way; the token list is the reference.
			symbol: tokenAt(token.address, chainId)?.symbol ?? plainText(token.symbol, 16),
			address: fromAddress(token.address),
		})),
		vault: vault === undefined ? null : fromAddress(vault),
		vaultChanged: known !== undefined && (vault === undefined || !sameAddress(vault, known)),
		closed:
			closedReason(raw, status) ??
			(known === undefined
				? `This version of StarkFi does not know the Troves strategy "${id}", so it cannot check where a deposit would go. Update StarkFi to deposit into it.`
				: null),
	};
}

function closedReason(raw: ApiStrategy, status: string): string | null {
	const open = OPEN_STATUSES.has(status.toLowerCase());
	if (open && !raw.isRetired && !raw.isDeprecated) return null;
	const { info, reason } = raw.discontinuationInfo ?? {};
	const explanation = [info, reason].map((node) => plainText(textOf(node), 160)).filter(Boolean);
	const state = open ? (raw.isRetired ? "Retired" : "Deprecated") : status;
	return (
		`The Troves strategy "${raw.id}" takes no deposits (status: ${state}).` +
		(explanation.length > 0 ? ` Troves says: "${explanation.join(" / ")}"` : "")
	);
}

/** Troves sends some explanations as serialized React elements; only their text is of use. */
function textOf(node: unknown): string {
	if (typeof node === "string") return node;
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (typeof node !== "object" || node === null || !("props" in node)) return "";
	const { props } = node;
	return typeof props === "object" && props !== null && "children" in props
		? textOf(props.children)
		: "";
}
