import { Amount, type Call, type Token } from "starkzap";
import { formatAmount, formatUnits } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import {
	assertPriceImpact,
	getTradePrices,
	judgeTrade,
	parseMaxPriceImpact,
	priceNote,
	roundPercent,
	type Judgement,
} from "../swap/price-impact.js";
import { isMax, parseAmount } from "../tokens/amount.js";
import { parseSpend } from "../tokens/balances.js";
import { resolveToken } from "../tokens/tokens.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { assertOwnOrder, cancelCalls, checkOrderCalls, type Schedule } from "./avnu.js";
import {
	ekuboDca,
	ekuboDcaIn,
	feePercent,
	findEkuboPool,
	quoteEkuboPool,
	type EkuboPool,
} from "./ekubo.js";
import { readAllDcaOrders, type DcaOrder } from "./orders.js";
import {
	askAvnu,
	assertDcaNetwork,
	DCA_PROVIDER_NAMES,
	parseDcaProvider,
	providerFailure,
	type DcaProviderId,
} from "./providers.js";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** What AVNU's API accepts: it answers anything outside with "Frequency is too low" and so on. */
const AVNU_LIMITS = { minSeconds: HOUR, maxSeconds: 30 * DAY, minCycles: 2, maxCycles: 1000 };
/** Ekubo's contract keeps the duration of an order in 32 bits. */
const EKUBO_MAX_SECONDS = 2n ** 32n - 1n;

