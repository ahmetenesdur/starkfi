import { llms } from "fumadocs-core/source";
import { siteDescription, siteUrl } from "@/lib/site";
import { type DocPage, source } from "@/lib/source";

/** Served by app/api/markdown through the rewrite in next.config.mjs. */
export function markdownUrl(pageUrl: string): string {
	return `${pageUrl}.md`;
}

export async function renderPage(page: DocPage): Promise<string> {
	const body = await page.data.getText("processed");
	const summary = page.data.description ? `> ${page.data.description}\n\n` : "";

	return `# ${page.data.title}\n\n${summary}URL: ${siteUrl}${page.url}\n\n${body}`;
}

const files = llms(source, {
	renderPage,
	renderUrl: (item) => `${siteUrl}${markdownUrl(item.url)}`,
});

/** Every page in sidebar order, for llms-full.txt. */
export function renderAllPages(): Promise<string> {
	return files.full();
}

/** The index in the format of https://llmstxt.org: each sidebar section is an H2 with its links. */
export function renderIndex(): string {
	const lines = [
		"# StarkFi",
		"",
		`> ${siteDescription}`,
		"",
		`The links below are Markdown versions of the pages. ${siteUrl}/llms-full.txt has all of them in one file.`,
		"",
		"## Overview",
		"",
	];

	for (const node of source.getPageTree().children) {
		if (node.type === "separator") lines.push("", `## ${node.name}`, "");
		else lines.push(files.indexNode(node));
	}

	return `${lines.join("\n")}\n`;
}
