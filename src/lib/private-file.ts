import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Files that hold credentials, settings or limits. Only the owner can read them,
 * and a write replaces the file in one step, so a crash or a concurrent StarkFi
 * process never leaves a half-written one.
 */
export function writePrivateFile(path: string, contents: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

/**
 * Adds a line. The system appends short ones in one step, so lines of processes that write
 * at the same time do not mix, and all processes see them in the same order.
 */
export function appendPrivateLine(path: string, line: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	appendFileSync(path, `${line}\n`, { encoding: "utf-8", mode: 0o600 });
}

/** Returns null when the file does not exist; every other failure throws. */
export function readPrivateFile(path: string): string | null {
	let contents: string;
	try {
		contents = readFileSync(path, "utf-8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	// Tighten files that other tools, or StarkFi before 0.8, created with the default mode.
	try {
		if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
	} catch {
		// The contents are usable even when the mode cannot be changed (Windows, foreign owner).
	}
	return contents;
}
