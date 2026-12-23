import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { answerInTime } from "../../lib/http.js";
import { parseChoice } from "../../lib/validation.js";
import type { WalletContext } from "../wallet/context.js";

export const DCA_PROVIDERS = ["avnu", "ekubo"] as const;
export type DcaProviderId = (typeof DCA_PROVIDERS)[number];

export const DCA_PROVIDER_NAMES: Record<DcaProviderId, string> = { avnu: "AVNU", ekubo: "Ekubo" };

export function parseDcaProvider(input = "avnu"): DcaProviderId {
	return parseChoice(input, DCA_PROVIDERS, "provider");
}

/** AVNU's API for Sepolia lists and takes no orders, and Ekubo's rejects the network (2026-12). */
export function assertDcaNetwork({ chainId }: Pick<WalletContext, "chainId">): void {
	if (chainId.isMainnet()) return;
	throw new StarkfiError(
		ErrorCode.PROVIDER_UNAVAILABLE,
		"AVNU and Ekubo offer recurring buys on mainnet only."
	);
}

/** Makes a request through AVNU's SDK. */
export async function askAvnu<Answer>(ask: () => Promise<Answer>): Promise<Answer> {
	try {
		return await answerInTime(DCA_PROVIDER_NAMES.avnu, ask);
	} catch (error) {
		throw providerFailure("avnu", error);
	}
}

export function providerFailure(provider: DcaProviderId, error: unknown): StarkfiError {
	if (error instanceof StarkfiError) return error;
	return new StarkfiError(
		ErrorCode.PROVIDER_UNAVAILABLE,
		`${DCA_PROVIDER_NAMES[provider]} did not answer as expected: ${explainError(error)}`,
		{ provider },
		{ cause: error }
	);
}
