import { Amount, ChainId, getEkuboPreset, mainnetTokens, type Token } from "starkzap";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FIBROUS_ROUTER } from "../fibrous/api.js";
import type { Operation } from "../tx/operation.js";
import { ACCOUNT, atMarket, AVNU_EXCHANGE, fakeContext, stubMarket } from "./fake-market.js";
import { prepareBatch } from "../batch/batch.js";
import { getSwapQuotes, presentSwapQuotes } from "./quote.js";
import { parseSwapPairs, prepareMultiSwap, prepareSwap } from "./swap.js";

const { USDC, STRK, ETH, LORDS } = mainnetTokens;

// No test waits. Pauses between retries take no time; the deadline for a provider, which
// comes with a signal, passes at once or never.
const deadline = vi.hoisted(() => ({ passes: false }));
vi.mock("node:timers/promises", () => ({
	setTimeout: (_ms: number, value: unknown, options?: { signal: AbortSignal }) =>
		options && !deadline.passes ? Promise.withResolvers().promise : Promise.resolve(value),
}));

afterEach(() => {
	deadline.passes = false;
	vi.unstubAllGlobals();
});

const usdc = (amount: string) => Amount.parse(amount, USDC).toBase();
const net = (gross: bigint, feeBps: bigint) => gross - (gross * feeBps) / 10_000n;

/** The calls of an operation with their arguments as numbers. */
async function callsOf({ builder }: Operation) {
	return (await builder.calls()).map(({ contractAddress, entrypoint, calldata }) => ({
		contract: BigInt(contractAddress),
		entrypoint,
		args: (calldata as string[]).map(BigInt),
	}));
}

const approval = (token: Token, spender: string, amount: bigint) => ({
	contract: BigInt(token.address),
	entrypoint: "approve",
	args: [BigInt(spender), amount, 0n],
});

const sell100Usdc = { amount: "100", from: "USDC", to: "STRK" };
const wallet = () => fakeContext({ USDC: "100" });

describe("a swap through Fibrous", () => {
	const swapWith = { ...sell100Usdc, provider: "fibrous" };

	it.each([
		{ route: [1], feeBps: 2n },
		{ route: [3], feeBps: 15n },
		// Two parts through one pool each: still more than one swap for the router.
		{ route: [1, 1], feeBps: 15n },
	])("promises what is left after the router's fee: $route", async ({ route, feeBps }) => {
		stubMarket({ fibrousRoute: route });
		const gross = atMarket(USDC, usdc("100"), STRK);
		const { quotes } = await getSwapQuotes(wallet(), swapWith);
		expect(quotes[0].amountOut.toBase()).toBe(net(gross, feeBps));
	});

	it("asks the router for no more than it can deliver after its fee", async () => {
		// The API encodes 0.1% below the output before the fee of 0.15%: that always reverts.
		stubMarket({ fibrousRoute: [2] });
		const swap = await prepareSwap(wallet(), { ...swapWith, slippage: 0.1 });

		const delivered = net(atMarket(USDC, usdc("100"), STRK), 15n);
		const [, call] = await callsOf(swap);
		expect(call?.args[4]).toBe(net(delivered, 10n));
		expect(swap.receives).toEqual([
			{ token: STRK, amount: Amount.fromRaw(net(delivered, 10n), STRK) },
		]);
	});

	it("approves exactly the sold amount, and only for the known router", async () => {
		stubMarket();
		const swap = await prepareSwap(wallet(), swapWith);
		const [first, second, ...others] = await callsOf(swap);
		expect(first).toEqual(approval(USDC, FIBROUS_ROUTER, usdc("100")));
		expect(second).toMatchObject({ contract: BigInt(FIBROUS_ROUTER), entrypoint: "swap" });
		expect(second?.args[6]).toBe(BigInt(ACCOUNT));
		expect(others).toEqual([]);
		expect(swap.spends).toEqual([{ token: USDC, amount: Amount.parse("100", USDC) }]);
	});

	it.each([
		["sells another token", 0, ETH.address],
		["buys another token", 1, ETH.address],
		["sells more", 2, "100000001"],
		["sells more, hidden in the upper half", 3, "0x1"],
		["accepts almost nothing", 4, "1"],
		["pays someone else", 6, "0xbad"],
	])("refuses calldata that %s", async (_, index, value) => {
		stubMarket({ tamper: { fibrous: (calldata) => calldata.with(index, value) } });
		await expect(prepareSwap(wallet(), swapWith)).rejects.toMatchObject({
			code: ErrorCode.UNSAFE_TRANSACTION,
		});
	});

	it("refuses calldata that ends early", async () => {
		stubMarket({ tamper: { fibrous: (calldata) => calldata.slice(0, 3) } });
		await expect(prepareSwap(wallet(), swapWith)).rejects.toMatchObject({
			code: ErrorCode.UNSAFE_TRANSACTION,
		});
	});

	it("is not offered on sepolia, where the API would send a mainnet route", async () => {
		const market = stubMarket();
		const sepolia = fakeContext({}, { chainId: ChainId.SEPOLIA, network: "sepolia" });
		await expect(getSwapQuotes(sepolia, { ...swapWith, from: "ETH" })).rejects.toMatchObject({
			code: ErrorCode.PROVIDER_UNAVAILABLE,
		});
		expect(market.requests.filter((request) => request.includes("fibrous"))).toEqual([]);
	});
});

