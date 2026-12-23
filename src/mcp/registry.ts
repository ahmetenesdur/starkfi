import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	CLIENT_CAPABILITIES_META_KEY,
	inputRequired,
	inputResponse,
	type CallToolResult,
	type ClientCapabilities,
	type InputRequiredResult,
	type McpServer,
	type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { formatUsd } from "../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../lib/errors.js";
import { reportError } from "../lib/explain-error.js";
import { inFlight } from "../lib/in-flight.js";
import { beforeSending, outcomeUnknown } from "../services/rpc/submission.js";
import { notConfirmed } from "../services/tx/confirm.js";
import {
	deploymentPending,
	presentResult,
	runOperation,
	type ApprovalRequest,
} from "../services/tx/execute.js";
import type { Operation } from "../services/tx/operation.js";
import { inTurn } from "../services/tx/queue.js";
import { openWallet, type WalletContext } from "../services/wallet/context.js";

/** Groups of tools a user can turn on or off. Account tools are always there. */
export const TOOLSETS = [
	"wallet",
	"trade",
	"staking",
	"lending",
	"dca",
	"confidential",
	"troves",
	"lst",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

export interface ToolSelection {
	/** Leaves out every tool that sends transactions or changes settings. */
	readOnly: boolean;
	toolsets: ReadonlySet<Toolset>;
}

/**
 * Inputs are strict: a misspelled argument is an error the model can correct. If it
 * were dropped, `dry_run: true` instead of `simulate: true` would send a transaction.
 */
type Input<Shape extends z.ZodRawShape> = z.output<z.ZodObject<Shape, z.core.$strict>>;

interface ToolInfo<Shape extends z.ZodRawShape> {
	/** Name for people, shown by MCP clients. */
	title: string;
	/** Tells the model what the tool does and when to use it. */
	description: string;
	input: Shape;
}

/**
 * Clients commonly give up on a tool call after 60 seconds, and the model then tries
 * again. So nothing is sent once that is close, and the answer always comes before it: a
 * transaction that is not confirmed by then is reported as pending.
 */
const CLIENT_WAITS_MS = 60_000;
const SEND_WITHIN_MS = 45_000;
const ANSWER_WITHIN_MS = 55_000;

function givenUp(): StarkfiError {
	return new StarkfiError(
		ErrorCode.TX_FAILED,
		"This took too long, and the client may have stopped waiting. So the transaction was not sent. Try again."
	);
}

/** After that the quotes in a transaction are out of date, and so is the answer. */
const QUESTION_VALID_MS = 10 * 60_000;

/** A transaction the user was asked about. The answer counts for this one only. */
interface Question {
	ctx: WalletContext;
	operation: Operation;
	at: number;
	/** How many transactions had been sent when it was asked. */
	sent: number;
}

/** Raised to leave the handler when the user still has to be asked; carries the question. */
class ApprovalQuestion extends Error {
	constructor(readonly request: InputRequiredResult) {
		super("The user has to approve this transaction.");
	}
}

/** Registers the tools the user selected, with one contract for results and errors. */
export class ToolRegistry {
	/** Names of the registered tools by group, for the startup message. */
	readonly registered = new Map<Toolset | "account", string[]>();
	readonly #questions = new Map<string, Question>();
	/** Transactions sent so far, or tried to. */
	#sent = 0;
	/** When each call came in. Its signal is the same before and after a question to the user. */
	readonly #arrivals = new WeakMap<AbortSignal, number>();

	constructor(
		private readonly server: McpServer,
		private readonly selection: ToolSelection
	) {}

	/** A tool that only reads. */
	query<Shape extends z.ZodRawShape>(
		group: Toolset | "account",
		name: string,
		info: ToolInfo<Shape>,
		run: (input: Input<Shape>) => Promise<object>
	): void {
		if (!this.#selected(group, name)) return;
		this.server.registerTool(
			name,
			{
				title: info.title,
				description: info.description,
				inputSchema: z.strictObject(info.input),
				annotations: { readOnlyHint: true, openWorldHint: true },
			},
			async (input: Input<Shape>) => answer(() => run(input))
		);
	}

	/** A tool that changes something other than balances: settings, or the account's deployment. */
	command<Shape extends z.ZodRawShape>(
		group: Toolset | "account",
		name: string,
		info: ToolInfo<Shape>,
		run: (input: Input<Shape>, answerBy: number) => Promise<object>
	): void {
		if (this.selection.readOnly || !this.#selected(group, name)) return;
		this.server.registerTool(
			name,
			{
				title: info.title,
				description: info.description,
				inputSchema: z.strictObject(info.input),
				annotations: {
					readOnlyHint: false,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			async (input: Input<Shape>, mcp: ServerContext) =>
				answer(() => this.#inTime(mcp, (answerBy) => run(input, answerBy)))
		);
	}

	/**
	 * A tool that sends one transaction. The tool only prepares the operation;
	 * limits, approval, simulation and confirmation work the same for all of them.
	 */
	transaction<Shape extends z.ZodRawShape>(
		group: Toolset,
		name: string,
		info: ToolInfo<Shape>,
		prepare: (ctx: WalletContext, input: Input<Shape>) => Promise<Operation>
	): void {
		if (this.selection.readOnly || !this.#selected(group, name)) return;
		// TypeScript cannot infer the output of a schema that extends a generic shape.
		const inputSchema = z.strictObject({
			...info.input,
			simulate: z
				.boolean()
				.optional()
				.describe("true: show the outcome and the fee without sending anything"),
		}) as unknown as z.ZodType<Input<Shape> & { simulate?: boolean }>;
		this.server.registerTool(
			name,
			{
				title: info.title,
				description: info.description,
				inputSchema,
				annotations: {
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: true,
				},
			},
			async ({ simulate = false, ...input }, mcp) =>
				answer(async () => {
					const onStatus = progressReporter(mcp);
					onStatus?.("Preparing...");
					const prepareWith = async (access: "own" | "sign") => {
						const ctx = await openWallet(access);
						return {
							ctx,
							operation: await prepare(ctx, input as unknown as Input<Shape>),
						};
					};
					if (simulate) {
						const { ctx, operation } = await prepareWith("own");
						return presentResult(await runOperation(ctx, operation, { simulate }));
					}
					// Also prepared in turn: an earlier transaction changes balances and loans.
					return this.#inTime(mcp, async (answerBy) => {
						const approved = this.#approvedTransaction(mcp);
						const { ctx, operation } = approved ?? (await prepareWith("sign"));
						const result = await runOperation(ctx, operation, {
							onStatus,
							confirmBefore: answerBy,
							approve: (request) =>
								approved
									? Promise.resolve(true)
									: this.#ask(mcp, request, { ctx, operation }),
						});
						return presentResult(result);
					});
				})
		);
	}

	/**
	 * Runs a step that may send a transaction, one after the other. Nothing is sent for a
	 * client that has given up, and the answer comes in time even if a service hangs.
	 */
	async #inTime<T>(
		{ mcpReq: { signal } }: ServerContext,
		step: (answerBy: number) => Promise<T>
	): Promise<T> {
		const now = Date.now();
		const arrival = this.#arrivals.get(signal) ?? now;
		this.#arrivals.set(signal, arrival);
		// Up to protocol version 2025-11-25 a call goes on while the user is asked, so that takes
		// from its time. A client that is still there after a minute waits longer than others.
		const start = now < arrival + CLIENT_WAITS_MS ? arrival : now;
		const assertWaiting = () => {
			if (signal.aborted || Date.now() > start + SEND_WITHIN_MS) throw givenUp();
		};
		let isRunning = false;
		const run = inTurn(() => {
			assertWaiting();
			isRunning = true;
			const beforeEach = () => {
				assertWaiting();
				this.#sent += 1;
			};
			return beforeSending(beforeEach, () => step(start + ANSWER_WITHIN_MS));
		});

		const answered = new AbortController();
		const patience = start + ANSWER_WITHIN_MS - now;
		const late = sleep(patience, null, { signal: answered.signal }).then(() => {
			// While this step waits for its turn, the transaction on its way is another one.
			const transaction = isRunning ? inFlight.transaction : null;
			if (transaction === null) throw givenUp();
			if (inFlight.isPreparation) {
				throw deploymentPending(transaction === "sending" ? null : transaction.hash);
			}
			throw transaction === "sending"
				? outcomeUnknown("no answer yet", "for some minutes")
				: notConfirmed(transaction, Date.now() - start);
		});
		try {
			return await Promise.race([run, late]);
		} finally {
			answered.abort();
		}
	}

	/** Since protocol version 2026-07-28 clients send them with every request, before only once. */
	#capabilitiesOf({ mcpReq }: ServerContext): ClientCapabilities | undefined {
		const envelope = mcpReq.envelope as
			{ [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
		return (
			envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? this.server.server.getClientCapabilities()
		);
	}

	#selected(group: Toolset | "account", name: string): boolean {
		if (group !== "account" && !this.selection.toolsets.has(group)) return false;
		const names = this.registered.get(group) ?? [];
		this.registered.set(group, [...names, name]);
		return true;
	}

	/**
	 * The transaction the user has just said yes to, or null when they have not been asked.
	 * The client repeats the call with their answer. What counts is the transaction they
	 * saw: prepared again, "max" or a quote could have become something else.
	 */
	#approvedTransaction({ mcpReq }: ServerContext): Question | null {
		const id = mcpReq.requestState<string>();
		if (id === undefined) return null;
		const question = this.#questions.get(id);
		this.#questions.delete(id);
		if (!question || Date.now() - question.at > QUESTION_VALID_MS) {
			throw new StarkfiError(
				ErrorCode.APPROVAL_REQUIRED,
				"The question about this transaction is no longer open. Nothing was sent. Call the tool again to ask anew."
			);
		}
		const reply = inputResponse(mcpReq.inputResponses, "approval");
		const isYes =
			reply.kind === "elicit" && reply.action === "accept" && reply.content?.approve === true;
		if (!isYes) {
			throw new StarkfiError(
				ErrorCode.APPROVAL_REQUIRED,
				"The user did not approve this transaction. Nothing was sent."
			);
		}
		// A health factor or a balance they saw may be another one by now.
		if (question.sent !== this.#sent) {
			throw new StarkfiError(
				ErrorCode.APPROVAL_REQUIRED,
				"Another transaction was sent after the user was asked about this one, so the figures they saw are out of date. Nothing was sent. Call the tool again to ask anew."
			);
		}
		return question;
	}

	/**
	 * Asks the person, not the model: the client shows the question itself and the
	 * answer does not pass through the tool's arguments.
	 */
	#ask(
		mcp: ServerContext,
		{ action, details, usd }: ApprovalRequest,
		transaction: Pick<Question, "ctx" | "operation">
	): never {
		if (!this.#capabilitiesOf(mcp)?.elicitation) {
			throw new StarkfiError(
				ErrorCode.APPROVAL_REQUIRED,
				`This transaction spends ${formatUsd(usd)} and needs the user's approval, but this MCP client cannot ask them. The user can run it in a terminal with the starkfi command. Nothing was sent.`
			);
		}
		const summary = Object.entries(details)
			.filter(([, value]) => value !== undefined && value !== null)
			.map(
				([key, value]) =>
					`${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`
			)
			.join("\n");
		const id = randomUUID();
		for (const [open, { at }] of this.#questions) {
			if (Date.now() - at > QUESTION_VALID_MS) this.#questions.delete(open);
		}
		this.#questions.set(id, { ...transaction, at: Date.now(), sent: this.#sent });
		throw new ApprovalQuestion(
			inputRequired({
				requestState: id,
				inputRequests: {
					approval: inputRequired.elicit({
						message: `StarkFi: approve "${action}" for ${formatUsd(usd)}?\n${summary}`,
						requestedSchema: {
							type: "object",
							properties: {
								approve: {
									type: "boolean",
									title: "Send this transaction",
									default: false,
								},
							},
							required: ["approve"],
						},
					}),
				},
			})
		);
	}
}

/** Compact JSON: indentation would only cost the model tokens. */
async function answer(run: () => Promise<object>): Promise<CallToolResult | InputRequiredResult> {
	try {
		return { content: [{ type: "text", text: JSON.stringify(await run()) }] };
	} catch (error) {
		if (error instanceof ApprovalQuestion) return error.request;
		if (process.env.STARKFI_DEBUG) console.error(error);
		return {
			content: [{ type: "text", text: JSON.stringify(reportError(error)) }],
			isError: true,
		};
	}
}

/** Progress messages keep clients that asked for them from timing out. */
function progressReporter(mcp: ServerContext): ((message: string) => void) | undefined {
	const progressToken = mcp.mcpReq._meta?.progressToken;
	if (progressToken === undefined) return undefined;
	let progress = 0;
	return (message) => {
		progress += 1;
		mcp.mcpReq
			.notify({
				method: "notifications/progress",
				params: { progressToken, progress, message },
			})
			// The client may be gone; the transaction goes on regardless.
			.catch(() => undefined);
	};
}
