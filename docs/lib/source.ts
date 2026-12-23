import { type InferPageType, loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";

const docs = defineDocs({
	dir: "content/docs",
	docs: { lastModified: true },
});

export const source = loader(docs.toFumadocsSource(), { baseUrl: "/docs" });

export type DocPage = InferPageType<typeof source>;
