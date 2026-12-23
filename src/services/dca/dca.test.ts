import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	Amount,
	ChainId,
	fromAddress,
	getEkuboDcaPreset,
	mainnetTokens,
	type Call,
	type DcaCreateInput,
	type DcaCyclePreviewRequest,
	type Token,
} from "starkzap";
import { hash } from "starknet";
import { ErrorCode } from "../../lib/errors.js";
import type { WalletContext } from "../wallet/context.js";
import { checkOrderCalls } from "./avnu.js";
import { getPortfolio } from "../portfolio/portfolio.js";
import { parseFrequency, prepareDcaCancel, prepareDcaCreate, previewDca } from "./operations.js";
import { getDcaOrders, getOpenDcaOrders, presentDcaOrders } from "./orders.js";

// No test waits. Pauses between retries take no time; the deadline for AVNU, which comes
// with a signal, passes at once or never.
const deadline = vi.hoisted(() => ({ passes: false }));
vi.mock("node:timers/promises", () => ({
	setTimeout: (_ms: number, value: unknown, options?: { signal: AbortSignal }) =>
		options && !deadline.passes ? Promise.withResolvers().promise : Promise.resolve(value),
}));

const { USDC, STRK } = mainnetTokens;
const ME = fromAddress("0x123");
const ORDER_CONTRACT = fromAddress("0xabc");
const UUID = "8c0d0035-da51-4c92-9700-72bf0c5bdaed";
const { positions, positionsNft, twammExtension } = getEkuboDcaPreset(ChainId.MAINNET);
const HOUR_MS = 3_600_000;

const avnuOrder = {
	id: UUID,
	providerId: "avnu",
	traderAddress: ME,
	orderAddress: ORDER_CONTRACT,
	sellTokenAddress: USDC.address,
	buyTokenAddress: STRK.address,
	sellAmountBase: 100_000_000n,
	sellAmountPerCycleBase: 10_000_000n,
	amountSoldBase: 30_000_000n,
	amountBoughtBase: 5n * 10n ** 18n,
	startDate: new Date(Date.now() - HOUR_MS),
	endDate: new Date(Date.now() + HOUR_MS),
	frequency: "P1D",
	iterations: 10,
	executedTradesCount: 3,
	status: "ACTIVE",
};

/** An order as Ekubo's API sends it today: chain id and addresses in hex. */
function ekuboGroup({ tokenId = "0x2a", endsIn = HOUR_MS } = {}) {
	return {
		chain_id: "0x534e5f4d41494e",
		nft_address: positionsNft,
		token_id: tokenId,
		orders: [
			{
				key: {
					sell_token: USDC.address,
					buy_token: STRK.address,
					fee: "0x64",
					start_time: 0,
					end_time: Math.floor((Date.now() + endsIn) / 1000),
				},
				total_amount_sold: "40000000",
				total_proceeds_withdrawn: "0",
				sale_rate: "1",
			},
		],
	};
}

const ORDER_CLASS = "0x2d5af3e59f6b180bb2190957b527dd4db61a2c1095d4fd1e75e3a89732c796b";

/** What AVNU's API answers to an order that starts now. */
function avnuCalls(
	{ sellToken, buyToken, sellAmount, sellAmountPerCycle, frequency }: DcaCreateInput,
	{ trader = ME, orderClass = ORDER_CLASS }: { trader?: string; orderClass?: string } = {}
): Call[] {
	const total = [sellAmount.toBase().toString(), "0"];
	const setup = [trader, sellToken.address, ...total].concat(
		[sellAmountPerCycle!.toBase().toString(), "0", buyToken.address],
		[/\d+/.exec(frequency)![0], "1", "1", "1"]
	);
	const order = hash.calculateContractAddressFromHash("0x5a17", orderClass, setup, 0);
	return [
		{
			contractAddress: sellToken.address,
			entrypoint: "approve",
			calldata: [order, ...total],
		},
		{
			contractAddress: "0x41a78e741e5af2fec34b695679bc6891742439f7afb8484ecd7766661ad02bf",
			entrypoint: "deployContract",
			calldata: [orderClass, "0x5a17", "0", "11", ...setup],
		},
	];
}

