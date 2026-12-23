import { ChainId, fromAddress, getPresets, type Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { sameAddress } from "../../lib/validation.js";

interface TokenIndex {
	all: Token[];
	/** More than one for some symbols on Sepolia, where many test tokens share a name. */
	bySymbol: Map<string, Token[]>;
	byAddress: Map<bigint, Token>;
}

/** Accepted by Starknet's staking contract and traded, but not in Starkzap's presets yet. */
export const STRKBTC: Token = {
	name: "strkBTC",
	symbol: "strkBTC",
	address: fromAddress("0x0787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135"),
	decimals: 8,
};

/** Endur's vault for it. */
export const XSTRKBTC: Token = {
	name: "Endur xstrkBTC",
	symbol: "xstrkBTC",
	address: fromAddress("0x047751b3532fabca89b0f2e35ca1cb45e5a7b11d5e3d3663dfa1f4406b45fd88"),
	decimals: 8,
};

const ADDRESS = /^0x[0-9a-fA-F]{1,64}$/;

const indexes = new Map<string, TokenIndex>();

function tokenIndex(chainId: ChainId): TokenIndex {
	const key = chainId.toLiteral();
	let index = indexes.get(key);
	if (!index) {
		const presets: Token[] = Object.values(getPresets(chainId));
		const all = chainId.isMainnet() ? [...presets, STRKBTC, XSTRKBTC] : presets;
		index = {
			all,
			bySymbol: Map.groupBy(all, ({ symbol }) => symbol.toUpperCase()),
			byAddress: new Map(all.map((token) => [BigInt(token.address), token])),
		};
		indexes.set(key, index);
	}
	return index;
}

export function listTokens(chainId: ChainId): Token[] {
	return tokenIndex(chainId).all;
}

/** Finds a verified token by symbol (any letter case) or by contract address. */
export function resolveToken(symbolOrAddress: string, chainId: ChainId = ChainId.MAINNET): Token {
	const index = tokenIndex(chainId);
	const query = symbolOrAddress.trim();
	const [token, ...others] = ADDRESS.test(query)
		? [index.byAddress.get(BigInt(query))]
		: (index.bySymbol.get(query.toUpperCase()) ?? []);
	if (others.length > 0) {
		throw new StarkfiError(
			ErrorCode.TOKEN_NOT_FOUND,
			`${others.length + 1} tokens on sepolia are called "${query}". Use the contract address instead; 'starkfi tokens' lists them.`
		);
	}
	if (!token) {
		const known = index.all.slice(0, 12).map((t) => t.symbol);
		throw new StarkfiError(
			ErrorCode.TOKEN_NOT_FOUND,
			`Unknown token "${symbolOrAddress}" on ${chainId.isMainnet() ? "mainnet" : "sepolia"}. ` +
				`Known tokens include ${known.join(", ")}; 'starkfi tokens' lists all ${index.all.length}.`
		);
	}
	return token;
}

/** Whether the user means this token: its symbol in any letter case, or its address. */
export function isToken({ address, symbol }: Token, query: string): boolean {
	const wanted = query.trim();
	return ADDRESS.test(wanted)
		? sameAddress(address, wanted)
		: symbol.toLowerCase() === wanted.toLowerCase();
}

/** The verified token at an address, or null for contracts StarkFi does not know. */
export function tokenAt(address: string, chainId: ChainId): Token | null {
	return tokenIndex(chainId).byAddress.get(BigInt(address)) ?? null;
}
