import {
	Amount,
	fromAddress,
	getEkuboDcaPreset,
	type Address,
	type DcaOrder as AvnuOrder,
	type Token,
} from "starkzap";
import { z } from "zod";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { fetchJson } from "../../lib/http.js";
import { parseChoice, parseNumber } from "../../lib/validation.js";
import { readToken } from "../tokens/unlisted.js";
import type { TokenAmount } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { EKUBO_API, feePercent } from "./ekubo.js";
import {
	askAvnu,
	assertDcaNetwork,
	DCA_PROVIDER_NAMES,
	DCA_PROVIDERS,
	parseDcaProvider,
	type DcaProviderId,
} from "./providers.js";

/** Values the list can be filtered by. */
export const DCA_STATUSES = ["ACTIVE", "CLOSED", "INDEXING"] as const;

/** ENDED: an Ekubo order that is over while the tokens it bought still wait in it. */
export type DcaOrderStatus = (typeof DCA_STATUSES)[number] | "ENDED";

export interface DcaOrder {
	/** AVNU: a UUID. Ekubo: the full order key, which can be several hundred characters long. */
	id: string;
	provider: DcaProviderId;
	/** The order's own contract at AVNU; the positions contract all orders share at Ekubo. */
	orderAddress: Address;
	/** Ekubo's position NFT. One NFT can hold several orders. */
	nftId: string | null;
	sellToken: Token;
	buyToken: Token;
	sellAmount: Amount;
	/** null at Ekubo, which sells continuously. */
	amountPerCycle: Amount | null;
	sold: Amount;
	bought: Amount;
	/**
	 * What the order holds and cancelling pays out. Empty at AVNU, where unsold tokens
	 * never leave the wallet and bought ones arrive after every cycle.
	 */
	returnable: TokenAmount[];
	status: DcaOrderStatus;
	/** ISO 8601 duration, or CONTINUOUS. */
	frequency: string;
	cycles: { done: number; total: number } | null;
	/** Share of everything sold that the Ekubo pool keeps; null at AVNU. */
	poolFeePercent: number | null;
	startDate: Date | null;
	endDate: Date;
}

export interface DcaOrderList {
	orders: DcaOrder[];
	/** Providers that could not be read. Their orders are missing from the list. */
	unavailable: string[];
	/** There are further pages. */
	more: boolean;
}

/** AVNU rejects larger pages. */
const MAX_PAGE_SIZE = 25;
/** Room for 1000 open orders. The count comes from an API, and each page is a request. */
const MAX_PAGES = 40;

interface PageRequest {
	status?: (typeof DCA_STATUSES)[number];
	page: number;
	size: number;
}

interface OrdersPage {
	orders: DcaOrder[];
	pages: number;
}

export async function getDcaOrders(
	ctx: WalletContext,
	{
		status,
		provider,
		page = 0,
		size = 20,
	}: {
		status?: string;
		provider?: string;
		page?: number | string;
		size?: number | string;
	} = {}
): Promise<DcaOrderList> {
	assertDcaNetwork(ctx);
	const request: PageRequest = {
		status: status === undefined ? undefined : parseChoice(status, DCA_STATUSES, "status"),
		page: parseNumber(page, "page", { min: 0, integer: true }),
		size: parseNumber(size, "page size", { min: 1, max: MAX_PAGE_SIZE, integer: true }),
	};
	const providers = provider === undefined ? DCA_PROVIDERS : [parseDcaProvider(provider)];
	const { results, unavailable } = await askProviders(providers, (id) =>
		readDcaOrders(ctx, id, request)
	);
	return {
		orders: results
			.flatMap(({ orders }) => orders)
			.sort((a, b) => b.endDate.getTime() - a.endDate.getTime()),
		unavailable,
		more: results.some(({ pages }) => request.page + 1 < pages),
	};
}

/** Every order that is running or still holds tokens, at both providers. */
export async function getOpenDcaOrders(ctx: WalletContext): Promise<Omit<DcaOrderList, "more">> {
	assertDcaNetwork(ctx);
	const { results, unavailable } = await askProviders(DCA_PROVIDERS, (id) =>
		readAllDcaOrders(ctx, id, "ACTIVE")
	);
	return { orders: results.flat(), unavailable };
}

/** Names the providers that fail, and throws when all of them do. */
async function askProviders<T>(
	providers: readonly DcaProviderId[],
	read: (provider: DcaProviderId) => Promise<T>
): Promise<{ results: T[]; unavailable: string[] }> {
	const results: T[] = [];
	const unavailable: string[] = [];
	const errors: unknown[] = [];
	for (const [index, reply] of (await Promise.allSettled(providers.map(read))).entries()) {
		if (reply.status === "fulfilled") {
			results.push(reply.value);
			continue;
		}
		errors.push(reply.reason);
		unavailable.push(providers[index]!);
	}
	if (errors.length === providers.length) {
		if (errors.length === 1) throw errors[0];
		throw new StarkfiError(
			ErrorCode.ALL_PROVIDERS_FAILED,
			`The orders could not be read from any provider: ${errors.map((error) => explainError(error).replace(/\.$/, "")).join("; ")}.`
		);
	}
	return { results, unavailable };
}

