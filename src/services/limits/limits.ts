import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { formatUsd, usdValue } from "../../lib/amounts.js";
import { DATA_DIR } from "../../lib/config.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { appendPrivateLine, readPrivateFile, writePrivateFile } from "../../lib/private-file.js";
import { parseAddress, parseNumber } from "../../lib/validation.js";
import { requireUsdPrices } from "../price/price.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";

/**
 * Guardrails the user sets for every transaction, whoever starts it: the CLI, an
 * agent running CLI commands, or an MCP client. They can be set in a file with
 * `starkfi limits`, or through environment variables, for example in an MCP
 * client's configuration. When both are set, the stricter one applies. No MCP tool
 * can change them.
 */

/** Next to the wallet: with another settings directory a process has no wallet either. */
const LIMITS_FILE = join(DATA_DIR, "limits.json");
const DAY_MS = 24 * 60 * 60_000;

const limitsSchema = z.strictObject({
	/** Most a single transaction may spend. */
	perTxUsd: z.number().positive().optional(),
	/** Most all transactions may spend within any 24 hours. */
	dailyUsd: z.number().positive().optional(),
	/** Above this the user must approve the transaction in person. */
	approvalAboveUsd: z.number().nonnegative().optional(),
	/** The only accounts that may receive funds. The user's own account always may. */
	recipients: z.array(z.string()).optional(),
});

export type Limits = z.infer<typeof limitsSchema>;

/** The limits in the file, without the environment's. */
export function readStoredLimits(): Limits {
	const raw = readPrivateFile(LIMITS_FILE);
	if (raw === null) return {};
	try {
		return limitsSchema.parse(JSON.parse(raw));
	} catch (error) {
		// Ignoring a damaged file would remove the user's limits without telling them.
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`${LIMITS_FILE} is not valid. Fix it, or run 'starkfi limits clear' to remove all limits.`,
			undefined,
			{ cause: error }
		);
	}
}

export function storeLimits(limits: Limits): void {
	writePrivateFile(LIMITS_FILE, JSON.stringify(limitsSchema.parse(limits), null, 2));
}

/** A Starknet address, or the Tongo address of a confidential account, in one spelling. */
export function parseRecipient(input: string): string {
	const value = input.trim();
	return /^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(value)
		? value
		: parseAddress(value, "recipient address");
}

/** The limits in effect. */
export function readLimits(): Limits {
	const stored = readStoredLimits();
	const usd = (name: string, min: number): number | undefined => {
		const value = process.env[name];
		return value ? parseNumber(value, name, { min }) : undefined;
	};
	const strictest = (...values: (number | undefined)[]): number | undefined => {
		const set = values.filter((value) => value !== undefined);
		return set.length > 0 ? Math.min(...set) : undefined;
	};

	const allowed = process.env.STARKFI_ALLOWED_RECIPIENTS?.split(",")
		.filter((address) => address.trim())
		.map(parseRecipient);
	const listed = stored.recipients?.map(parseRecipient);

	return {
		perTxUsd: strictest(stored.perTxUsd, usd("STARKFI_MAX_TX_USD", 0.01)),
		dailyUsd: strictest(stored.dailyUsd, usd("STARKFI_MAX_DAILY_USD", 0.01)),
		approvalAboveUsd: strictest(stored.approvalAboveUsd, usd("STARKFI_APPROVAL_ABOVE_USD", 0)),
		recipients:
			allowed && listed
				? allowed.filter((address) => listed.includes(address))
				: (allowed ?? listed),
	};
}

export interface LimitCheck {
	limits: Limits;
	/** USD value the operation spends; null when no limit needs it. */
	usd: number | null;
	needsApproval: boolean;
}

/** Throws LIMIT_EXCEEDED when the operation breaks a limit. A missing price fails, never passes. */
export async function checkLimits(ctx: WalletContext, operation: Operation): Promise<LimitCheck> {
	const limits = readLimits();

	if (limits.recipients) {
		const known = new Set([...limits.recipients, parseRecipient(ctx.wallet.address)]);
		const unknown = (operation.recipients ?? []).filter(
			(recipient) => !known.has(parseRecipient(recipient))
		);
		if (unknown.length > 0) {
			throw exceeded(
				`${unknown.join(", ")} is not in your list of allowed recipients. ` +
					"Add it with 'starkfi limits set --allow-recipient <address>'."
			);
		}
	}

	const { perTxUsd, dailyUsd, approvalAboveUsd } = limits;
	const isLimited = [perTxUsd, dailyUsd, approvalAboveUsd].some((limit) => limit !== undefined);
	// Test tokens are worth nothing, so limits in USD do not concern them.
	if (!isLimited || !ctx.chainId.isMainnet()) {
		return { limits, usd: null, needsApproval: false };
	}

	const prices = await requireUsdPrices(
		operation.spends.map(({ token }) => token),
		ctx.chainId,
		"highest"
	);
	const usd = operation.spends.reduce(
		(sum, { token, amount }) =>
			sum + usdValue(amount.toBase(), token, prices.get(token.address)!),
		0
	);

	if (perTxUsd !== undefined && usd > perTxUsd) {
		throw exceeded(
			`This transaction spends ${formatUsd(usd)}; your limit per transaction is ${formatUsd(perTxUsd)}.`
		);
	}
	if (dailyUsd !== undefined) assertDailyLimit(usd, dailyUsd, readLedger());

	return { limits, usd, needsApproval: approvalAboveUsd !== undefined && usd > approvalAboveUsd };
}

