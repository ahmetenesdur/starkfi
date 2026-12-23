import chalk from "chalk";
import { blue, mint, slate } from "./brand.js";

/** Words that keep their capitals when a field name becomes a label. */
const ACRONYMS: Record<string, string> = {
	apr: "APR",
	apy: "APY",
	dca: "DCA",
	id: "ID",
	ltv: "LTV",
	lst: "LST",
	rpc: "RPC",
	tvl: "TVL",
	tx: "Tx",
	url: "URL",
	usd: "USD",
};

/** "estimatedFeeUsd" becomes "Estimated fee USD". */
function label(key: string): string {
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[ _-]+/);
	const text = words.map((word) => ACRONYMS[word] ?? word).join(" ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function colorize(key: string, value: string): string {
	if (/explorer|url|docs/i.test(key)) return blue.underline(value);
	if (/hash|address/i.test(key)) return blue(value);
	if (/revert|blocked|error/i.test(key)) return chalk.red(value);
	if (/note|mode/i.test(key)) return chalk.yellow(value);
	if (/usd|total/i.test(key)) return mint(value);
	return chalk.white(value);
}

function display(value: unknown): string {
	if (Array.isArray(value)) {
		const items = value.map(display);
		const areSentences = items.every((item) => item.endsWith("."));
		return items.join(areSentences ? " " : ", ");
	}
	if (typeof value === "object" && value !== null) {
		const { action, ...fields } = value as Record<string, unknown>;
		const entries = Object.entries(fields).filter(
			([, field]) => field !== undefined && field !== null
		);
		// Pairs such as { amount, token } read well without names; longer objects need them.
		const text = entries
			.map(([key, field]) =>
				entries.length > 2
					? `${label(key).toLowerCase()} ${display(field)}`
					: display(field)
			)
			.join(entries.length > 2 ? ", " : " ");
		return typeof action === "string" ? `${action}: ${text}` : text;
	}
	return typeof value === "boolean" ? (value ? "yes" : "no") : String(value);
}

/**
 * Aligned "Label  value" lines. Lists of objects get one line each. Fields that are
 * null, undefined or empty are left out.
 */
export function formatFields(fields: Record<string, unknown>): string {
	const rows = Object.entries(fields)
		.filter(
			([, value]) =>
				value !== null &&
				value !== undefined &&
				!(Array.isArray(value) && value.length === 0)
		)
		.flatMap(([key, value]) => {
			const isObjectList =
				Array.isArray(value) && value.some((item) => typeof item === "object");
			const lines = isObjectList ? value.map(display) : [display(value)];
			return lines.map((line, index) => ({ key, name: index === 0 ? label(key) : "", line }));
		});
	const width = Math.max(0, ...rows.map(({ name }) => name.length));
	return rows
		.map(({ key, name, line }) => `  ${chalk.dim(name.padEnd(width))}  ${colorize(key, line)}`)
		.join("\n");
}

export function formatTable(headers: string[], rows: string[][]): string {
	const widths = headers.map((header, column) =>
		Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length))
	);
	const line = (cells: string[], style: (cell: string, column: number) => string) =>
		`  ${cells.map((cell, column) => style(cell.padEnd(widths[column]!), column)).join("  ")}`.trimEnd();

	return [
		line(headers, (cell) => chalk.bold.white(cell)),
		line(
			widths.map((width) => "─".repeat(width)),
			(cell) => chalk.dim(cell)
		),
		...rows.map((row) =>
			line(
				headers.map((_, column) => row[column] ?? ""),
				(cell, column) => (column === 0 ? chalk.white(cell) : slate(cell))
			)
		),
	].join("\n");
}

export function heading(text: string): string {
	return `\n  ${chalk.bold(text)}\n`;
}
