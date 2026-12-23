import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { createProgram } from "./cli/program.js";
import { ErrorCode, exitCodeFor, StarkfiError } from "./lib/errors.js";
import { TOOLSETS } from "./mcp/registry.js";
import { createServer } from "./mcp/server.js";
import { renderDocs } from "../scripts/generate-docs.js";

// People and agents copy commands and tool names out of these files, and the files
// are written by hand: every one of them has to exist in this version.

const root = join(import.meta.dirname, "..");

const documents = ["README.md", "MCP.md", "SECURITY.md", "skills", "docs/content"].flatMap(
	(path) => {
		if (path.endsWith(".md")) return [join(root, path)];
		return readdirSync(join(root, path), { recursive: true, encoding: "utf-8" })
			.filter((file) => /\.mdx?$/.test(file))
			.map((file) => join(root, path, file));
	}
);

/** Command lines in code blocks and inline code: `starkfi …` or `npx starkfi@latest …`. */
function commandLines(markdown: string): string[] {
	const snippets: string[] = [];
	let fence: string | null = null;
	for (const line of markdown.replaceAll(/\\\n\s*/g, " ").split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		if (marker && fence === null) fence = marker;
		else if (marker && marker.startsWith(fence!)) fence = null;
		else if (fence !== null) snippets.push(line);
		else snippets.push(...[...line.matchAll(/`([^`]+)`/g)].map(([, code = ""]) => code));
	}
	return snippets.flatMap((snippet) => {
		const match = /(?:^|[\s(])(?:npx (?:-y )?)?starkfi(?:@latest)?\s+(\S.*)$/.exec(
			snippet.trim()
		);
		// A comment, a pipe or a redirection is not part of the command.
		return match?.[1] ? [match[1].replace(/\s+(#|\||>|&&|2>|;).*$/, "")] : [];
	});
}

function problemWith(line: string): string | null {
	// Brackets mark what is optional; what they hold is checked like the rest.
	const plain = line.replaceAll(/\[(options|flags)\]/g, "").replaceAll(/[[\]]/g, "");
	const words = [...plain.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
		(m) => m[1] ?? m[2] ?? m[3] ?? ""
	);
	let command: Command = createProgram();
	while (command.commands.length > 0) {
		const word = words.shift();
		if (word === undefined || word.startsWith("-") || word.startsWith("<") || word === "help")
			return null;
		const next = command.commands.find((candidate) => candidate.name() === word);
		if (!next) return `unknown command "${word}"`;
		command = next;
	}

	let positional = 0;
	while (words.length > 0) {
		const word = words.shift()!;
		// Something the text leaves out.
		if (/^(\.\.\.|…)$/.test(word)) continue;
		if (!/^--?[a-z]/i.test(word)) {
			positional += 1;
			continue;
		}
		const [flag] = word.split("=");
		if (flag === "--help" || flag === "-h") return null;
		const option = command.options.find(({ long, short }) => long === flag || short === flag);
		if (!option) return `${command.name()} has no option ${flag}`;
		if (option.required && !word.includes("=")) words.shift();
		// An option such as --allow-recipient takes every value up to the next option.
		if (option.variadic) while (words[0] && !words[0].startsWith("-")) words.shift();
	}
	const { length } = command.registeredArguments;
	return positional > length ? `${command.name()} takes ${length} arguments` : null;
}

describe("documentation", () => {
	it("shows only commands and options that exist", () => {
		const problems = documents.flatMap((file) =>
			commandLines(readFileSync(file, "utf-8")).flatMap((line) => {
				const problem = problemWith(line);
				return problem ? [`${relative(root, file)}: "starkfi ${line}": ${problem}`] : [];
			})
		);
		expect(problems).toEqual([]);
	});

	it("has up-to-date reference pages; otherwise run pnpm docs:generate", async () => {
		const pages = await renderDocs();
		const onDisk = new Map(
			[...pages.keys()].map((file) => [
				file,
				readFileSync(join(root, "docs/content/docs", file), "utf-8"),
			])
		);
		expect(onDisk).toEqual(pages);
	});

	it("explains every error code, and names the right exit codes", () => {
		// Rows such as "| `A`, `B` | 5 |" or "| `A`, `B` | 5, 4 |", and "`C` (exit code 7)".
		const exitCodes = (file: string) =>
			[
				...readFileSync(file, "utf-8").matchAll(
					/(`[A-Z_`, ]+`)[^|\n]*(?: \| (\d(?:, \d)*) \|| \(exit code (\d)\))/g
				),
			].flatMap(([, codes = "", inTable, inText]) => {
				const exits = (inTable ?? inText ?? "").split(", ").map(Number);
				return [...codes.matchAll(/[A-Z_]{4,}/g)].map(
					([code], i) => [code, exits.length === 1 ? exits[0] : exits[i]] as const
				);
			});
		const real = (code: string) => exitCodeFor(new StarkfiError(code as ErrorCode, ""));

		const wrong = documents.flatMap((file) =>
			exitCodes(file)
				.filter(([code, exit]) => exit !== real(code))
				.map(
					([code, exit]) =>
						`${relative(root, file)}: ${code} exits with ${real(code)}, not ${exit}`
				)
		);
		expect(wrong).toEqual([]);

		const page = join(root, "docs/content/docs/architecture/error-handling.mdx");
		expect(new Set(exitCodes(page).map(([code]) => code))).toEqual(
			new Set(Object.values(ErrorCode))
		);
	});

	it("names one version everywhere", () => {
		const read = (file: string) => readFileSync(join(root, file), "utf-8");
		const { version } = JSON.parse(read("package.json")) as { version: string };
		const registry = JSON.parse(read("server.json")) as {
			version: string;
			packages: { version: string }[];
		};
		const skills = documents
			.filter((file) => file.endsWith("SKILL.md"))
			.map((file) => /^\s*version: "?([\d.]+)/m.exec(readFileSync(file, "utf-8"))?.[1]);
		expect(
			new Set([registry.version, ...registry.packages.map((p) => p.version), ...skills])
		).toEqual(new Set([version]));
	});

	it("lists every MCP tool, and no others", () => {
		const { tools } = createServer({ readOnly: false, toolsets: new Set(TOOLSETS) });
		const registered = [...tools.registered.values()].flat().sort();
		const listed = [
			...readFileSync(join(root, "MCP.md"), "utf-8").matchAll(/^\|\s*`([a-z_]+)`/gm),
		]
			.map(([, name]) => name)
			.sort();
		expect(listed).toEqual(registered);
	});
});
