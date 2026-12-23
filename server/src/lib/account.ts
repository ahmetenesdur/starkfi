import { computeHashOnElements } from "@scure/starknet";
import { z } from "zod";

/**
 * The account contract that StarkFi uses with a Privy key: Ready (formerly Argent) v0.5.0. The
 * CLI derives the account from the same class, "argentXV050" in Starkzap. The two have to agree,
 * because the paymaster proxy accepts transactions of this account only.
 */
const ACCOUNT_CLASS_HASH = "0x073414441639dcd11d1846f287650a00c60c416b9d3ba45d31c651672125b2c2";

const FIELD_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
const ADDRESS_BOUND = 2n ** 251n - 256n;
const ADDRESS_PREFIX = BigInt(`0x${Buffer.from("STARKNET_CONTRACT_ADDRESS").toString("hex")}`);

/** A Starknet number in the form that Privy and the CLI use, 0x followed by hexadecimal digits. */
export const feltSchema = z
	.string()
	.regex(/^0x[0-9a-f]{1,64}$/i, {
		error: "must be a 0x-prefixed hexadecimal number",
		abort: true,
	})
	.refine((value) => BigInt(value) < FIELD_PRIME, "is too large for a Starknet number");

interface Deployment {
	class_hash: string;
	salt: string;
	calldata: string[];
}

/** The address at which Starknet puts a contract. It is a hash of everything that is deployed. */
export function contractAddress({ class_hash, salt, calldata }: Deployment): bigint {
	const hash = computeHashOnElements([
		ADDRESS_PREFIX,
		0,
		BigInt(salt),
		BigInt(class_hash),
		BigInt(computeHashOnElements(calldata.map(BigInt))),
	]);
	return BigInt(hash) % ADDRESS_BOUND;
}

/** The address of the StarkFi account that a public key controls. */
export function accountAddress(publicKey: string): string {
	const address = contractAddress({
		class_hash: ACCOUNT_CLASS_HASH,
		salt: publicKey,
		// The constructor takes the owner, a Starknet key (0), and no guardian (1).
		calldata: ["0x0", publicKey, "0x1"],
	});
	return `0x${address.toString(16).padStart(64, "0")}`;
}
