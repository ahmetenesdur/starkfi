import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import config, { UNUSED_PEERS } from "../tsup.config.js";

// Builds with the published tsup configuration into a scratch directory. It sits
// under node_modules so esbuild resolves dependencies exactly as for src/index.ts.
// The output is then run from a directory outside the repository, where Node
// cannot find the repository's node_modules: the published package has no
// dependencies, so the bundle must run on its own.
const root = join(import.meta.dirname, "..");
const cacheDir = join(root, "node_modules", ".cache");
await mkdir(cacheDir, { recursive: true });
const workDir = await mkdtemp(join(cacheDir, "starkfi-bundle-test-"));
const isolatedDir = await mkdtemp(join(tmpdir(), "starkfi-bundle-test-"));

/** Optional native speed-ups that the `ws` package loads inside a try/catch. */
const OPTIONAL_NATIVE = ["bufferutil", "utf-8-validate"];

const TIMEOUT_MS = 120_000;

interface Metafile {
	outputs: Record<
		string,
		{
			imports: { path: string; kind: string; external?: boolean }[];
			inputs: Record<string, unknown>;
			entryPoint?: string;
		}
	>;
}

afterAll(async () => {
	await rm(workDir, { recursive: true, force: true });
	await rm(isolatedDir, { recursive: true, force: true });
});

async function bundle(entry: Record<string, string>, name: string): Promise<string> {
	const outDir = join(workDir, name);
	await build({
		...config,
		entry,
		outDir,
		config: false,
		silent: true,
		sourcemap: false,
		metafile: true,
	});
	const isolated = join(isolatedDir, name);
	await cp(outDir, isolated, { recursive: true });
	return isolated;
}