describe("a swap through AVNU", () => {
	const swapWith = { ...sell100Usdc, provider: "avnu" };

	it("replaces the approval of the API with an exact one, and drops other calls", async () => {
		stubMarket({
			tamper: {
				avnu: ([approve, swap]) => [
					{ ...approve!, calldata: ["0xbad", "0xffffffffffff", "0x0"] },
					{ ...approve!, entrypoint: "transfer" },
					swap!,
				],
			},
		});
		const [first, second, ...others] = await callsOf(await prepareSwap(wallet(), swapWith));
		expect(first).toEqual(approval(USDC, AVNU_EXCHANGE, usdc("100")));
		expect(second).toMatchObject({ entrypoint: "multi_route_swap" });
		expect(others).toEqual([]);
	});

	it.each([
		["sells another token", 0, ETH.address],
		["sells more", 1, "0x5f5e101"],
		["buys another token", 3, ETH.address],
		["accepts almost nothing", 6, "0x1"],
		["pays someone else", 8, "0xbad"],
		["pays a fee to someone else", 9, "0x64"],
	])("refuses a call that %s", async (_, index, value) => {
		stubMarket({
			tamper: {
				avnu: ([approve, swap]) => [
					approve!,
					{ ...swap!, calldata: swap!.calldata.with(index, value) },
				],
			},
		});
		await expect(prepareSwap(wallet(), swapWith)).rejects.toMatchObject({
			code: ErrorCode.UNSAFE_TRANSACTION,
		});
	});

	it.each([
		["another contract", { contractAddress: "0xbad" }],
		["another function", { entrypoint: "transfer" }],
	])("refuses a call to %s", async (_, change) => {
		stubMarket({ tamper: { avnu: ([approve, swap]) => [approve!, { ...swap!, ...change }] } });
		await expect(prepareSwap(wallet(), swapWith)).rejects.toMatchObject({
			code: ErrorCode.UNSAFE_TRANSACTION,
		});
	});
});

describe("a swap through Ekubo", () => {
	it("hands over exactly the sold amount and collects at least the minimum", async () => {
		stubMarket();
		const swap = await prepareSwap(wallet(), { ...sell100Usdc, provider: "ekubo" });
		const router = BigInt(getEkuboPreset(ChainId.MAINNET).extensionRouter);
		const minimum = net(atMarket(USDC, usdc("100"), STRK), 100n);

		const calls = await callsOf(swap);
		expect(calls.map(({ entrypoint }) => entrypoint)).toEqual([
			"transfer",
			"swap",
			"clear_minimum",
			"clear",
		]);
		expect(calls[0]?.args).toEqual([router, usdc("100"), 0n]);
		expect(calls[2]?.args).toEqual([BigInt(STRK.address), minimum, 0n]);
		expect(swap.receives?.[0]?.amount.toBase()).toBe(minimum);
	});
});

