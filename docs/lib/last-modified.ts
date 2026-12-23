import type { DocPage } from "@/lib/source";

/** Set by next.config.mjs, see lib/git-history.mjs. */
const misleadingTimes = new Set((process.env.SHALLOW_BOUNDARY_TIMES ?? "").split(","));

/** When the page last changed, or undefined when the clone's history is too short to tell. */
export function lastModifiedOf(page: DocPage): Date | undefined {
	const date = page.data.lastModified;
	return date && !misleadingTimes.has(String(date.getTime())) ? date : undefined;
}
