import type { MetadataRoute } from "next";
import { lastModifiedOf } from "@/lib/last-modified";
import { siteUrl } from "@/lib/site";
import { source } from "@/lib/source";

export default function sitemap(): MetadataRoute.Sitemap {
	return source.getPages().map((page) => ({
		url: `${siteUrl}${page.url}`,
		lastModified: lastModifiedOf(page),
	}));
}