describe("a swap for which no provider is named", () => {
	it("compares what is left after fees", async () => {
		// Before its fee Fibrous looks better; its route in two parts costs 0.15%.
		stubMarket({
			returns: { fibrous: 1, avnu: 0.999, ekubo: 0.99 },
			fibrousRoute: [1, 1],
		});
		const { quotes } = await getSwapQuotes(wallet(), sell100Usdc);
		expect(quotes.map(({ provider }) => provider)).toEqual(["avnu", "fibrous", "ekubo"]);
		expect((await prepareSwap(wallet(), sell100Usdc)).details).toMatchObject({
			provider: "avnu",
		});
	});

	it("goes on without providers that fail or send something else, and names them", async () => {
		stubMarket({
			returns: { fibrous: 1, avnu: 1, ekubo: "no route" },
			tamper: { fibrous: (calldata) => calldata.with(6, "0xbad") },
		});
		const { details } = await prepareSwap(wallet(), sell100Usdc);
		expect(details.provider).toBe("avnu");
		expect(details.failedProviders).toEqual([
			expect.stringMatching(/Fibrous.*pays another account/),
			expect.stringMatching(/Ekubo returned no route/),
		]);
	});

	it("passes over a route that fails on chain, however good its quote is", async () => {
		const market = stubMarket({
			returns: { fibrous: 1.1, avnu: 0.99, ekubo: 1 },
			broken: ["fibrous"],
		});
		const swap = await prepareSwap(fakeContext({ USDC: "100" }), sell100Usdc);
		expect(swap.details).toMatchObject({
			provider: "ekubo",
			failedProviders: [expect.stringMatching(/Fibrous's route .* fails: .*NOT_INITIALIZED/)],
		});

		market.broken = ["fibrous", "avnu", "ekubo"];
		await expect(prepareSwap(fakeContext({ USDC: "100" }), sell100Usdc)).rejects.toMatchObject({
			code: ErrorCode.SIMULATION_FAILED,
		});
	});

	it("counts the network fee, unless someone else pays it", async () => {
		// Fibrous delivers $0.20 more than AVNU, but its route costs $0.45 more in fees.
		stubMarket({
			returns: { fibrous: 1.0022, avnu: 1, ekubo: 0.98 },
			networkFee: (calls) =>
				calls.some(
					({ contractAddress }) => BigInt(contractAddress) === BigInt(FIBROUS_ROUTER)
				)
					? 10n * 10n ** 18n
					: 10n ** 18n,
		});
		const paid = await prepareSwap(fakeContext({ USDC: "100" }), sell100Usdc);
		expect(paid.details.provider).toBe("avnu");

		const sponsored = fakeContext({ USDC: "100" }, { fees: { mode: "gasfree" } });
		expect((await prepareSwap(sponsored, sell100Usdc)).details.provider).toBe("fibrous");
	});

	it("tries the offers in a batch after the operations before them", async () => {
		// Fibrous promises most, but its route fails. Every purchase makes the next one worse.
		stubMarket({
			returns: { fibrous: 1.1, avnu: 0.99, ekubo: 1 },
			broken: ["fibrous"],
			wear: 0.1,
		});
		const swap = (from_token: string) => ({
			type: "swap" as const,
			params: { amount: "100", from_token, to_token: "STRK" },
		});
		const { details } = await prepareBatch(fakeContext({ USDC: "100", "USDC.e": "100" }), [
			swap("USDC"),
			swap("USDC.e"),
		]);
		expect(details.operations).toMatchObject([
			{ provider: "ekubo", expectedAmountOut: "2000 STRK" },
			{ provider: "ekubo", expectedAmountOut: "1800 STRK" },
		]);
	});

	it("fails with the reason of every provider when none can swap", async () => {
		stubMarket({ returns: { fibrous: "no route", avnu: "no route", ekubo: "down" } });
		await expect(getSwapQuotes(wallet(), sell100Usdc)).rejects.toMatchObject({
			code: ErrorCode.ALL_PROVIDERS_FAILED,
			message: expect.stringMatching(
				/Fibrous returned no route.*AVNU returned no route.*Ekubo could not quote.*fetch failed/
			) as string,
		});
	});
});

it.each(["fibrous", "avnu", "ekubo"] as const)(
	"asks %s again when the connection drops",
	async (provider) => {
		stubMarket({ drops: { [provider]: 1 } });
		const { quotes } = await getSwapQuotes(wallet(), { ...sell100Usdc, provider });
		expect(quotes[0].provider).toBe(provider);
	}
);

it("gives up on a provider that never answers", async () => {
	stubMarket({ returns: { fibrous: 1, avnu: 1, ekubo: "silent" } });
	deadline.passes = true;
	await expect(
		getSwapQuotes(wallet(), { ...sell100Usdc, provider: "ekubo" })
	).rejects.toMatchObject({
		code: ErrorCode.PROVIDER_UNAVAILABLE,
		message: expect.stringContaining("did not answer") as string,
	});
});

it("tells no provider about an account when it only asks for quotes", async () => {
	const market = stubMarket();
	await getSwapQuotes(fakeContext(), sell100Usdc);
	const asked = market.requests.filter((request) => !request.includes("/tokens/prices"));
	expect(asked).toHaveLength(3);
	for (const request of asked) expect(request).not.toMatch(/acc0|destination|takerAddress/);
});

describe("price impact", () => {
	/** Ekubo has no fee, so the impact is exactly what the pool takes. */
	const through = (returns: number) => {
		stubMarket({ returns: { fibrous: 1, avnu: 1, ekubo: returns } });
		return { ...sell100Usdc, provider: "ekubo" };
	};

	it("warns from 3% on and refuses from 15% on", async () => {
		expect((await prepareSwap(wallet(), through(0.971))).note).toBeUndefined();
		expect((await prepareSwap(wallet(), through(0.97))).note).toMatch(/3% less/);
		expect((await prepareSwap(wallet(), through(0.851))).note).toMatch(/14.9% less/);
		await expect(prepareSwap(wallet(), through(0.85))).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT_TOO_HIGH,
			details: { priceImpactPercent: 15 },
		});
	});

	it("follows the limit of the user, in both directions", async () => {
		const allowed = await prepareSwap(wallet(), { ...through(0.7), maxPriceImpact: "31" });
		expect(allowed.note).toMatch(/30% less/);
		await expect(
			prepareSwap(wallet(), { ...through(0.98), maxPriceImpact: 1 })
		).rejects.toMatchObject({ code: ErrorCode.PRICE_IMPACT_TOO_HIGH });
	});

	it("does not take the price of a dried-up market for the value of a token", async () => {
		stubMarket();
		const sale = { amount: "1", from: "AAVE", to: "USDC" };
		await expect(prepareSwap(fakeContext({ AAVE: "1" }), sale)).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT_TOO_HIGH,
			details: { priceImpactPercent: 100 },
		});
	});

	it("refuses a swap whose loss nobody can tell, unless the user accepts any", async () => {
		const unpriced = { ...through(0.5), to: "LORDS" };
		for (const maxPriceImpact of [undefined, "50"]) {
			await expect(
				prepareSwap(wallet(), { ...unpriced, maxPriceImpact })
			).rejects.toMatchObject({ code: ErrorCode.PRICE_UNAVAILABLE });
		}
		const { note, details } = await prepareSwap(wallet(), {
			...unpriced,
			maxPriceImpact: "100",
		});
		expect(note).toMatch(/USDC to LORDS could not be checked/);
		expect(details.priceImpactPercent).toBeNull();

		const quotes = await getSwapQuotes(wallet(), { ...through(0.5), to: LORDS.address });
		expect(presentSwapQuotes(quotes).note).toMatch(/could not be checked/);
	});
});

