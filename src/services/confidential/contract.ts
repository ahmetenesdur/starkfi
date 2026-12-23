import { fromAddress, type Address, type Amount, type Token } from "starkzap";
import { formatAmount, formatUnits } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { resolveToken, tokenAt } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";

/**
 * The class of the Tongo v1 contracts (docs.tongo.cash/protocol/contracts.html). The user
 * approves tokens to the contract, so its code must be this one: anybody can deploy a
 * contract with the same functions. Its token and rate are fixed at deployment. The v2
 * contracts expect other proofs than the Tongo SDK behind Starkzap makes and refuse them.
 */
const TONGO_CLASS_HASH = 0x582609087e5aeb75dc25284cf954e2cee6974568d1b5636052a9d36eec672an;

const INSTANCES = "https://docs.tongo.cash/protocol/contracts.html (tab v1)";

/** Tongo's own USDC contracts, used unless the user names another one. */
const USDC_CONTRACT = {
	mainnet: "0x026f79017c3c382148832c6ae50c22502e66f7a2f81ccbdb9e1377af31859d3a",
	sepolia: "0x02caae365e67921979a4e5c16dd70eaa5776cfc6a9592bcb903d91933aaf2552",
} as const;

export function defaultTongoContract({ network }: WalletContext): Address {
	return fromAddress(USDC_CONTRACT[network]);
}

export interface TongoContract {
	address: Address;
	/** The one token this contract wraps. */
	token: Token;
	/** Base units of the token in one internal unit. */
	rate: bigint;
	/** The contract names an auditor, whose key can decrypt every balance and transfer. */
	audited: boolean;
}

/** Checks that the address is a genuine Tongo contract and reads what it wraps. */
export async function readTongoContract(
	{ wallet, chainId, network }: WalletContext,
	address: Address
): Promise<TongoContract> {
	const provider = wallet.getProvider();
	const call = (entrypoint: string) =>
		provider.callContract({ contractAddress: address, entrypoint, calldata: [] });
	const settings = Promise.all([call("ERC20"), call("get_rate"), call("auditor_key")]);
	// Another contract fails these calls too; its class is the better explanation.
	settings.catch(() => undefined);

	const classHash = await provider.getClassHashAt(address).catch((error: unknown) => {
		if (error instanceof Error && /contract not found/i.test(error.message)) return null;
		throw error;
	});
	if (classHash === null || BigInt(classHash) !== TONGO_CLASS_HASH) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			classHash === null
				? `There is no contract at ${address} on ${network}. Tongo's contracts are listed at ${INSTANCES}; 'starkfi conf-setup --contract <address>' selects one.`
				: `${address} is not a Tongo v1 contract, the only kind StarkFi can use. Tongo's contracts are listed at ${INSTANCES}; 'starkfi conf-setup --contract <address>' selects one.`
		);
	}

	const [[erc20], [low, high], [auditor]] = await settings;
	const token = tokenAt(erc20 ?? "0x0", chainId);
	if (!token) {
		throw new StarkfiError(
			ErrorCode.TOKEN_NOT_FOUND,
			`The Tongo contract ${address} wraps ${erc20}, a token StarkFi does not know.`
		);
	}
	return {
		address,
		token,
		rate: BigInt(low ?? 0) + (BigInt(high ?? 0) << 128n),
		// Cairo encodes Some as 0 and None as 1.
		audited: BigInt(auditor ?? 1) === 0n,
	};
}

/** `--token` cannot choose the token, only confirm which one the contract wraps. */
export function assertTongoToken(
	{ token }: TongoContract,
	expected: string | undefined,
	chainId: WalletContext["chainId"]
): void {
	if (expected === undefined) return;
	const { address, symbol } = resolveToken(expected, chainId);
	if (address !== token.address) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Your Tongo contract holds ${token.symbol}, not ${symbol}. Each contract wraps one token; 'starkfi conf-setup --contract <address>' selects another.`
		);
	}
}

/** Balances are encrypted as 32-bit numbers. */
const MAX_UNITS = 2n ** 32n - 1n;

/**
 * Converts a token amount to internal units. The SDK rounds up, which would move more
 * than the user asked for, so an amount between two steps is an error.
 */
export function toTongoUnits(amount: Amount, { token, rate }: TongoContract): bigint {
	const base = amount.toBase();
	const units = base / rate;
	const step = formatUnits(rate, token.decimals);
	if (base % rate !== 0n) {
		const nearest = [units, units + 1n]
			.filter((candidate) => candidate > 0n)
			.map((candidate) => formatUnits(candidate * rate, token.decimals));
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`${formatAmount(amount)} is not possible: confidential amounts go in steps of ${step} ${token.symbol}. Use ${nearest.join(" or ")}.`
		);
	}
	if (units > MAX_UNITS) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`${formatAmount(amount)} is above the ${formatUnits(MAX_UNITS * rate, token.decimals)} ${token.symbol} a confidential account can hold.`
		);
	}
	return units;
}
