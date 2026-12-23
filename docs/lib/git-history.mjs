import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The commit times that say nothing about when a file changed.
 *
 * Vercel clones only the last 10 commits. In such a clone git reports that the oldest commits added
 * every file, so a page last edited before them gets their date instead of its own.
 *
 * @param {string} cwd
 * @returns {number[]} milliseconds since the epoch, empty when the history is complete
 */
export function shallowBoundaryTimes(cwd) {
	const probe = spawnSync(
		"git",
		["rev-parse", "--is-shallow-repository", "--git-path", "shallow"],
		{ cwd, encoding: "utf8" }
	);
	// Outside a repository, as in a deploy from the Vercel CLI, no page has a date to correct.
	if (probe.status !== 0) return [];

	const [isShallow, shallowFile] = probe.stdout.split("\n");
	if (isShallow !== "true") return [];

	const commits = readFileSync(path.resolve(cwd, shallowFile), "utf8").trim().split("\n");
	const dates = execFileSync("git", ["show", "--no-patch", "--format=%aI", ...commits], {
		cwd,
		encoding: "utf8",
	});
	return dates.trim().split("\n").map(Date.parse);
}