function assertDailyLimit(usd: number, dailyUsd: number, earlier: readonly Spending[]): void {
	const spent = total(earlier);
	// A withdrawal that spends nothing passes, however much was spent before it.
	if (usd > 0 && spent + usd > dailyUsd) {
		throw exceeded(
			`This transaction spends ${formatUsd(usd)}; ${formatUsd(spent)} of your ` +
				`${formatUsd(dailyUsd)} daily limit is used.`
		);
	}
}

function exceeded(reason: string): StarkfiError {
	return new StarkfiError(
		ErrorCode.LIMIT_EXCEEDED,
		`Blocked by your spending limits. ${reason} Nothing was sent.`,
		{ reason }
	);
}

interface Spending {
	id: string;
	at: number;
	usd: number;
}

const lineSchema = z.union([
	z.object({ id: z.string(), at: z.number(), usd: z.number() }),
	z.object({ released: z.string() }),
]);

/** One file for each day (UTC), to which lines are only added. Two of them cover any 24 hours. */
const ledgerFile = (at: number): string =>
	join(DATA_DIR, `spending-${new Date(at).toISOString().slice(0, 10)}.jsonl`);

/** Spending of the last 24 hours, in the order in which it was recorded. */
function readLedger(): Spending[] {
	const now = Date.now();
	const spent: Spending[] = [];
	const released = new Set<string>();
	for (const file of [ledgerFile(now - DAY_MS), ledgerFile(now)]) {
		for (const text of (readPrivateFile(file) ?? "").split("\n").filter(Boolean)) {
			let line: z.infer<typeof lineSchema>;
			try {
				line = lineSchema.parse(JSON.parse(text));
			} catch (error) {
				throw new StarkfiError(
					ErrorCode.INVALID_CONFIG,
					`${file} is damaged, so your daily limit cannot be checked. Delete the file to start counting anew.`,
					undefined,
					{ cause: error }
				);
			}
			if ("released" in line) released.add(line.released);
			else spent.push(line);
		}
	}
	return spent.filter(({ id, at }) => now - at < DAY_MS && !released.has(id));
}

const total = (spending: readonly Spending[]): number =>
	spending.reduce((sum, { usd }) => sum + usd, 0);

export function spentToday(): number {
	return total(readLedger());
}

/**
 * Counts the spending before the transaction is sent. Each process first records its own
 * and then counts what was recorded before it. So of several that start at the same time
 * the later ones see the earlier, and together they cannot pass the daily limit.
 * Call the returned function when nothing was submitted after all.
 */
export function reserveSpending({ limits, usd }: LimitCheck): () => void {
	const { dailyUsd } = limits;
	if (dailyUsd === undefined || !usd) return () => undefined;

	const own: Spending = { id: randomUUID(), at: Date.now(), usd };
	const file = ledgerFile(own.at);
	try {
		appendPrivateLine(file, JSON.stringify(own));
	} catch (error) {
		throw new StarkfiError(
			ErrorCode.INVALID_CONFIG,
			`Your daily limit cannot be kept, because ${file} cannot be written. Nothing was sent.`,
			undefined,
			{ cause: error }
		);
	}
	const release = () => {
		try {
			appendPrivateLine(ledgerFile(Date.now()), JSON.stringify({ released: own.id }));
		} catch {
			// The amount stays counted. The error that led here matters more.
		}
	};
	const ledger = readLedger();
	try {
		assertDailyLimit(
			usd,
			dailyUsd,
			ledger.slice(
				0,
				ledger.findIndex(({ id }) => id === own.id)
			)
		);
	} catch (error) {
		release();
		throw error;
	}
	deleteOldLedgers();
	return release;
}

function deleteOldLedgers(): void {
	const current = [ledgerFile(Date.now() - DAY_MS), ledgerFile(Date.now())];
	for (const name of readdirSync(DATA_DIR)) {
		const file = join(DATA_DIR, name);
		if (/^spending-.*\.jsonl$/.test(name) && !current.includes(file)) {
			rmSync(file, { force: true });
		}
	}
}
