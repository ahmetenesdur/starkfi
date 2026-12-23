import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { contextStorage } from "hono/context-storage";
import { secureHeaders } from "hono/secure-headers";
import { requestId } from "hono/request-id";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import packageJson from "../package.json" with { type: "json" };
import { ApiError, errorResponse } from "./lib/errors.js";
import { config } from "./lib/config.js";
import { log } from "./lib/logger.js";
import { requestLog } from "./middleware/request-log.js";
import authRoutes from "./routes/auth.js";
import signRoutes from "./routes/sign.js";
import paymasterRoutes from "./routes/paymaster.js";

const app = new Hono();

app.use("*", requestId());
// Lets every log line of a request carry its id.
app.use("*", contextStorage());
app.use("*", requestLog);
app.use("*", secureHeaders());
app.use(
	"*",
	bodyLimit({
		maxSize: 1024 * 1024,
		onError: () => {
			throw new ApiError(413, "The request body is larger than 1 MB.", "PAYLOAD_TOO_LARGE");
		},
	})
);

const allowedOrigins = config.ALLOWED_ORIGINS
	? config.ALLOWED_ORIGINS.split(",").map((o) => o.trim())
	: [];

app.use(
	"*",
	cors({
		origin: (origin) => {
			if (!origin) return "*";
			if (allowedOrigins.includes(origin)) return origin;
			return "";
		},
		allowMethods: ["GET", "POST", "OPTIONS"],
		allowHeaders: ["Content-Type", "Authorization"],
	})
);

app.route("/auth", authRoutes);
app.route("/sign", signRoutes);
app.route("/paymaster", paymasterRoutes);

app.get("/", (c) => {
	return c.json({
		name: packageJson.name,
		version: packageJson.version,
		status: "ok",
	});
});

app.get("/health", (c) => {
	return c.json({ status: "ok" });
});

app.onError((err, c) => {
	const { status, body } = errorResponse(err);
	return c.json(body, status as ContentfulStatusCode);
});

app.notFound((c) => {
	return c.json(
		{
			error: {
				code: "NOT_FOUND",
				message: `Route ${c.req.method} ${c.req.path} not found`,
			},
		},
		404
	);
});

export default app;

// Tests import the app without starting a server.
if (config.NODE_ENV !== "test") {
	if (config.AVNU_API_KEY && !config.ALLOWED_EMAILS) {
		log.warn(
			"ALLOWED_EMAILS is not set: anyone with an email address can log in and spend the sponsored gas of AVNU_API_KEY"
		);
	}

	const server = serve(
		{ fetch: app.fetch, port: config.PORT, hostname: config.HOST },
		({ address, family, port }) => {
			const host = family === "IPv6" ? `[${address}]` : address;
			log.info(`starkfi-server ${packageJson.version} listening on http://${host}:${port}`);
		}
	);

	// Node would print a crash, such as a port that is in use, as several lines of plain text.
	process.on("uncaughtException", (error) => {
		log.error("Server crashed", { error, stack: error.stack });
		process.exit(1);
	});

	const shutdown = () => {
		log.info("Shutting down gracefully...");
		server.close(() => process.exit(0));
		// Force exit after 5s if connections don't close
		setTimeout(() => process.exit(1), 5000);
	};

	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
