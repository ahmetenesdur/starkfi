import { ec } from "starknet";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";

/** Tongo addresses: a public key on the Stark curve, compressed to 33 bytes, in base58. */

const { ProjectivePoint } = ec.starkCurve;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const COMPRESSED_BYTES = 33;

export interface TongoRecipient {
	x: bigint;
	y: bigint;
	address: string;
}

export interface RecipientInput {
	/** Tongo address. */
	recipient?: string;
	/** Coordinates of the public key, instead of the address. */
	recipientX?: string;
	recipientY?: string;
}

/** Accepts either form of a recipient. Tokens sent to a point nobody has a key for are lost. */
export function parseTongoRecipient({
	recipient,
	recipientX,
	recipientY,
}: RecipientInput): TongoRecipient {
	const byKey = recipientX !== undefined || recipientY !== undefined;
	if ((recipient !== undefined) === byKey) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"Name the recipient either by their Tongo address or by both coordinates of their public key."
		);
	}
	const point =
		recipient === undefined
			? { x: parseCoordinate(recipientX, "x"), y: parseCoordinate(recipientY, "y") }
			: decode(recipient.trim());
	try {
		const valid = ProjectivePoint.fromAffine(point);
		valid.assertValidity();
		return { ...point, address: encode(valid.toRawBytes(true)) };
	} catch (error) {
		throw invalidRecipient("The coordinates are not a public key on the Stark curve.", error);
	}
}

function parseCoordinate(input: string | undefined, name: string): bigint {
	const value = input?.trim() ?? "";
	if (!/^(0x[0-9a-f]{1,64}|\d{1,77})$/i.test(value)) {
		throw invalidRecipient(`The ${name} coordinate is missing or not a number.`);
	}
	return BigInt(value);
}

function decode(address: string): { x: bigint; y: bigint } {
	if (/^0x/i.test(address)) {
		throw invalidRecipient(
			"This is a Starknet address. Confidential transfers go to a Tongo address, which the recipient sees with 'starkfi conf-balance'."
		);
	}
	let value = 0n;
	for (const char of address) {
		const digit = ALPHABET.indexOf(char);
		if (digit < 0) throw invalidRecipient("A Tongo address contains only base58 characters.");
		value = value * 58n + BigInt(digit);
	}
	const hex = value.toString(16).padStart(COMPRESSED_BYTES * 2, "0");
	try {
		const { x, y } = ProjectivePoint.fromHex(hex);
		return { x, y };
	} catch (error) {
		throw invalidRecipient("The address is mistyped or incomplete.", error);
	}
}

function encode(publicKey: Uint8Array): string {
	let value = BigInt(`0x${Buffer.from(publicKey).toString("hex")}`);
	let address = "";
	while (value > 0n) {
		address = `${ALPHABET[Number(value % 58n)]}${address}`;
		value /= 58n;
	}
	return address;
}

function invalidRecipient(reason: string, cause?: unknown): StarkfiError {
	return new StarkfiError(ErrorCode.INVALID_ADDRESS, `Invalid recipient. ${reason}`, undefined, {
		cause,
	});
}

/** The Tongo address of a private key. */
export function tongoAddressOf(privateKey: string): string {
	return encode(ProjectivePoint.BASE.multiply(BigInt(privateKey)).toRawBytes(true));
}
