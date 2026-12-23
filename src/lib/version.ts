import { createRequire } from "node:module";
import { ErrorCode, StarkfiError } from "./errors.js";

/** Replaced at build time (tsup.config.ts), so the bundle does not need package.json. */
declare const STARKFI_PACKAGE: { version: string; engines: { node: string } };

const { version, engines }: typeof STARKFI_PACKAGE =
	typeof STARKFI_PACKAGE !== "undefined"
		? STARKFI_PACKAGE
		: (createRequire(import.meta.url)("../../package.json") as typeof STARKFI_PACKAGE);

export const VERSION = version;

/** npm only warns about an old Node.js. StarkFi would start on it, and fail in odd places. */
export function assertNodeVersion(): void {
	const needed = engines.node.replace(">=", "");
	if (process.version.localeCompare(`v${needed}`, "en", { numeric: true }) < 0) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`StarkFi needs Node.js ${needed} or later. This is ${process.version}.`
		);
	}
}
