import type { RpcProvider } from "starknet";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { WalletContext } from "../wallet/context.js";

/** Calls to contract views whose ABI Starkzap does not ship, and their raw answers. */

export async function readFelts(
	{ wallet }: Pick<WalletContext, "wallet">,
	contractAddress: string,
	entrypoint: string,
	calldata: string[] = []
): Promise<bigint[]> {
	const felts = await wallet
		.getProvider()
		.callContract({ contractAddress, entrypoint, calldata });
	return felts.map(BigInt);
}

/** An answer read value by value, for structs whose fields have different sizes. */
export interface ViewReader {
	felt: () => bigint;
	u256: () => bigint;
}

export async function callView(
	ctx: Pick<WalletContext, "wallet">,
	contractAddress: string,
	entrypoint: string,
	calldata?: string[]
): Promise<ViewReader> {
	const felts = (await readFelts(ctx, contractAddress, entrypoint, calldata)).values();
	const felt = () => {
		const { value } = felts.next();
		if (value === undefined) throw unexpectedAnswer(contractAddress, entrypoint);
		return value;
	};
	return { felt, u256: () => felt() + (felt() << 128n) };
}

export async function isDeployed(provider: RpcProvider, address: string): Promise<boolean> {
	try {
		await provider.getClassHashAt(address);
		return true;
	} catch (error) {
		if (error instanceof Error && /contract not found/i.test(error.message)) return false;
		throw error;
	}
}

/** The contract has another layout than the one StarkFi was written for. */
export function unexpectedAnswer(contractAddress: string, entrypoint: string): StarkfiError {
	return new StarkfiError(
		ErrorCode.PROVIDER_UNAVAILABLE,
		`Unexpected answer to "${entrypoint}" from the contract ${contractAddress}. StarkFi may need an update.`
	);
}

export function feltAt(felts: readonly bigint[], index: number): bigint {
	const felt = felts[index];
	if (felt === undefined) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`A contract answered with ${felts.length} values where more were expected.`
		);
	}
	return felt;
}

/** The u256 whose low half is at `index`. */
export function u256At(felts: readonly bigint[], index = 0): bigint {
	return feltAt(felts, index) + (feltAt(felts, index + 1) << 128n);
}

/** The two felts a contract expects for a u256 argument. */
export function u256Args(value: bigint): [low: string, high: string] {
	return [(value & ((1n << 128n) - 1n)).toString(), (value >> 128n).toString()];
}