const dca = {
	prepareCreate: vi.fn<(input: DcaCreateInput) => Promise<{ calls: Call[] }>>(),
	prepareCancel: vi.fn(),
	getOrders: vi.fn(),
	previewCycle: vi.fn(),
};

/** AVNU's quote for selling USDC, as a share of what the market pays. */
const avnuPays = (share: number) =>
	dca.previewCycle.mockImplementation(({ sellAmountPerCycle }: DcaCyclePreviewRequest) =>
		Promise.resolve({
			amountOutBase:
				(sellAmountPerCycle.toBase() * 25n * 10n ** 12n * BigInt(share * 1000)) / 1000n,
		})
	);
/** Per order: sale rate, unsold USDC, uncollected STRK. */
const callContract = vi.fn();
const orderContract = { classHash: ORDER_CLASS, owner: ME as string };

function context(balance = "1000"): WalletContext {
	const calls: Call[] = [];
	const builder = {
		add: (...added: Call[]) => (calls.push(...added), builder),
		calls: () => Promise.resolve(calls),
	};
	return {
		network: "mainnet",
		chainId: ChainId.MAINNET,
		fees: { mode: "gasfree" },
		wallet: {
			address: ME,
			dca: () => dca,
			tx: () => builder,
			balanceOf: (token: Token) => Promise.resolve(Amount.parse(balance, token)),
			getProvider: () => ({
				callContract: (call: Call) =>
					call.entrypoint === "get_owner"
						? Promise.resolve([orderContract.owner])
						: (callContract(call) as Promise<string[]>),
				getClassHashAt: () => Promise.resolve(orderContract.classHash),
				getBlock: () => Promise.resolve({ timestamp: 1_800_000_000 }),
			}),
		},
	} as unknown as WalletContext;
}

/** Market prices in USD: 25 STRK per USDC. Other tokens have none. */
const MARKET = [
	{ address: USDC.address, starknetMarket: { usd: 1 } },
	{ address: STRK.address, starknetMarket: { usd: 0.04 } },
];

/** Answers Ekubo's API; the price API always works. */
function stubEkuboApi(answer: (url: string) => Response) {
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string) =>
			Promise.resolve(url.includes("/tokens/prices") ? Response.json(MARKET) : answer(url))
		)
	);
}

function ekuboAnswers(groups: unknown[], status = 200) {
	stubEkuboApi(() =>
		Response.json({ orders: groups, pagination: { totalPages: 1 } }, { status })
	);
}

const DEEP = 10n ** 18n;
/** A price of 25 STRK per USDC in base units, as the core contract stores it: a square root. */
const PRICE_ROOT = 5n * 10n ** 6n * 2n ** 128n;

/**
 * Ekubo's pools for STRK and USDC: the fee in percent and the liquidity on chain. Orders
 * are prepared by Starkzap's real provider.
 */
function ekuboPools(...pools: { percent: number; liquidity: bigint; extension?: string }[]) {
	const listed = pools.map(({ percent, liquidity, extension = twammExtension }) => ({
		fee: ((BigInt(Math.round(percent * 1000)) << 128n) / 100_000n).toString(),
		// The API sends decimals.
		extension: BigInt(extension).toString(),
		liquidity,
	}));
	stubEkuboApi(() =>
		Response.json({ topPools: listed.map(({ fee, extension }) => ({ fee, extension })) })
	);
	callContract.mockImplementation(({ entrypoint, calldata }: Call) => {
		const liquidity = listed.find(({ fee }) => fee === (calldata as string[])[2])!.liquidity;
		// token0 is the lower address, so the price is that of USDC in STRK or its inverse.
		const usdcFirst = BigInt(USDC.address) < BigInt(STRK.address);
		const root = usdcFirst ? PRICE_ROOT : 2n ** 256n / PRICE_ROOT;
		return Promise.resolve(
			entrypoint === "get_pool_liquidity"
				? [liquidity.toString()]
				: liquidity === 0n
					? ["0", "0", "0", "0"]
					: [...[root % 2n ** 128n, root >> 128n].map(String), "0", "0"]
		);
	});
	dca.prepareCreate.mockImplementation(({ provider, ...input }) => {
		if (typeof provider !== "object") throw new Error("expected the Ekubo provider");
		return provider.prepareCreate(
			{
				chainId: ChainId.MAINNET,
				walletAddress: ME,
				rpcProvider: context().wallet.getProvider(),
			},
			{ ...input, traderAddress: ME }
		);
	});
	return listed.map(({ fee }) => fee);
}

