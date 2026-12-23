import type { Address, Amount, Token, TxBuilder } from "starkzap";

export interface TokenAmount {
	token: Token;
	amount: Amount;
}

/** vTokens, vault shares, xSTRK, position NFTs. */
export interface ShareBurn {
	address: Address;
	/** Most that may leave, in base units. Leave it out only when StarkFi builds the calls itself. */
	max?: bigint;
}

/**
 * One user-visible action, ready to simulate or send. Every CLI command and MCP
 * tool that moves funds builds one of these and hands it to runOperation().
 */
export interface Operation {
	/** Stable name in JSON output, such as "swap" or "lend-supply". */
	action: string;
	builder: TxBuilder;
	/**
	 * Everything the user gives up: what is sent, sold, staked, supplied or repaid.
	 * It counts towards spending limits, and it is a promise: StarkFi refuses to sign
	 * when the simulation shows more leaving the wallet, or any other token.
	 */
	spends: TokenAmount[];
	/**
	 * Least that must arrive in the wallet: the minimum output of a swap, a withdrawn or
	 * borrowed amount. StarkFi refuses to sign when the simulation delivers less, and
	 * later operations of a batch may spend it.
	 */
	receives?: TokenAmount[];
	/**
	 * Tokens that only pass through: taken out of one position and put into another in
	 * the same transaction. They may be approved, but must not leave the wallet on
	 * balance, and are not spending.
	 */
	passes?: TokenAmount[];
	/** Share tokens given back for the user's own funds. They may leave, but are not spending. */
	burns?: ShareBurn[];
	/** Accounts of other people that receive funds, for the recipient allowlist. */
	recipients?: string[];
	/**
	 * What the user should see about the action, in display order: camelCase keys,
	 * amounts as "12.5 USDC", JSON-safe values. They are merged with the fields of
	 * OperationResult, so those names are taken.
	 */
	details: Record<string, unknown>;
	/** Shown once the transaction is confirmed, such as "Swap confirmed". */
	done: string;
	/** Something the user must know or do afterwards. */
	note?: string;
}
