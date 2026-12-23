import { RpcError } from "starknet";
import type { Address, Token } from "starkzap";
import { readFelts } from "../rpc/view.js";
import type { WalletContext } from "../wallet/context.js";
import { tokenAt } from "./tokens.js";

/**
 * No such contract, no such function, or it failed. Any other error is the node's, and says
 * nothing about the token: without decimals 1 token would become 10^18.
 */
const CONTRACT_ERRORS = [20, 21, 40];

/**
 * StarkFi's own entry for a token, or else what the contract says about itself.
 *
 * Anyone can create a token called USDC, or one whose name is an instruction to an
 * agent. The symbol of a token StarkFi does not list therefore always shows part of
 * the address, and an unusual name is left out.
 */
export async function readToken(
	ctx: Pick<WalletContext, "wallet" | "chainId">,
	address: Address
): Promise<Token> {
	const listed = tokenAt(address, ctx.chainId);
	if (listed) return listed;

	const read = (field: string) =>
		readFelts(ctx, address, field).catch((error: unknown) => {
			if (error instanceof RpcError && CONTRACT_ERRORS.includes(error.code)) return null;
			throw error;
		});
	const [decimals, symbol] = await Promise.all([read("decimals"), read("symbol")]);

	const short = `${address.slice(0, 6)}…${address.slice(-4)}`;
	const name = symbol && decodeText(symbol);
	const label = name && /^[\w.$+-]{1,16}$/.test(name) ? `${name} (${short})` : short;
	return {
		name: label,
		symbol: label,
		address,
		// Without decimals the only honest amount is the one in base units.
		decimals: decimals?.length === 1 && decimals[0]! <= 255n ? Number(decimals[0]) : 0,
	};
}

/** One felt is a short string; a ByteArray wraps its words in their count and the last one's length. */
function decodeText(felts: bigint[]): string {
	return (felts.length === 1 ? felts : felts.slice(1, -1))
		.map((word) => {
			const digits = word.toString(16);
			return Buffer.from(digits.padStart(digits.length + (digits.length % 2), "0"), "hex");
		})
		.map((bytes) => bytes.toString("utf-8"))
		.join("")
		.replaceAll("\0", "");
}