const avnuAnswers = (...content: unknown[]) =>
	dca.getOrders.mockResolvedValue({ content, totalPages: 1 });

beforeEach(() => {
	dca.prepareCreate
		.mockReset()
		.mockImplementation((input) => Promise.resolve({ calls: avnuCalls(input) }));
	dca.prepareCancel.mockReset().mockResolvedValue({
		calls: [{ contractAddress: positions, entrypoint: "decrease_sale_rate", calldata: [] }],
	});
	Object.assign(orderContract, { classHash: ORDER_CLASS, owner: ME });
	callContract.mockReset().mockResolvedValue(["0x1", "0x1", "60000000", "7000000000000000000"]);
	avnuAnswers();
	avnuPays(1);
	ekuboAnswers([]);
});

afterEach(() => {
	deadline.passes = false;
	vi.unstubAllGlobals();
});

const base = { sellAmount: "100", sellToken: "USDC", buyToken: "STRK", amountPerCycle: "10" };

describe("creating a recurring buy", () => {
	it("reads ISO 8601 durations and refuses what no provider can schedule", () => {
		expect(["PT1H", "P1D", "P1W", "P1DT12H", "pt90m"].map(parseFrequency)).toEqual([
			3600, 86_400, 604_800, 129_600, 5400,
		]);
		for (const wrong of ["daily", "P1M", "P1Y", "PT0S", "P", "PT0.5H", "", "-P1D"]) {
			expect(() => parseFrequency(wrong), wrong).toThrow(/Invalid frequency/);
		}
	});

	it("declares the whole amount, which the order is approved for", async () => {
		const operation = await prepareDcaCreate(context(), { ...base, frequency: "P1W" });
		expect(operation.spends.map(({ amount }) => amount.toUnit())).toEqual(["100"]);
		expect(operation.details).toMatchObject({ cycles: 10, amountPerCycle: "10 USDC" });
		// AVNU's API rejects weeks.
		expect(dca.prepareCreate.mock.calls[0]?.[0].frequency).toBe("PT604800S");
		const days =
			(Date.parse(String(operation.details.expectedEnd)) - Date.now()) / (24 * HOUR_MS);
		expect(days).toBeCloseTo(70, 1);
	});

	it.each([
		["a cycle above the total", { sellAmount: "10", amountPerCycle: "30" }, /above the total/],
		["a total that leaves a rest", { amountPerCycle: "30" }, /total of 90 or 120/],
		["a single AVNU cycle", { amountPerCycle: "100" }, /2 to 1000 cycles/],
		["more AVNU cycles than allowed", { amountPerCycle: "0.05" }, /give 2000/],
		["an AVNU cycle under an hour", { frequency: "PT59M" }, /PT1H to P30D/],
		["an AVNU cycle over 30 days", { frequency: "P31D" }, /PT1H to P30D/],
		["the same token twice", { buyToken: "usdc" }, /both USDC/],
		["an unknown provider", { provider: "uniswap" }, /avnu, ekubo/],
		["more than the balance", { sellAmount: "2000" }, /Not enough USDC/],
	])("refuses %s before asking the provider", async (_name, change, message) => {
		await expect(prepareDcaCreate(context(), { ...base, ...change })).rejects.toThrow(message);
		expect(dca.prepareCreate).not.toHaveBeenCalled();
	});

	it("accepts an order as AVNU's API delivered it in 2026-12", () => {
		const { ETH } = mainnetTokens;
		const calls = [
			{
				contractAddress: USDC.address,
				entrypoint: "approve",
				calldata: [
					"2485238853457809709584728352760595937586173457288613870963728781646609941573",
					"100000000",
					"0",
				],
			},
			{
				contractAddress:
					"0x41a78e741e5af2fec34b695679bc6891742439f7afb8484ecd7766661ad02bf",
				entrypoint: "deployContract",
				calldata: [
					"1282173608565988075818500323738516941564615407336424606567932058789164644715",
					"20420910367226724629439849952271976224811749756054642400983316061656446956",
					"0",
					"11",
					"2037160864473741938120528540861997641156125869569763320450839854370271866252",
					"1442471627432665843583957153937277124821302887621015682060980008275741980155",
					"100000000",
					"0",
					"10000000",
					"0",
					"2087021424722619777119509474943472645767659996348769578120564519014510906823",
					"86400",
					"1",
					"1",
					"1",
				],
			},
		];
		const trader = fromAddress(
			"0x480fe00159efaaede9732e3b62bad02fe439c706faebaae75589a27e3e52d8c"
		);
		const schedule = {
			sellToken: USDC,
			buyToken: ETH,
			sellAmount: Amount.parse("100", USDC),
			sellAmountPerCycle: Amount.parse("10", USDC),
			seconds: 86_400,
		};
		expect(() => checkOrderCalls(calls, trader, schedule)).not.toThrow();
		expect(() => checkOrderCalls(calls, ME, schedule)).toThrow(/not the order you asked for/);
	});

	it.each<[string, (input: DcaCreateInput) => Call[]]>([
		[
			"the approval names someone else",
			(input) => {
				const [approve, deploy] = avnuCalls(input);
				return [{ ...approve!, calldata: ["0xbad", "100000000", "0"] }, deploy!];
			},
		],
		["the order belongs to someone else", (input) => avnuCalls(input, { trader: "0xbad" })],
		["the order has unknown code", (input) => avnuCalls(input, { orderClass: "0xbad" })],
		[
			"the order sells more per purchase",
			(input) => avnuCalls({ ...input, sellAmountPerCycle: Amount.parse("50", USDC) }),
		],
		[
			"a call is added",
			(input) => [
				...avnuCalls(input),
				{ contractAddress: ME, entrypoint: "change_owner", calldata: ["0xbad"] },
			],
		],
		["nothing is deployed", (input) => avnuCalls(input).slice(0, 1)],
	])("refuses AVNU's calls when %s", async (_name, answer) => {
		dca.prepareCreate.mockImplementation((input) => Promise.resolve({ calls: answer(input) }));
		await expect(prepareDcaCreate(context(), base)).rejects.toMatchObject({
			code: ErrorCode.UNSAFE_TRANSACTION,
		});
	});

	it("sells whole cycles when asked for the entire balance", async () => {
		const operation = await prepareDcaCreate(context("95"), { ...base, sellAmount: "max" });
		expect(operation.spends[0]?.amount.toUnit()).toBe("90");
	});

	it("shows the end Ekubo really uses, not the requested one", async () => {
		ekuboPools({ percent: 0.3, liquidity: DEEP });
		const calldata = [USDC.address, STRK.address, "1", "1800000000", "1900000000", "1"];
		dca.prepareCreate.mockResolvedValue({
			calls: [
				{
					contractAddress: positions,
					entrypoint: "mint_and_increase_sell_amount",
					calldata,
				},
			],
		});
		const { details } = await prepareDcaCreate(context(), { ...base, provider: "ekubo" });
		expect(details.expectedEnd).toBe(new Date(1_900_000_000_000).toISOString());
	});
});

