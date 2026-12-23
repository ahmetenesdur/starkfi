import { mainnetValidators, sepoliaValidators, type Address } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { Network } from "../../lib/types.js";
import { parseAddress, sameAddress } from "../../lib/validation.js";
import { readToken } from "../tokens/unlisted.js";
import type { WalletContext } from "../wallet/context.js";
import { readStaker } from "./contracts.js";

export interface Validator {
	/** The address, for a validator that StarkFi does not know by name. */
	name: string;
	stakerAddress: Address;
}

export interface ActiveValidator extends Validator {
	/** Share of the rewards the validator keeps. null when it has no pool. */
	commissionPercent: number | null;
	/** Symbols of the tokens it has pools for. */
	tokens: string[];
}

export function knownValidators(network: Network): Validator[] {
	return Object.values(network === "mainnet" ? mainnetValidators : sepoliaValidators).map(
		({ name, stakerAddress }) => ({ name, stakerAddress })
	);
}

const MAX_LISTED = 10;

/**
 * Finds a validator by staker address, by exact name, or by a part of the name that
 * fits only one. Funds follow from the answer, so it never picks between matches.
 */
export function findValidator(query: string, network: Network): Validator {
	const validators = knownValidators(network);
	const wanted = query.trim().toLowerCase();
	if (wanted.startsWith("0x")) {
		const stakerAddress = parseAddress(wanted, "staker address");
		return (
			validators.find((v) => sameAddress(v.stakerAddress, stakerAddress)) ?? {
				name: stakerAddress,
				stakerAddress,
			}
		);
	}

	const exact = validators.find(({ name }) => name.toLowerCase() === wanted);
	if (exact) return exact;
	const matches = wanted
		? validators.filter(({ name }) => name.toLowerCase().includes(wanted))
		: [];
	const [match, ...others] = matches;
	if (match && others.length === 0) return match;

	const names = matches.map(({ name }) => name);
	const more = names.length - MAX_LISTED;
	throw new StarkfiError(
		ErrorCode.VALIDATOR_NOT_FOUND,
		names.length === 0
			? `No validator matches "${query}". 'starkfi validators' lists them; a staker address works too.`
			: `"${query}" matches ${names.length} validators: ${names.slice(0, MAX_LISTED).join(", ")}` +
					`${more > 0 ? ` and ${more} more` : ""}. Use the full name or the staker address.`,
		names.length === 0 ? undefined : { matches: names }
	);
}

export interface ValidatorList {
	validators: ActiveValidator[];
	/** Names of validators that have left staking. */
	exited: string[];
}

/** The validators StarkFi knows by name, with what they offer today. */
export async function listValidators(ctx: WalletContext): Promise<ValidatorList> {
	const list: ValidatorList = { validators: [], exited: [] };
	const known = knownValidators(ctx.network);
	const stakers = await Promise.all(known.map((v) => readStaker(ctx, v.stakerAddress)));

	const addresses = [
		...new Set(stakers.flatMap((staker) => staker?.pools.map(({ token }) => token) ?? [])),
	];
	const tokens = await Promise.all(addresses.map((address) => readToken(ctx, address)));
	const symbols = new Map(tokens.map(({ address, symbol }) => [address, symbol]));

	for (const [index, { name, stakerAddress }] of known.entries()) {
		const staker = stakers[index];
		if (staker) {
			list.validators.push({
				name,
				stakerAddress,
				commissionPercent: staker.commissionPercent,
				tokens: staker.pools.map(({ token }) => symbols.get(token) ?? token),
			});
		} else list.exited.push(name);
	}
	return list;
}
