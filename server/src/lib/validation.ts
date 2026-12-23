import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { ApiError } from "./errors.js";

/** A string field whose error says "<name> is required" when the client left it out. */
function requiredString(name: string, invalid: string) {
	return z.string({
		error: (issue) => (issue.input === undefined ? `${name} is required` : invalid),
	});
}

const INVALID_EMAIL = "Invalid email address";
const INVALID_CODE = "OTP code must be a string of 4 to 10 digits";
const INVALID_HASH = "hash must be 0x followed by 1 to 64 hexadecimal digits";

const email = requiredString("email", INVALID_EMAIL)
	.trim()
	.max(254, INVALID_EMAIL)
	.pipe(z.email(INVALID_EMAIL));

const notAnObject = "The request body must be a JSON object";

export const loginSchema = z.object({ email }, notAnObject);

export const verifySchema = z.object(
	{
		email,
		code: requiredString("code", INVALID_CODE).regex(/^[0-9]{4,10}$/, INVALID_CODE),
	},
	notAnObject
);

export const signHashSchema = z.object(
	{
		walletId: requiredString("walletId", "walletId must be a string").min(
			1,
			"walletId is required"
		),
		hash: requiredString("hash", INVALID_HASH).regex(/^0x[0-9a-fA-F]{1,64}$/, INVALID_HASH),
	},
	notAnObject
);

/** Validates a JSON request body and reports problems in the server's own error format. */
export function jsonBody<T extends z.ZodType>(schema: T) {
	return zValidator("json", schema, (result, c) => {
		if (result.success) return;
		// Without a JSON content type the validator never reads the body and every field looks missing.
		const isJson = /^application\/([\w.-]+\+)?json\b/i.test(c.req.header("Content-Type") ?? "");
		const problems = isJson
			? result.error.issues.map((issue) => issue.message)
			: ["Send the request body as JSON with the header Content-Type: application/json"];
		throw new ApiError(400, `${problems.join(". ")}.`, "VALIDATION_ERROR");
	});
}