/** All pages of the account's orders at one provider. */
export async function readAllDcaOrders(
	ctx: WalletContext,
	provider: DcaProviderId,
	status: PageRequest["status"]
): Promise<DcaOrder[]> {
	const read = (page: number) =>
		readDcaOrders(ctx, provider, { status, page, size: MAX_PAGE_SIZE });
	const first = await read(0);
	if (first.pages > MAX_PAGES) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			`${DCA_PROVIDER_NAMES[provider]} reports ${first.pages} pages of orders; StarkFi reads at most ${MAX_PAGES}.`,
			{ provider }
		);
	}
	const rest = await Promise.all(
		Array.from({ length: Math.max(0, first.pages - 1) }, (_, index) => read(index + 1))
	);
	return [first, ...rest].flatMap(({ orders }) => orders);
}

/** One page of the account's orders at one provider. */
async function readDcaOrders(
	ctx: WalletContext,
	provider: DcaProviderId,
	request: PageRequest
): Promise<OrdersPage> {
	const { orders, pages } = await (provider === "avnu" ? readAvnu : readEkubo)(ctx, request);
	const { status } = request;
	return {
		// Ekubo filters by NFT, which can hold open and closed orders. An ENDED order
		// is over, yet still holds the user's tokens, so both filters show it.
		orders: orders.filter(
			(order) =>
				status === undefined ||
				order.status === status ||
				(order.status === "ENDED" && status !== "INDEXING")
		),
		pages,
	};
}

async function readAvnu(ctx: WalletContext, { status, ...page }: PageRequest): Promise<OrdersPage> {
	const result = await askAvnu(() =>
		ctx.wallet.dca().getOrders({
			provider: "avnu",
			...page,
			// The API answers INDEXING with an error; those orders are in the unfiltered list.
			...(status && status !== "INDEXING" ? { status } : {}),
		})
	);
	const tokens = await tokensOf(
		ctx,
		result.content.flatMap((order) => [order.sellTokenAddress, order.buyTokenAddress])
	);
	return {
		orders: result.content.map((order) => fromAvnu(order, tokens)),
		pages: result.totalPages,
	};
}

function fromAvnu(order: AvnuOrder, tokenOf: (address: string) => Token): DcaOrder {
	const sellToken = tokenOf(order.sellTokenAddress);
	const buyToken = tokenOf(order.buyTokenAddress);
	return {
		id: order.id,
		provider: "avnu",
		orderAddress: order.orderAddress,
		nftId: null,
		sellToken,
		buyToken,
		sellAmount: Amount.fromRaw(order.sellAmountBase, sellToken),
		amountPerCycle:
			order.sellAmountPerCycleBase === undefined
				? null
				: Amount.fromRaw(order.sellAmountPerCycleBase, sellToken),
		sold: Amount.fromRaw(order.amountSoldBase, sellToken),
		bought: Amount.fromRaw(order.amountBoughtBase, buyToken),
		returnable: [],
		status: order.status,
		frequency: order.frequency,
		cycles: { done: order.executedTradesCount, total: order.iterations },
		poolFeePercent: null,
		startDate: order.startDate,
		endDate: order.endDate,
	};
}

const ekuboOrdersSchema = z.object({
	orders: z.array(
		z.object({
			nft_address: z.string(),
			token_id: z.string(),
			orders: z.array(
				z.object({
					key: z.object({
						sell_token: z.string(),
						buy_token: z.string(),
						fee: z.string(),
						start_time: z.number(),
						end_time: z.number(),
					}),
					total_amount_sold: z.string(),
					total_proceeds_withdrawn: z.string(),
				})
			),
		})
	),
	pagination: z.object({ totalPages: z.number() }),
});

/**
 * Reads Ekubo without Starkzap: its provider compares the chain id as a decimal while
 * the API now sends hex, so it finds no orders for anyone. It also leaves out what has
 * been bought but not collected.
 */
