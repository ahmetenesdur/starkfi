import { fromAddress, type Address, type Amount, type Token } from "starkzap";
import { z } from "zod";
import { fetchJson } from "../../lib/http.js";

/** Fibrous on Starknet mainnet. It has no testnet API. */
export const FIBROUS_URL = "https://api.fibrous.finance/starknet";

/** The contract that executes Fibrous routes. The API does not name it, so it cannot replace it. */
export const FIBROUS_ROUTER = fromAddress(
	"0x00f6f4CF62E3C010E0aC2451cC7807b5eEc19a40b0FaaCd00CCA3914280FDf5a"
);

/**
 * What the router keeps of the output, in basis points: one rate for a swap in a single
 * pool, one for everything else. From its getDirectFee() and getRouterFee() (2026-12).
 */
const DIRECT_FEE_BPS = 2n;
const ROUTED_FEE_BPS = 15n;

const felt = z
	.union([z.string().regex(/^(0x[0-9a-fA-F]+|\d+)$/), z.int().nonnegative()])
	.transform((value) => BigInt(value));

const routeSchema = z.object({
	/** Before the router's fee. */
	outputAmount: felt,
	route: z.array(z.object({ swaps: z.array(z.array(z.unknown())) })),
});
const calldataSchema = z.object({ route: routeSchema, calldata: z.array(felt) });

interface Sale {
	tokenIn: Token;
	tokenOut: Token;
	amountIn: Amount;
}

/** Expected output in base units, after the router's fee. */
export async function fetchFibrousQuote(sale: Sale): Promise<bigint> {
	return netOutput(routeSchema.parse(await ask("route", sale)));
}

/**
 * The arguments of the router's swap() with the output they are made for. The API is
 * asked once for both: a second answer could describe another route.
 */
export async function fetchFibrousSwap(
	sale: Sale,
	{ slippagePercent, destination }: { slippagePercent: number; destination: Address }
): Promise<{ amountOut: bigint; calldata: bigint[] }> {
	const { route, calldata } = calldataSchema.parse(
		await ask("calldata", sale, { slippage: String(slippagePercent), destination })
	);
	return { amountOut: netOutput(route), calldata };
}

function ask(
	path: "route" | "calldata",
	{ tokenIn, tokenOut, amountIn }: Sale,
	extra: Record<string, string> = {}
): Promise<unknown> {
	const query = new URLSearchParams({
		amount: amountIn.toBase().toString(),
		tokenInAddress: tokenIn.address,
		tokenOutAddress: tokenOut.address,
		...extra,
	});
	return fetchJson(`${FIBROUS_URL}/${path}?${query}`, { service: "Fibrous API" });
}

function netOutput({ outputAmount, route }: z.infer<typeof routeSchema>): bigint {
	const pools = route.reduce((count, { swaps }) => count + swaps.flat().length, 0);
	const feeBps = pools === 1 ? DIRECT_FEE_BPS : ROUTED_FEE_BPS;
	return outputAmount - (outputAmount * feeBps) / 10_000n;
}
