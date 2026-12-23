import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { plainText } from "../../lib/text.js";
import { protocolFetch } from "../starkzap/client.js";
import type { WalletContext } from "../wallet/context.js";

/**
 * The Troves HTTP API. Its answers are untrusted: calls are checked before they are
 * used (see calls.ts), and texts are shortened and stripped before anyone reads them.
 */
const BASE_URL = "https://app.troves.fi/api";

const address = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/);

const strategiesSchema = z.object({
	strategies: z.array(
		z.object({
			id: z.string().regex(/^[\w.-]{1,64}$/),
			name: z.string(),
			/** A fraction; some strategies have a slogan here instead. */
			apy: z.union([z.number(), z.string()]),
			tvlUsd: z.number(),
			riskFactor: z.number(),
			depositToken: z.array(z.object({ symbol: z.string(), address })).min(1),
			contract: z.array(z.object({ name: z.string(), address })),
			status: z.object({ value: z.string() }),
			isRetired: z.boolean(),
			isDeprecated: z.boolean().optional(),
			discontinuationInfo: z
				.object({ info: z.unknown(), reason: z.unknown() })
				.partial()
				.nullish(),
		})
	),
});

const callsSchema = z.object({
	results: z.array(
		z.object({
			calls: z.array(
				z.object({
					contractAddress: address,
					entrypoint: z.string(),
					calldata: z.array(
						z.union([
							z.string().regex(/^(0x[0-9a-fA-F]+|\d+)$/),
							z.number().int().nonnegative(),
						])
					),
				})
			),
		})
	),
});

export type ApiStrategy = z.output<typeof strategiesSchema>["strategies"][number];

/** A call as the API delivers it, before any check. */
export interface UntrustedCall {
	contractAddress: string;
	entrypoint: string;
	calldata: bigint[];
}

export async function fetchTrovesStrategies(): Promise<ApiStrategy[]> {
	return strategiesSchema.parse(await request("/strategies")).strategies;
}

/** The calls for a deposit or withdrawal; amounts are in the order of the strategy's tokens. */
export async function fetchTrovesCalls(
	{ wallet }: Pick<WalletContext, "wallet">,
	strategyId: string,
	kind: "deposit" | "withdraw",
	[amount, amount2]: readonly bigint[]
): Promise<UntrustedCall[]> {
	const body = await request("/deposits/calls", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			strategyId,
			amountRaw: amount?.toString(),
			amount2Raw: amount2?.toString(),
			isDeposit: kind === "deposit",
			address: wallet.address,
		}),
	});
	return callsSchema
		.parse(body)
		.results.flatMap(({ calls }) =>
			calls.map(({ calldata, ...call }) => ({ ...call, calldata: calldata.map(BigInt) }))
		);
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
	let response: Response;
	try {
		response = await protocolFetch(`${BASE_URL}${path}`, init);
	} catch (error) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			"The Troves API is unavailable (no answer). Try again shortly.",
			undefined,
			{ cause: error }
		);
	}
	const body: unknown = await response.json().catch(() => null);
	if (response.ok && body !== null) return body;

	const reason = z.object({ error: z.string() }).safeParse(body).data?.error;
	throw new StarkfiError(
		ErrorCode.PROVIDER_UNAVAILABLE,
		`The Troves API could not answer (HTTP ${response.status})${reason ? `: ${plainText(reason, 160)}` : "."}`,
		{ status: response.status }
	);
}