/** Seconds of an ISO 8601 duration. Months and years have no fixed length; no provider takes them. */
export function parseFrequency(input: string): number {
	const match = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
		input.trim()
	);
	const [weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = (match ?? [])
		.slice(1)
		.map((part) => Number(part ?? 0));
	const total = (weeks * 7 + days) * DAY + hours * HOUR + minutes * 60 + seconds;
	if (total === 0 || !Number.isSafeInteger(total)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Invalid frequency "${input}". Use an ISO 8601 duration in weeks, days, hours or minutes: PT1H (hourly), P1D (daily), P1W (weekly).`
		);
	}
	return total;
}

function parsePair(
	{ chainId }: WalletContext,
	{ sellToken, buyToken }: { sellToken: string; buyToken: string }
): { sell: Token; buy: Token } {
	const sell = resolveToken(sellToken, chainId);
	const buy = resolveToken(buyToken, chainId);
	if (sell.address === buy.address) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`The token to sell and the token to buy are both ${sell.symbol}.`
		);
	}
	return { sell, buy };
}

async function createCalls(
	ctx: WalletContext,
	schedule: Schedule,
	pool: Promise<EkuboPool> | null
): Promise<Call[]> {
	const { seconds, ...order } = schedule;
	// AVNU does not know weeks; both read seconds.
	const request = { ...order, frequency: `PT${seconds}S` };
	const dca = ctx.wallet.dca();
	if (!pool) {
		const { calls } = await askAvnu(() => dca.prepareCreate({ ...request, provider: "avnu" }));
		checkOrderCalls(calls, ctx.wallet.address, schedule);
		return calls;
	}
	try {
		// Only reads the chain, which has its own timeouts.
		const { calls } = await dca.prepareCreate({
			...request,
			provider: ekuboDcaIn(await pool),
		});
		return calls;
	} catch (error) {
		throw providerFailure("ekubo", error);
	}
}

export interface DcaPreview {
	provider: DcaProviderId;
	sell: Amount;
	/** What one cycle would buy at the current price. */
	buy: Amount;
	/** Value lost against market prices, fees included; null when a price is unknown. */
	priceImpactPercent: number | null;
	/** Share of everything sold that the Ekubo pool keeps; part of the price impact. null at AVNU. */
	poolFeePercent: number | null;
}

/** Quotes one cycle at the current price. */
export async function previewDca(
	ctx: WalletContext,
	input: { amountPerCycle: string; sellToken: string; buyToken: string; provider?: string }
): Promise<DcaPreview> {
	assertDcaNetwork(ctx);
	const provider = parseDcaProvider(input.provider);
	const { sell, buy } = parsePair(ctx, input);
	const amount = parseAmount(input.amountPerCycle, sell, "amount per cycle");

	const pool = provider === "ekubo" ? findEkuboPool(ctx, sell, buy) : null;
	const { bought, priceImpactPercent } = await priceCycle(ctx, amount, sell, buy, pool);
	return {
		provider,
		sell: amount,
		buy: bought,
		priceImpactPercent: priceImpactPercent === null ? null : roundPercent(priceImpactPercent),
		poolFeePercent: pool && feePercent((await pool).fee),
	};
}

/** What one cycle buys at the current price, and the value it loses against market prices. */
async function priceCycle(
	ctx: WalletContext,
	amount: Amount,
	sell: Token,
	buy: Token,
	pool: Promise<EkuboPool> | null
): Promise<{ bought: Amount } & Judgement> {
	const [base, prices] = await Promise.all([
		// Ekubo's own quotes use all its pools, but an order sells to a single one.
		pool
			? pool.then((found) => quoteEkuboPool(found, amount))
			: askAvnu(() =>
					ctx.wallet.dca().previewCycle({
						sellToken: sell,
						buyToken: buy,
						sellAmountPerCycle: amount,
						swapProvider: "avnu",
					})
				).then(({ amountOutBase }) => amountOutBase),
		getTradePrices([{ tokenIn: sell, tokenOut: buy }], ctx.chainId),
	]);
	const bought = Amount.fromRaw(base, buy);
	return {
		bought,
		...judgeTrade({ token: sell, amount }, { token: buy, amount: bought }, prices),
	};
}

/** The JSON form of a preview, the same in the CLI and the MCP server. */
export function presentDcaPreview(preview: DcaPreview) {
	const { provider, sell, buy, priceImpactPercent, poolFeePercent } = preview;
	return {
		provider,
		sellToken: sell.getSymbol(),
		buyToken: buy.getSymbol(),
		sellAmountPerCycle: sell.toUnit(),
		expectedOutput: buy.toUnit(),
		priceImpactPercent,
		poolFeePercent,
	};
}

export async function prepareDcaCreate(
	ctx: WalletContext,
	input: {
		sellAmount: string;
		sellToken: string;
		buyToken: string;
		amountPerCycle: string;
		frequency?: string;
		provider?: string;
		/** Refuse an order whose cycles lose this many percent of their value or more, 15 by default. */
		maxPriceImpact?: string | number;
	}
): Promise<Operation> {
	assertDcaNetwork(ctx);
	const provider = parseDcaProvider(input.provider);
	const { sell, buy } = parsePair(ctx, input);
	const seconds = parseFrequency(input.frequency ?? "P1D");
	const frequency = input.frequency?.trim().toUpperCase() ?? "P1D";
	const perCycle = parseAmount(input.amountPerCycle, sell, "amount per cycle");
	assertFrequency(provider, frequency, seconds);
	const maxPriceImpact = parseMaxPriceImpact(input.maxPriceImpact);

	const requested = await parseSpend(ctx, input.sellAmount, sell, "total amount");
	const cycles = countCycles(requested, perCycle, {
		roundDown: isMax(input.sellAmount),
	});
	assertCycles(provider, cycles, seconds);
	const total = Amount.fromRaw(cycles * perCycle.toBase(), sell);

	const pool = provider === "ekubo" ? findEkuboPool(ctx, sell, buy) : null;
	const schedule = {
		sellToken: sell,
		buyToken: buy,
		sellAmount: total,
		sellAmountPerCycle: perCycle,
		seconds,
	};
	const [calls, { priceImpactPercent, priceGap }] = await Promise.all([
		createCalls(ctx, schedule, pool),
		priceCycle(ctx, perCycle, sell, buy, pool),
	]);
	const cycle = {
		tokenIn: sell,
		tokenOut: buy,
		amountIn: perCycle,
		priceImpactPercent,
		priceGap,
	};
	assertPriceImpact(cycle, maxPriceImpact, {
		perCycle: true,
		inBatch: ctx.changed !== undefined,
	});
	const custodyNote =
		provider === "avnu"
			? `The ${sell.symbol} stays in your wallet. AVNU takes ${formatAmount(perCycle)} for each purchase, so keep the balance until the order ends.`
			: `Ekubo takes the full amount now and sells it evenly until the end, not in separate purchases. The ${buy.symbol} it buys stays in the order until you collect it by cancelling the order (dca-cancel), which also returns what is unsold.`;
	return {
		action: "dca-create",
		builder: ctx.wallet.tx().add(...calls),
		// Ekubo takes the total now. AVNU takes it cycle by cycle, but is approved for all of it.
		spends: [{ token: sell, amount: total }],
		details: {
			provider,
			sellAmount: formatAmount(total),
			buyToken: buy.symbol,
			amountPerCycle: formatAmount(perCycle),
			priceImpactPercent:
				priceImpactPercent === null ? null : roundPercent(priceImpactPercent),
			...(pool ? { poolFeePercent: feePercent((await pool).fee) } : {}),
			frequency,
			cycles: Number(cycles),
			expectedEnd: endOf(calls, Number(cycles) * seconds).toISOString(),
		},
		done: "Recurring buy created",
		note: [priceNote([cycle]), custodyNote].filter(Boolean).join(" "),
	};
}

function assertFrequency(provider: DcaProviderId, frequency: string, seconds: number): void {
	const { minSeconds, maxSeconds } = AVNU_LIMITS;
	if (provider === "avnu" && (seconds < minSeconds || seconds > maxSeconds)) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`AVNU buys at most once an hour and at least once every 30 days; ${frequency} is outside that. Use PT1H to P30D.`
		);
	}
}

function assertCycles(provider: DcaProviderId, cycles: bigint, seconds: number): void {
	const { minCycles, maxCycles } = AVNU_LIMITS;
	if (provider === "avnu" && (cycles < minCycles || cycles > maxCycles)) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`An AVNU order has ${minCycles} to ${maxCycles} cycles; these amounts give ${cycles}. Change the total or the amount per cycle.`
		);
	}
	if (provider === "ekubo" && cycles * BigInt(seconds) > EKUBO_MAX_SECONDS) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			"The order would run for more than 136 years, the most Ekubo can store. Use fewer cycles or a shorter frequency."
		);
	}
}

/** AVNU would leave a remainder unsold without saying so, so the total has to divide evenly. */
function countCycles(total: Amount, perCycle: Amount, { roundDown = false }): bigint {
	const cycle = perCycle.toBase();
	const cycles = total.toBase() / cycle;
	if (cycles === 0n) {
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`The amount per cycle (${formatAmount(perCycle)}) is above the total (${formatAmount(total)}).`
		);
	}
	if (total.toBase() % cycle !== 0n && !roundDown) {
		const [below, above] = [cycles, cycles + 1n].map((n) =>
			formatUnits(n * cycle, total.getDecimals())
		);
		throw new StarkfiError(
			ErrorCode.INVALID_AMOUNT,
			`${formatAmount(total)} cannot be split into cycles of ${formatAmount(perCycle)}. Use a total of ${below} or ${above}, or another amount per cycle.`
		);
	}
	return cycles;
}

/** Ekubo rounds the end up to a time it can store, days later for long orders, so read it back. */
function endOf(calls: Call[], duration: number): Date {
	const mint = calls.find(({ entrypoint }) => entrypoint === "mint_and_increase_sell_amount");
	const calldata = mint?.calldata as string[] | undefined;
	return new Date(calldata ? Number(calldata[4]) * 1000 : Date.now() + duration * 1000);
}

/** Ends an order. At Ekubo this is also how bought tokens are collected, before or after the end. */
export async function prepareDcaCancel(
	ctx: WalletContext,
	input: { order: string; provider?: string }
): Promise<Operation> {
	assertDcaNetwork(ctx);
	const order = await findOpenOrder(ctx, input.order.trim(), input.provider);
	const { provider, id, sellAmount, sold, bought, returnable } = order;
	const calls = await closingCalls(ctx, order);

	const unsold = Amount.fromRaw(sellAmount.toBase() - sold.toBase(), order.sellToken);
	return {
		action: "dca-cancel",
		builder: ctx.wallet.tx().add(...calls),
		spends: [],
		// Bought tokens only grow until the order is cancelled. The unsold rest shrinks by
		// the second, so no amount of it is certain.
		receives: returnable.filter(({ token }) => token.address === order.buyToken.address),
		details: {
			provider,
			orderId: id,
			sold: formatAmount(sold),
			bought: formatAmount(bought),
			...(provider === "ekubo"
				? { returned: returnable.map(({ amount }) => formatAmount(amount)) }
				: { unsold: formatAmount(unsold) }),
		},
		done: "Recurring buy cancelled",
		note:
			provider === "ekubo"
				? "Ekubo sells continuously, so the returned amounts can differ slightly from those shown."
				: `Nothing is paid out: the unsold ${order.sellToken.symbol} never left your wallet, and the ${order.buyToken.symbol} arrived with each purchase.`,
	};
}

async function closingCalls(ctx: WalletContext, order: DcaOrder): Promise<Call[]> {
	if (order.provider === "avnu") {
		await assertOwnOrder(ctx, order);
		return cancelCalls(order);
	}
	try {
		const prepared = await ctx.wallet
			.dca()
			.prepareCancel({ provider: ekuboDca, orderId: order.id });
		return prepared.calls;
	} catch (error) {
		throw providerFailure(order.provider, error);
	}
}

async function findOpenOrder(
	ctx: WalletContext,
	query: string,
	requested?: string
): Promise<DcaOrder> {
	if (!query) {
		throw new StarkfiError(ErrorCode.INVALID_INPUT, "Name the order to cancel by its ID.");
	}
	const provider: DcaProviderId = requested
		? parseDcaProvider(requested)
		: /^(ekubo-|\d+$)/.test(query)
			? "ekubo"
			: "avnu";

	const orders = await readAllDcaOrders(ctx, provider, "ACTIVE");
	const matches = orders.filter((order) => isNamedBy(query, order));

	const [match] = matches;
	if (!match) {
		throw new StarkfiError(
			ErrorCode.DCA_FAILED,
			`No open ${DCA_PROVIDER_NAMES[provider]} order "${query}" belongs to ${ctx.wallet.address}. It may be closed already, and a new order takes a minute to appear. 'starkfi dca-list' shows the orders.`
		);
	}
	if (matches.length > 1) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`"${query}" matches ${matches.length} open orders. Use the full ID from 'starkfi dca-list --json'.`,
			{ orders: matches.map(({ id }) => id) }
		);
	}
	return match;
}

const ADDRESS = /^0x[0-9a-f]{1,64}$/i;

function isNamedBy(query: string, order: DcaOrder): boolean {
	if (order.id === query) return true;
	if (order.provider === "ekubo") return order.nftId === query;
	return ADDRESS.test(query)
		? BigInt(query) === BigInt(order.orderAddress)
		: query.length >= 8 && order.id.startsWith(query.toLowerCase());
}