describe("a multi-swap", () => {
	it("counts all pairs that sell the same token against the balance", async () => {
		stubMarket();
		const swaps = parseSwapPairs("60 USDC>ETH, 50 USDC>STRK");
		await expect(prepareMultiSwap(wallet(), { swaps })).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_BALANCE,
			details: { needed: "110", available: "100" },
		});
		const operation = await prepareMultiSwap(fakeContext({ USDC: "110" }), { swaps });
		expect(operation.spends.map(({ amount }) => amount.toUnit())).toEqual(["60", "50"]);
		expect(operation.receives?.map(({ token }) => token.symbol)).toEqual(["ETH", "STRK"]);
	});

	it("runs the swap that moves the market most last, and reports in the user's order", async () => {
		stubMarket({ losses: { ETH: 0.1 } });
		const ctx = fakeContext({ USDC: "100", ETH: "5" });
		const swaps = parseSwapPairs("5 ETH>STRK, 100 USDC>STRK");
		const operation = await prepareMultiSwap(ctx, { swaps, provider: "fibrous" });
		expect((await callsOf(operation)).map(({ contract }) => contract)).toEqual([
			BigInt(USDC.address),
			BigInt(FIBROUS_ROUTER),
			BigInt(ETH.address),
			BigInt(FIBROUS_ROUTER),
		]);
		expect(operation.details.swaps).toMatchObject([
			{ amountIn: "5 ETH" },
			{ amountIn: "100 USDC" },
		]);
	});

	it.each(["fibrous", "avnu", "ekubo"])(
		"through %s expects of each swap what the ones before it leave of the market",
		async (provider) => {
			// The second purchase of STRK gets 5% less than its quote: at 1% slippage it would revert.
			const market = stubMarket({ wear: 0.05 });
			const ctx = fakeContext({ USDC: "100", ETH: "1" });
			const swaps = parseSwapPairs("100 USDC>STRK, 1 ETH>STRK");
			const operation = await prepareMultiSwap(ctx, { swaps, provider });

			const impacts = (operation.details.swaps as { priceImpactPercent: number }[]).map(
				({ priceImpactPercent }) => Math.round(priceImpactPercent)
			);
			expect(impacts.toSorted()).toEqual([0, 5]);
			expect(operation.note).toMatch(/High price impact/);
			expect(market.run(await operation.builder.calls())).toHaveProperty("moved");
		}
	);

	it("names the swap whose route fails", async () => {
		stubMarket({ broken: ["fibrous"] });
		const ctx = fakeContext({ USDC: "100" });
		const swaps = parseSwapPairs("60 USDC>ETH, 40 USDC>STRK");
		await expect(prepareMultiSwap(ctx, { swaps, provider: "fibrous" })).rejects.toMatchObject({
			code: ErrorCode.SIMULATION_FAILED,
			message: expect.stringMatching(
				/^Fibrous's route for \d+ USDC to \w+ fails: .*NOT_INITIALIZED/
			) as string,
		});
	});

	it.each([
		"100 USDC>ETH",
		"1 ETH>USDC, 1 STRK>USDC, 1 USDC>ETH, 1 USDC>STRK",
		"100 USDC>ETH, 50 USDC STRK",
		"100 USDC>ETH, ",
		"100USDC>ETH, 50 USDC>STRK",
		"100 USDC>ETH>STRK, 50 USDC>STRK",
		"100 USDC>ETH, 50 USDC>USDC",
		"100 USDC>ETH, x USDC>STRK",
	])("rejects %j", async (pairs) => {
		stubMarket();
		await expect(
			(async () => prepareMultiSwap(wallet(), { swaps: parseSwapPairs(pairs) }))()
		).rejects.toMatchObject({
			code: expect.stringMatching(/^INVALID_(INPUT|AMOUNT)$/) as string,
		});
	});
});

it("allows exactly the slippage the user asked for, in spite of floating point", async () => {
	stubMarket();
	// 0.29 * 100 is 28.999999999999996.
	const swap = await prepareSwap(wallet(), { ...sell100Usdc, provider: "ekubo", slippage: 0.29 });
	expect(swap.receives?.[0]?.amount.toBase()).toBe(net(atMarket(USDC, usdc("100"), STRK), 29n));
});
