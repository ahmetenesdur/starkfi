import { createMDX } from "fumadocs-mdx/next";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shallowBoundaryTimes } from "./lib/git-history.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const withMDX = createMDX();

const contentSecurityPolicy = [
	"default-src 'self'",
	// Next.js puts the data of a static page in inline scripts. A nonce could replace 'unsafe-inline',
	// but only by rendering every page on request. React needs eval in development, never in production.
	`script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data:",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

/** Pages that moved: old path, new path. */
const movedPages = {
	"/docs/mcp/tools-auth": "/docs/mcp/tools-account",
	"/docs/skills/usage": "/docs/skills",
};

/** @type {import('next').NextConfig} */
const config = {
	reactStrictMode: true,
	poweredByHeader: false,
	// Without these two, `next dev` writes an AGENTS.md into the repository.
	agentRules: false,
	experimental: {
		agentUpgrade: false,
	},
	turbopack: {
		root: __dirname,
	},
	env: {
		SHALLOW_BOUNDARY_TIMES: shallowBoundaryTimes(__dirname).join(","),
	},
	async redirects() {
		// The Markdown version of a page moves with it.
		return Object.entries(movedPages).flatMap(([from, to]) =>
			["", ".md"].map((extension) => ({
				source: `${from}${extension}`,
				destination: `${to}${extension}`,
				permanent: true,
			}))
		);
	},
	async rewrites() {
		return [{ source: "/docs/:path*.md", destination: "/api/markdown/:path*" }];
	},
	async headers() {
		return [
			{
				source: "/:path*",
				headers: [
					{ key: "Content-Security-Policy", value: contentSecurityPolicy },
					{ key: "Strict-Transport-Security", value: "max-age=63072000" },
					{ key: "X-Content-Type-Options", value: "nosniff" },
					{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
					{
						key: "Permissions-Policy",
						value: "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
					},
				],
			},
		];
	},
};

export default withMDX(config);
