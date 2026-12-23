import { defineConfig, type Options } from "tsup";
import { readFileSync } from "node:fs";

const { version, engines } = JSON.parse(readFileSync("./package.json", "utf-8")) as {
	version: string;
	engines: { node: string };
};

/**
 * Optional peers of Starkzap that StarkFi does not install: bridges, the Cartridge
 * wallet and the privacy pool. Starkzap loads each with import() on a path StarkFi
 * never takes, so the bundle keeps those imports as they are.
 *
 * @fatsolutions/tongo-sdk and @avnu/avnu-sdk are optional peers too, but StarkFi
 * uses them; they must be bundled. src/bundle.test.ts checks both sides.
 */
export const UNUSED_PEERS = [
	"@cartridge/controller",
	"@hyperlane-xyz/registry",
	"@hyperlane-xyz/sdk",
	"@hyperlane-xyz/utils",
	"@solana/web3.js",
	"@starkware-libs/starknet-privacy-sdk",
];

/** Leaves out large parts of dependencies that StarkFi never reaches: about 700 kB. */
const leaveOut: NonNullable<Options["esbuildPlugins"]>[number] = {
	name: "leave-out",
	setup(build) {
		// zod exports its error messages in every language. StarkFi shows English ones.
		build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({
			contents: 'export { default as en } from "./en.js";',
			loader: "js",
		}));
		// Starkzap's bridges load all of ethers with import(). @avnu/avnu-sdk imports
		// single functions of it, and those stay in the bundle.
		build.onResolve({ filter: /^ethers$/ }, ({ kind }) =>
			kind === "dynamic-import" ? { path: "ethers", external: true } : undefined
		);
	},
};

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm"],
	platform: "node",
	target: "node22",
	outDir: "dist",

	bundle: true,
	treeshake: true,
	minify: true,
	// Starkzap loads optional modules (bridges, ethers) with dynamic import().
	// Without splitting, esbuild inlines them and wraps the modules they share
	// with the rest of the bundle, zod among them, in lazy initialisers; the MCP
	// SDK's module-level schemas then ran before zod's classic schemas existed
	// and the built CLI crashed at startup ("TypeError: ... is not a
	// constructor"). With splitting, dynamic imports become separate chunks and
	// modules initialise in import order. src/bundle.test.ts runs the built CLI.
	splitting: true,
	sourcemap: true,
	clean: true,

	// Bundle ALL dependencies into the output file.
	// This way the published package has zero production deps,
	// making `npx starkfi` near-instant.
	noExternal: [/.*/],

	esbuildPlugins: [leaveOut],

	// Injected at build time, so the bundle does not need package.json.
	esbuildOptions(options) {
		options.external = [...(options.external ?? []), ...UNUSED_PEERS];
		options.define = {
			...options.define,
			STARKFI_PACKAGE: JSON.stringify({ version, engines }),
		};
	},

	// Some bundled deps (express, MCP SDK) use CJS require() for Node
	// builtins like 'events', 'http', etc. ESM output doesn't have a
	// global `require`, so we inject one via createRequire.
	banner: {
		js: [
			'import { createRequire as __bundled_createRequire__ } from "node:module";',
			'import { fileURLToPath as __bundled_fileURLToPath__ } from "node:url";',
			'import { dirname as __bundled_dirname__ } from "node:path";',
			"const __filename = __bundled_fileURLToPath__(import.meta.url);",
			"const __dirname = __bundled_dirname__(__filename);",
			"const require = __bundled_createRequire__(import.meta.url);",
		].join("\n"),
	},

	// tsup auto-detects the shebang (#!/usr/bin/env node) in src/index.ts
	// and preserves it in the output, making dist/index.js executable.
} satisfies Options);