describe("published bundle", () => {
	let cliDir: string;
	let metafile: Metafile;

	/** The user's home stays out of the tests, and so do their settings and keys. */
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: isolatedDir,
		APPDATA: isolatedDir,
		LOCALAPPDATA: isolatedDir,
	};

	const starkfi = (...args: string[]) => run(args);

	function run(args: string[], variables: NodeJS.ProcessEnv = {}) {
		const { promise, resolve } = Promise.withResolvers<{
			code: number;
			stdout: string;
			stderr: string;
		}>();
		execFile(
			process.execPath,
			[join(cliDir, "index.js"), ...args],
			{ cwd: isolatedDir, env: { ...env, ...variables } },
			(error, stdout, stderr) => {
				resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
			}
		);
		return promise;
	}

	beforeAll(async () => {
		cliDir = await bundle({ index: join(root, "src", "index.ts") }, "cli");
		metafile = JSON.parse(
			await readFile(join(cliDir, "metafile-esm.json"), "utf-8")
		) as Metafile;
	}, TIMEOUT_MS);

	it("starts outside the repository and prints its version", async () => {
		const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf-8")) as {
			version: string;
		};
		expect((await starkfi("--version")).stdout.trim()).toBe(pkg.version);
	});

	it("imports only Node builtins and optional packages it never needs", () => {
		const external = new Set(
			Object.values(metafile.outputs).flatMap(({ imports }) =>
				imports
					// Starkzap's bridges, see tsup.config.ts. A static import would run at start-up.
					.filter(({ path, kind }) => !(path === "ethers" && kind === "dynamic-import"))
					.filter((i) => i.external)
					.map(({ path }) => path)
			)
		);
		const unexpected = [...external].filter(
			(path) => !isBuiltin(path) && ![...UNUSED_PEERS, ...OPTIONAL_NATIVE].includes(path)
		);
		expect(unexpected).toEqual([]);
	});

	it("answers --help and --version without loading the Starknet SDKs", () => {
		const [entry] = Object.entries(metafile.outputs).find(([, { entryPoint }]) =>
			entryPoint?.endsWith("src/index.ts")
		)!;
		const loaded = new Set([entry]);
		for (const file of loaded) {
			for (const { path, kind, external } of metafile.outputs[file]!.imports) {
				if (!external && kind === "import-statement") loaded.add(path);
			}
		}
		const packages = [...loaded]
			.flatMap((file) => Object.keys(metafile.outputs[file]!.inputs))
			.flatMap(
				(input) =>
					/node_modules\/(@[^/]+\/[^/]+|[^/@]+)\/(?!.*node_modules)/.exec(input)?.[1] ??
					[]
			);
		expect(packages).toContain("commander");
		expect(
			packages.filter((name) => /^(starknet|starkzap|ethers|zod|@avnu\/.*)$/.test(name))
		).toEqual([]);
	});

	it("names the Node.js version it needs when it runs on an older one", async () => {
		const older = 'Object.defineProperty(process, "version", { value: "v20.20.2" })';
		const NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(older)}`;
		const { code, stdout } = await run(["tokens", "--json"], { NODE_OPTIONS });
		expect(JSON.parse(stdout)).toEqual({
			success: false,
			code: "INVALID_CONFIG",
			error: "StarkFi needs Node.js 22.12 or later. This is v20.20.2.",
		});
		expect(code).toBe(2);
	});

	it("reports a usage error as one JSON document with exit code 2", async () => {
		const { code, stdout, stderr } = await starkfi("send", "1", "--json");
		expect(JSON.parse(stdout)).toMatchObject({ success: false, code: "INVALID_INPUT" });
		expect(stderr).toBe("");
		expect(code).toBe(2);
	});

	it(
		"serves MCP clients over stdio, and writes nothing but the protocol to stdout",
		async () => {
			const transport = new StdioClientTransport({
				command: process.execPath,
				args: [join(cliDir, "index.js"), "mcp-start", "--toolsets", "wallet"],
				env,
				cwd: isolatedDir,
				stderr: "ignore",
			});
			const client = new Client({ name: "test", version: "1" });
			await client.connect(transport);
			try {
				const { tools } = await client.listTools();
				expect(tools.map(({ name }) => name)).toEqual(
					expect.arrayContaining(["get_auth_status", "send_tokens"])
				);
				const result = await client.callTool({
					name: "config_action",
					arguments: { action: "list" },
				});
				expect(result.content).toEqual([
					{
						type: "text",
						text: expect.stringContaining('"network":"mainnet"') as string,
					},
				]);
			} finally {
				await client.close();
			}
		},
		TIMEOUT_MS
	);

	it(
		"stops when the MCP client goes away",
		async () => {
			const server = spawn(process.execPath, [join(cliDir, "index.js"), "mcp-start"], {
				cwd: isolatedDir,
				env,
				stdio: ["pipe", "ignore", "ignore"],
			});
			const { promise: exited, resolve } = Promise.withResolvers<number | null>();
			server.on("exit", resolve);
			server.stdin.end();
			expect(await exited).toBe(0);
		},
		TIMEOUT_MS
	);

	it(
		"bundles the Tongo SDK, so confidential accounts work in the built CLI",
		async () => {
			const probe = join(workDir, "probe.ts");
			await writeFile(
				probe,
				[
					'import { TongoConfidential, fromAddress } from "starkzap";',
					"export async function tongoAddress(): Promise<string> {",
					"\tconst tongo = await TongoConfidential.create({",
					"\t\tprivateKey: 123456789n,",
					'\t\tcontractAddress: fromAddress("0x1"),',
					"\t\tprovider: {} as never,",
					"\t});",
					"\treturn tongo.address;",
					"}",
				].join("\n")
			);
			const probeDir = await bundle({ probe }, "probe");

			// Dynamic import: the module is the bundle this test just built.
			const built = (await import(pathToFileURL(join(probeDir, "probe.js")).href)) as {
				tongoAddress: () => Promise<string>;
			};
			// The base58-encoded public key, derived from the private key by the real SDK.
			expect(await built.tongoAddress()).toMatch(/^[1-9A-HJ-NP-Za-km-z]{40,}$/);
		},
		TIMEOUT_MS
	);
});