const onEkubo = { ...base, provider: "ekubo" };

describe("Ekubo's pools", () => {
	const poolOf = async () => {
		const { builder, details } = await prepareDcaCreate(context(), onEkubo);
		const mint = (await builder.calls())[1];
		return { fee: (mint?.calldata as string[])[2], percent: details.poolFeePercent };
	};

	it("uses the cheapest pool, not the first in the list", async () => {
		const [, , cheap] = ekuboPools(
			{ percent: 0, liquidity: DEEP * 9n, extension: "0" },
			{ percent: 4.999, liquidity: DEEP / 2n },
			{ percent: 0.3, liquidity: DEEP },
			{ percent: 1, liquidity: DEEP * 3n }
		);
		expect(await poolOf()).toEqual({ fee: cheap, percent: 0.3 });
	});

	it("ignores cheap pools that are nearly empty or were never opened", async () => {
		const [, , deep] = ekuboPools(
			{ percent: 0, liquidity: 0n },
			{ percent: 0.05, liquidity: DEEP / 11n },
			{ percent: 0.3, liquidity: DEEP }
		);
		expect(await poolOf()).toEqual({ fee: deep, percent: 0.3 });
	});

	it.each([
		["nothing cheaper exists", 0n],
		["the cheaper pool is nearly empty", DEEP / 1000n],
	])("refuses a fee above 1% when %s", async (_name, liquidity) => {
		ekuboPools({ percent: 99.9, liquidity: DEEP }, { percent: 0.3, liquidity });
		const refusal = { code: ErrorCode.NO_ROUTE_FOUND, details: { poolFeePercent: 99.9 } };
		await expect(prepareDcaCreate(context(), onEkubo)).rejects.toMatchObject(refusal);
		await expect(
			previewDca(context(), { ...onEkubo, amountPerCycle: "10" })
		).rejects.toMatchObject(refusal);
		expect(dca.prepareCreate).not.toHaveBeenCalled();
	});

	it("says so when the pair has no pool", async () => {
		ekuboPools({ percent: 0.3, liquidity: DEEP, extension: "0" });
		await expect(prepareDcaCreate(context(), onEkubo)).rejects.toThrow(
			/no pool that takes recurring orders for USDC\/STRK/
		);
	});

	it("previews what that pool pays, in both directions and after its fee", async () => {
		ekuboPools({ percent: 1, liquidity: 10n ** 24n });
		const preview = async (amountPerCycle: string, sellToken: string, buyToken: string) =>
			previewDca(context(), { amountPerCycle, sellToken, buyToken, provider: "ekubo" });

		const bought = await preview("100", "USDC", "STRK");
		expect(Number(bought.buy.toUnit())).toBeCloseTo(100 * 25 * 0.99, 1);
		expect(bought.poolFeePercent).toBe(1);
		const sold = await preview("2500", "STRK", "USDC");
		expect(Number(sold.buy.toUnit())).toBeCloseTo(100 * 0.99, 1);

		// 10^18 of liquidity at this price is 200,000 USDC and 5,000,000 STRK.
		ekuboPools({ percent: 1, liquidity: DEEP });
		const large = await preview("200000", "USDC", "STRK");
		expect(Number(large.buy.toUnit())).toBeCloseTo((5_000_000 * 0.99) / 1.99, 0);
	});
});

