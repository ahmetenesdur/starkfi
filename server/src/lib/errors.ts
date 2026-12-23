import { HTTPException } from "hono/http-exception";
import { log } from "./logger.js";

export class ApiError extends Error {
	constructor(
		public readonly statusCode: number,
		message: string,
		public readonly code?: string
	) {
		super(message);
		this.name = "ApiError";
	}
}

export function errorResponse(error: unknown): {
	status: number;
	body: { error: { code: string; message: string } };
} {
	if (error instanceof ApiError) {
		return {
			status: error.statusCode,
			body: {
				error: {
					code: error.code ?? "UNKNOWN_ERROR",
					message: error.message,
				},
			},
		};
	}

	// Hono's validator throws this for a body it cannot parse, before the schema runs.
	if (error instanceof HTTPException && error.status === 400) {
		return {
			status: 400,
			body: { error: { code: "VALIDATION_ERROR", message: `${error.message}.` } },
		};
	}

	log.error("INTERNAL_ERROR", {
		error,
		stack: error instanceof Error ? error.stack : undefined,
	});

	const message =
		process.env.NODE_ENV === "production"
			? "Internal server error"
			: error instanceof Error
				? error.message
				: String(error);

	return {
		status: 500,
		body: {
			error: {
				code: "INTERNAL_ERROR",
				message,
			},
		},
	};
}