async function readEkubo(
	ctx: WalletContext,
	{ status, page, size }: PageRequest
): Promise<OrdersPage> {
	if (status === "INDEXING") return { orders: [], pages: 0 };
	const query = new URLSearchParams({
		chainId: BigInt(ctx.chainId.toFelt252()).toString(),
		page: String(page + 1),
		pageSize: String(size),
		...(status ? { state: status === "ACTIVE" ? "opened" : "closed" } : {}),
	});
	const { orders: groups, pagination } = ekuboOrdersSchema.parse(
		await fetchJson(`${EKUBO_API}/twap/orders/${ctx.wallet.address}?${query.toString()}`, {
			service: "Ekubo API",
		})
	);
	const { positions, positionsNft } = getEkuboDcaPreset(ctx.chainId);
	const orders = groups
		.filter(({ nft_address }) => BigInt(nft_address) === BigInt(positionsNft))
		.flatMap(({ token_id, orders: held }) =>
			held.map((order) => ({ ...order, nftId: BigInt(token_id).toString() }))
		);
	if (orders.length === 0) return { orders: [], pages: pagination.totalPages };

	const keys = orders.map(({ nftId, key }) => [
		nftId,
		fromAddress(key.sell_token),
		fromAddress(key.buy_token),
		BigInt(key.fee).toString(),
		String(key.start_time),
		String(key.end_time),
	]);
	const [infos, tokenOf] = await Promise.all([
		ctx.wallet.getProvider().callContract({
			contractAddress: positions,
			entrypoint: "get_orders_info",
			calldata: [String(orders.length), ...keys.flat()],
		}),
		tokensOf(
			ctx,
			keys.flatMap(([, sell, buy]) => [sell, buy] as Address[])
		),
	]);
	// A length, then sale rate, unsold amount and uncollected proceeds for each order.
	if (infos.length !== 1 + orders.length * 3) {
		throw new StarkfiError(
			ErrorCode.PROVIDER_UNAVAILABLE,
			"Ekubo's positions contract answered in an unknown format."
		);
	}

	const now = Date.now();
	return {
		orders: orders.map((order, index) => {
			const [saleRate, unsold, proceeds] = infos
				.slice(1 + index * 3, 4 + index * 3)
				.map(BigInt) as [bigint, bigint, bigint];
			const { key } = order;
			const sellToken = tokenOf(key.sell_token);
			const buyToken = tokenOf(key.buy_token);
			const sold = BigInt(order.total_amount_sold);
			const over = saleRate === 0n || key.end_time * 1000 <= now;
			return {
				// The format Starkzap reads the order key from when it cancels.
				id: ["ekubo-v1", positions, ...keys[index]!].join(":"),
				provider: "ekubo",
				orderAddress: positions,
				nftId: order.nftId,
				sellToken,
				buyToken,
				sellAmount: Amount.fromRaw(sold + unsold, sellToken),
				amountPerCycle: null,
				sold: Amount.fromRaw(sold, sellToken),
				bought: Amount.fromRaw(BigInt(order.total_proceeds_withdrawn) + proceeds, buyToken),
				returnable: [
					{ token: sellToken, amount: Amount.fromRaw(unsold, sellToken) },
					{ token: buyToken, amount: Amount.fromRaw(proceeds, buyToken) },
				].filter(({ amount }) => !amount.isZero()),
				status: !over ? "ACTIVE" : proceeds > 0n ? "ENDED" : "CLOSED",
				frequency: "CONTINUOUS",
				cycles: null,
				poolFeePercent: feePercent(BigInt(key.fee)),
				// 0 stands for "from the moment the order was placed".
				startDate: key.start_time === 0 ? null : new Date(key.start_time * 1000),
				endDate: new Date(key.end_time * 1000),
			};
		}),
		pages: pagination.totalPages,
	};
}

/** Orders can hold tokens StarkFi does not list. */
async function tokensOf(
	ctx: WalletContext,
	addresses: Address[]
): Promise<(address: string) => Token> {
	const unique = [...new Set(addresses.map((address) => fromAddress(address)))];
	const tokens = await Promise.all(unique.map((address) => readToken(ctx, address)));
	const byAddress = new Map(tokens.map((token) => [BigInt(token.address), token]));
	return (address) => byAddress.get(BigInt(address))!;
}

/** The JSON form of an order, the same in the CLI, the MCP server and the portfolio. */
export function presentDcaOrder(order: DcaOrder) {
	return {
		id: order.id,
		provider: order.provider,
		...(order.nftId === null ? { orderAddress: order.orderAddress } : { nftId: order.nftId }),
		status: order.status,
		sellToken: order.sellToken.symbol,
		buyToken: order.buyToken.symbol,
		sellAmount: order.sellAmount.toUnit(),
		amountPerCycle: order.amountPerCycle?.toUnit() ?? null,
		amountSold: order.sold.toUnit(),
		amountBought: order.bought.toUnit(),
		returnable: order.returnable.map(({ token, amount }) => ({
			token: token.symbol,
			amount: amount.toUnit(),
		})),
		frequency: order.frequency,
		executedTrades: order.cycles?.done ?? null,
		iterations: order.cycles?.total ?? null,
		startDate: order.startDate?.toISOString() ?? null,
		endDate: order.endDate.toISOString(),
		poolFeePercent: order.poolFeePercent,
	};
}

export function presentDcaOrders({ orders, unavailable, more }: DcaOrderList) {
	return {
		orders: orders.map(presentDcaOrder),
		more,
		...(unavailable.length > 0 ? { unavailable } : {}),
	};
}