describe("the price of a cycle", () => {
	it("refuses an order that loses 15% or more, unless the user accepts it", async () => {
		avnuPays(0.86);
		const { details, note } = await prepareDcaCreate(context(), base);
		expect(details.priceImpactPercent).toBe(14);
		expect(note).toMatch(/14% less than the market/);

		avnuPays(0.7);
		await expect(prepareDcaCreate(context(), base)).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT_TOO_HIGH,
			message: expect.stringMatching(/10 USDC to STRK in one cycle would lose 30%/) as string,
		});
		await expect(
			prepareDcaCreate(context(), { ...base, maxPriceImpact: "31" })
		).resolves.toMatchObject({ details: { priceImpactPercent: 30 } });
	});

	it("judges an Ekubo order by a cycle in its own pool, not by the total", async () => {
		// 200,000 USDC deep: a cycle of 10,000 loses 5%, the total of 100,000 would lose a third.
		ekuboPools({ percent: 0.3, liquidity: DEEP });
		const order = { ...onEkubo, sellAmount: "100000", amountPerCycle: "10000" };
		const { details } = await prepareDcaCreate(context("100000"), order);
		expect(details.priceImpactPercent).toBeCloseTo(5, 0);
		await expect(
			prepareDcaCreate(context("100000"), { ...order, amountPerCycle: "100000" })
		).rejects.toMatchObject({ code: ErrorCode.PRICE_IMPACT_TOO_HIGH });
	});

	it("refuses an order whose loss nobody can tell, unless the user accepts any", async () => {
		const unpriced = { ...base, buyToken: "LORDS" };
		for (const maxPriceImpact of [undefined, "99"]) {
			await expect(
				prepareDcaCreate(context(), { ...unpriced, maxPriceImpact })
			).rejects.toMatchObject({ code: ErrorCode.PRICE_UNAVAILABLE });
		}
		const { details, note } = await prepareDcaCreate(context(), {
			...unpriced,
			maxPriceImpact: "100",
		});
		expect(details.priceImpactPercent).toBeNull();
		expect(note).toMatch(/could not be checked/);
	});
});

