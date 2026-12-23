import {
	DocsBody,
	DocsDescription,
	DocsPage,
	DocsTitle,
	MarkdownCopyButton,
	PageLastUpdate,
	ViewOptionsPopover,
} from "fumadocs-ui/layouts/docs/page";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { lastModifiedOf } from "@/lib/last-modified";
import { markdownUrl } from "@/lib/llms";
import { baseOpenGraph } from "@/lib/site";
import { source } from "@/lib/source";

export default async function Page(props: PageProps<"/docs/[[...slug]]">) {
	const params = await props.params;
	const page = source.getPage(params.slug);
	if (!page) notFound();

	const { body: MDX, toc } = await page.data.load();
	const lastModified = lastModifiedOf(page);
	const filePath = `docs/content/docs/${page.path}`;
	const githubUrl = `https://github.com/ahmetenesdur/starkfi/blob/main/${filePath}`;

	return (
		<DocsPage
			toc={toc}
			tableOfContent={{ style: "clerk" }}
			breadcrumb={{
				includeRoot: { url: "/docs" },
				includePage: true,
			}}
		>
			<DocsTitle>{page.data.title}</DocsTitle>
			<DocsDescription>{page.data.description}</DocsDescription>
			<div className="flex items-center gap-1.5 mb-6 -mt-2">
				<MarkdownCopyButton markdownUrl={markdownUrl(page.url)} />
				<ViewOptionsPopover markdownUrl={markdownUrl(page.url)} githubUrl={githubUrl} />
			</div>
			<DocsBody>
				<MDX components={defaultMdxComponents} />
			</DocsBody>
			<a
				href={githubUrl}
				target="_blank"
				rel="noreferrer noopener"
				className="w-fit border rounded-xl p-2 font-medium text-sm text-fd-secondary-foreground bg-fd-secondary transition-colors hover:text-fd-accent-foreground hover:bg-fd-accent"
			>
				Edit on GitHub
			</a>
			{lastModified && <PageLastUpdate date={lastModified} />}
		</DocsPage>
	);
}

export function generateStaticParams() {
	return source.generateParams();
}

export async function generateMetadata(props: PageProps<"/docs/[[...slug]]">): Promise<Metadata> {
	const params = await props.params;
	const page = source.getPage(params.slug);
	if (!page) notFound();

	return {
		title: page.data.title,
		description: page.data.description,
		alternates: {
			canonical: page.url,
			types: { "text/markdown": markdownUrl(page.url) },
		},
		openGraph: {
			...baseOpenGraph,
			type: "article",
			url: page.url,
			modifiedTime: lastModifiedOf(page)?.toISOString(),
		},
	};
}
