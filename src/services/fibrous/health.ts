import { explainError } from "../../lib/explain-error.js";
import { FIBROUS_URL } from "./api.js";

const TIMEOUT_MS = 5_000;

export async function checkFibrousHealth(): Promise<{ ok: boolean; message: string }> {
	try {
		const { ok, status } = await fetch(`${FIBROUS_URL}/healthCheck`, {
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		return { ok, message: ok ? "reachable" : `Fibrous API answered HTTP ${status}` };
	} catch (error) {
		return { ok: false, message: `Fibrous API did not answer: ${explainError(error)}` };
	}
}