describe("listing recurring buys", () => {
	it("reads both providers and shows token amounts", async () => {
		avnuAnswers(avnuOrder);
		ekuboAnswers([ekuboGroup()]);
		const { orders } = presentDcaOrders(await getDcaOrders(context()));
		expect(orders.find(({ provider }) => provider === "avnu")).toMatchObject({
			sellAmount: "100",
			amountSold: "30",
			amountBought: "5",
			returnable: [],
		});
		expect(orders.find(({ provider }) => provider === "ekubo")).toMatchObject({
			nftId: "42",
			status: "ACTIVE",
			sellAmount: "100",
			amountSold: "40",
			amountBought: "7",
			startDate: null,
		});
	});

	it("names a provider that fails and still lists the other", async () => {
		dca.getOrders.mockRejectedValue(new Error("503 Service Unavailable"));
		ekuboAnswers([ekuboGroup()]);
		const list = await getDcaOrders(context());
		expect(list.orders).toHaveLength(1);
		expect(list.unavailable).toEqual(["avnu"]);
	});

	it("fails when nothing could be read, instead of listing no orders", async () => {
		dca.getOrders.mockRejectedValue(new Error("503 Service Unavailable"));
		await expect(getDcaOrders(context(), { provider: "avnu" })).rejects.toMatchObject({
			code: ErrorCode.PROVIDER_UNAVAILABLE,
		});
		ekuboAnswers([], 400);
		await expect(getDcaOrders(context())).rejects.toMatchObject({
			code: ErrorCode.ALL_PROVIDERS_FAILED,
		});
	});

	it("tells a finished Ekubo order whose proceeds still wait from a closed one", async () => {
		ekuboAnswers([ekuboGroup({ endsIn: -HOUR_MS })]);
		const statuses = async () =>
			(await getDcaOrders(context(), { status: "ACTIVE" })).orders.map((o) => o.status);

		callContract.mockResolvedValue(["0x1", "0x1", "0", "7000000000000000000"]);
		expect(await statuses()).toEqual(["ENDED"]);
		callContract.mockResolvedValue(["0x1", "0x1", "0", "0"]);
		expect(await statuses()).toEqual([]);
	});
});

/** 60 open AVNU orders and 30 Ekubo NFTs, in the pages their APIs would send. */
function manyOrders() {
	const all = Array.from({ length: 60 }, (_, index) => ({
		...avnuOrder,
		id: `${String(index).padStart(8, "0")}${UUID.slice(8)}`,
	}));
	dca.getOrders.mockImplementation(({ page, size }: { page: number; size: number }) =>
		Promise.resolve({
			content: all.slice(page * size, (page + 1) * size),
			totalPages: Math.ceil(all.length / size),
		})
	);
	const groups = Array.from({ length: 30 }, (_, index) =>
		ekuboGroup({ tokenId: `0x${(index + 1).toString(16)}` })
	);
	stubEkuboApi((url) => {
		const query = new URL(url).searchParams;
		const [page, size] = [Number(query.get("page")), Number(query.get("pageSize"))];
		return Response.json({
			orders: groups.slice((page - 1) * size, page * size),
			pagination: { totalPages: Math.ceil(groups.length / size) },
		});
	});
	callContract.mockImplementation(({ calldata }: Call) => {
		const count = Number((calldata as string[])[0]);
		return Promise.resolve([
			"1",
			...Array.from({ length: count }, () => ["1", "1", "1"]).flat(),
		]);
	});
}

describe("orders on further pages", () => {
	it("are part of the portfolio", async () => {
		manyOrders();
		expect((await getOpenDcaOrders(context())).orders).toHaveLength(90);
		expect((await getPortfolio(context())).dca).toHaveLength(90);
	});

	it("can be cancelled", async () => {
		manyOrders();
		const id = `00000059${UUID.slice(8)}`;
		const { details } = await prepareDcaCancel(context(), { order: id });
		expect(details.orderId).toBe(id);
	});
});

