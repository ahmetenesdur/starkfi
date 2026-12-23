import { notFound } from "next/navigation";
import { renderPage } from "@/lib/llms";
import { siteUrl } from "@/lib/site";
import { source } from "@/lib/source";

export const dynamic = "force-static";
// Every page is rendered at build time, so a path that isn't a page never reaches the handler.
export const dynamicParams = false;

export function generateStaticParams() {
	return source.generateParams();
}

export async function GET(
	_request: Request,
	{ params }: RouteContext<"/api/markdown/[[...slug]]">
) {
	const { slug } = await params;
	const page = source.getPage(slug);
	if (!page) notFound();

	return new Response(await renderPage(page), {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			// Search engines should index the HTML page, not this copy of it.
			Link: `<${siteUrl}${page.url}>; rel="canonical"`,
		},
	});
}
