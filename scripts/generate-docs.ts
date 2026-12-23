import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { Client, InMemoryTransport, type Tool } from "@modelcontextprotocol/client";
import type { Command } from "commander";
import { createProgram } from "../src/cli/program.js";
import { TOOLSETS } from "../src/mcp/registry.js";
import { createServer } from "../src/mcp/server.js";

// Writes the reference pages of the documentation from the code itself: every CLI
// command and every MCP tool, with the texts users and models see. src/docs.test.ts
// fails when the pages are out of date; run `pnpm docs:generate` then.

const CONTENT = join(import.meta.dirname, "..", "docs", "content", "docs");
const NOTICE = "{/* Generated from the source code by `pnpm docs:generate`. Do not edit. */}";

const GROUPS: Record<string, { title: string; summary: string }> = {
	account: { title: "Account tools", summary: "Wallet status and settings. Always available." },
	wallet: {
		title: "Wallet tools",
		summary: "Balances, portfolio, transfers and transaction status.",
	},
	trade: { title: "Trade tools", summary: "Swaps, rebalancing and batches." },
	staking: { title: "Staking tools", summary: "Staking with Starknet validators." },
	lst: { title: "Liquid staking tools", summary: "Liquid staking with Endur." },
	lending: { title: "Lending tools", summary: "Supplying and borrowing on Vesu." },
	dca: { title: "Recurring buy tools", summary: "Recurring buys through AVNU and Ekubo." },
	troves: { title: "Troves tools", summary: "Yield vaults on Troves." },
	confidential: { title: "Confidential tools", summary: "Confidential transfers with Tongo." },
};

/** Text for MDX: outside code, `<` and `{` would start JSX, and a backslash would escape what follows. */
const escape = (text: string): string => text.replaceAll(/[\\<{]/g, "\\$&");
const cell = (text: string): string => escape(text).replaceAll("|", "\\|").replaceAll("\n", " ");

function table(headers: string[], rows: string[][]): string {
	return [headers, headers.map(() => "---"), ...rows]
		.map((row) => `| ${row.join(" | ")} |`)
		.join("\n");
}

function page(title: string, description: string, body: string[]): string {
	const front = ["---", `title: ${title}`, `description: ${description}`, "---"].join("\n");
	return `${[front, NOTICE, ...body].join("\n\n")}\n`;
}

interface Schema {
	type?: string;
	const?: string;
	enum?: string[];
	description?: string;
	properties?: Record<string, Schema>;
	required?: string[];
	items?: Schema;
	oneOf?: Schema[];
}

/** Texts in the code leave out the final full stop when they stand alone. */
const sentence = (text: string): string => (/[.!?:]$/.test(text) ? text : `${text}.`);

/** Names of an object's fields; optional ones in brackets. */
const fieldList = ({ properties = {}, required = [] }: Schema): string =>
	Object.keys(properties)
		.map((name) => (required.includes(name) ? `\`${name}\`` : `[\`${name}\`]`))
		.join(", ");

function describeTool(tool: Tool): string[] {
	const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
	const kind = readOnlyHint
		? "Reads only."
		: destructiveHint
			? "Sends a transaction, or simulates it with `simulate: true`."
			: "Changes settings or the account's deployment.";
	const { properties = {}, required = [] } = tool.inputSchema as Schema;
	const inputs = Object.entries(properties).map(([name, input]) => [
		`\`${name}\``,
		input.type ?? "",
		required.includes(name) ? "yes" : "",
		cell(
			[
				input.description && sentence(input.description),
				input.enum && `One of: ${input.enum.map((value) => `\`${value}\``).join(", ")}.`,
				input.items?.properties && `Each has ${fieldList(input.items)}.`,
			]
				.filter(Boolean)
				.join(" ")
		),
	]);
	const variants = Object.values(properties).flatMap((input) =>
		(input.items?.oneOf ?? []).map(({ properties: { type, params } = {} }) => [
			`\`${type?.const ?? ""}\``,
			fieldList(params ?? {}),
		])
	);
	return [
		`## ${tool.name}`,
		`${tool.title}. ${kind}`,
		escape(tool.description ?? ""),
		inputs.length > 0
			? table(["Input", "Type", "Required", "Description"], inputs)
			: "No inputs.",
		...(variants.length > 0
			? [table(["`type`", "`params`, optional ones in brackets"], variants)]
			: []),
	];
}

/** The MCP pages, by file name. */
export async function renderToolPages(): Promise<Map<string, string>> {
	const { server, tools } = createServer({ readOnly: false, toolsets: new Set(TOOLSETS) });
	const client = new Client({ name: "docs", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	const byName = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
	await client.close();

	return new Map(
		[...tools.registered].map(([group, names]) => {
			const { title, summary } = GROUPS[group]!;
			return [
				`mcp/tools-${group}.mdx`,
				page(title, summary, [
					...(group === "account"
						? []
						: [
								`Start the server with \`--toolsets ${group}\` to register only this group.`,
							]),
					...names.flatMap((name) => describeTool(byName.get(name)!)),
				]),
			];
		})
	);
}

/** Text that a command adds after its options: notes and examples. */
function helpNotes(command: Command): string {
	let output = "";
	command.configureOutput({ writeOut: (text) => (output += text) });
	command.outputHelp();
	const plain = stripVTControlCharacters(output);
	return plain
		.slice(plain.indexOf(stripVTControlCharacters(command.helpInformation())))
		.slice(stripVTControlCharacters(command.helpInformation()).length)
		.trim();
}

function describeCommand(command: Command, path: string): string[] {
	const usage = [
		`starkfi ${path}`,
		...command.registeredArguments.map((argument) =>
			argument.required ? `<${argument.name()}>` : `[${argument.name()}]`
		),
		"[options]",
	].join(" ");
	const args = command.registeredArguments.map((argument) => [
		`\`${argument.name()}\``,
		cell(sentence(argument.description)),
	]);
	const options = command.options.map((option) => [
		`\`${option.flags.replaceAll("|", "\\|")}\``,
		cell(sentence(option.description)) +
			(typeof option.defaultValue === "string"
				? ` Default: \`${option.defaultValue}\`.`
				: ""),
	]);
	const notes = helpNotes(command);
	return [
		`### ${path}`,
		escape(sentence(command.description())),
		`\`\`\`bash\n${usage}\n\`\`\``,
		...(args.length > 0 ? [table(["Argument", "Description"], args)] : []),
		...(options.length > 0 ? [table(["Option", "Description"], options)] : []),
		...(notes ? [`\`\`\`text\n${notes}\n\`\`\``] : []),
	];
}

/** The CLI reference page: every command, in the order and groups of `starkfi --help`. */
export function renderCliReference(): string {
	const body: string[] = [];
	let heading = "";
	for (const command of createProgram().commands) {
		if (command.helpGroup() !== heading) {
			heading = command.helpGroup();
			body.push(`## ${heading.replace(/:$/, "")}`);
		}
		if (command.commands.length === 0) body.push(...describeCommand(command, command.name()));
		for (const sub of command.commands) {
			body.push(...describeCommand(sub, `${command.name()} ${sub.name()}`));
		}
	}
	return page(
		"Command reference",
		"Every command with its arguments, options and examples.",
		body
	);
}

export async function renderDocs(): Promise<Map<string, string>> {
	return new Map([["cli/reference.mdx", renderCliReference()], ...(await renderToolPages())]);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	for (const [file, contents] of await renderDocs()) {
		writeFileSync(join(CONTENT, file), contents);
		console.log(file);
	}
}