describe("an API that misbehaves", () => {
	const hangs = () => Promise.withResolvers<never>().promise;

	it("does not hold up a list or the portfolio when AVNU never answers", async () => {
		deadline.passes = true;
		dca.getOrders.mockImplementation(hangs);
		ekuboAnswers([ekuboGroup()]);
		for (const list of [await getDcaOrders(context()), await getOpenDcaOrders(context())]) {
			expect(list.orders).toHaveLength(1);
			expect(list.unavailable).toEqual(["avnu"]);
		}
	});

	it.each([
		["preview", "previewCycle", () => previewDca(context(), base)],
		["quote for an order", "previewCycle", () => prepareDcaCreate(context(), base)],
		["order", "prepareCreate", () => prepareDcaCreate(context(), base)],
		["cancellation", "getOrders", () => prepareDcaCancel(context(), { order: UUID })],
	] as const)("gives up on a %s when AVNU never answers", async (_name, request, run) => {
		// The other requests are answered in time, so only the one that hangs can fail.
		dca[request].mockImplementation(() => {
			deadline.passes = true;
			return hangs();
		});
		await expect(run()).rejects.toMatchObject({
			code: ErrorCode.PROVIDER_UNAVAILABLE,
			message: "AVNU did not answer within 10s.",
		});
	});

	it("does not request as many pages as an API claims to have", async () => {
		avnuAnswers(avnuOrder);
		stubEkuboApi(() => Response.json({ orders: [], pagination: { totalPages: 1000 } }));
		const { orders, unavailable } = await getOpenDcaOrders(context());
		expect(orders).toHaveLength(1);
		expect(unavailable).toEqual(["ekubo"]);
		await expect(prepareDcaCancel(context(), { order: "42" })).rejects.toThrow(
			/reports 1000 pages/
		);
	});
});

describe("cancelling a recurring buy", () => {
	it.each([
		["belongs to someone else", { owner: "0xbad" }],
		["is not an AVNU order", { classHash: "0xbad" }],
	])("refuses when the contract AVNU names %s", async (_name, wrong) => {
		avnuAnswers(avnuOrder);
		Object.assign(orderContract, wrong);
		await expect(prepareDcaCancel(context(), { order: UUID })).rejects.toMatchObject({
			code: ErrorCode.UNSAFE_TRANSACTION,
		});
	});

	it.each([
		["the UUID", UUID],
		["the start of the UUID", UUID.slice(0, 13)],
		["the order address, padded or not", "0xABC"],
	])("finds an AVNU order by %s", async (_name, query) => {
		avnuAnswers(avnuOrder);
		const { details, builder } = await prepareDcaCancel(context(), { order: query });
		expect(await builder.calls()).toEqual([
			{
				contractAddress: USDC.address,
				entrypoint: "approve",
				calldata: [ORDER_CONTRACT, "0", "0"],
			},
			{ contractAddress: ORDER_CONTRACT, entrypoint: "close_order", calldata: [] },
		]);
		expect(details).toMatchObject({ orderId: UUID, unsold: "70 USDC" });
	});

	it("finds an Ekubo order by its NFT and guarantees what it has bought", async () => {
		ekuboAnswers([ekuboGroup()]);
		const operation = await prepareDcaCancel(context(), { order: "42" });
		expect(operation.receives?.map(({ amount }) => amount.toUnit())).toEqual(["7"]);
		expect(operation.details.returned).toEqual(["60 USDC", "7 STRK"]);
	});

	it("refuses orders that are not among the account's open ones", async () => {
		avnuAnswers({ ...avnuOrder, status: "CLOSED" });
		await expect(prepareDcaCancel(context(), { order: UUID })).rejects.toMatchObject({
			code: ErrorCode.DCA_FAILED,
		});
		// Every Ekubo order shares this address, so it names none of them.
		ekuboAnswers([ekuboGroup()]);
		await expect(
			prepareDcaCancel(context(), { order: positions, provider: "ekubo" })
		).rejects.toMatchObject({ code: ErrorCode.DCA_FAILED });
		expect(dca.prepareCancel).not.toHaveBeenCalled();
	});

	it("asks for the full ID when one NFT holds several open orders", async () => {
		const group = ekuboGroup();
		ekuboAnswers([{ ...group, orders: [group.orders[0], group.orders[0]] }]);
		callContract.mockResolvedValue(["0x2", "0x1", "1", "1", "0x1", "1", "1"]);
		await expect(prepareDcaCancel(context(), { order: "42" })).rejects.toThrow(
			/matches 2 open orders/
		);
	});
});
