import { hash } from "starknet";
import {
	Amount,
	AvnuSwapProvider,
	ChainId,
	EkuboSwapProvider,
	Erc20,
	fromAddress,
	mainnetTokens,
	TxBuilder,
	type Call,
	type Token,
	type WalletInterface,
} from "starkzap";
import { vi } from "vitest";
import type { WalletContext } from "../wallet/context.js";
import type { SwapProviderId } from "./providers.js";

/** For tests: the APIs behind a swap, answering in their real formats, and a wallet. */

export const ACCOUNT = fromAddress("0xacc0");
export const AVNU_EXCHANGE = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";

/** Market prices in USD. They never change: StarkFi remembers prices for a minute. */
const PRICES: Record<string, number> = {
	USDC: 1,
	"USDC.e": 1,
	STRK: 0.05,
	ETH: 2000,
	WBTC: 50_000,
	AAVE: 0.002,
};
/** What a token costs elsewhere, where hardly anyone trades it on Starknet. */
const ELSEWHERE: Record<string, number> = { AAVE: 90 };
/** Traded at this price, but unknown to the price API. */
const UNPRICED: Record<string, number> = { LORDS: 0.01 };

interface ApiCall {
	contractAddress: string;
	entrypoint: string;
	calldata: string[];
}

export interface Market {
	/** What each provider returns for a dollar, or how it fails. Fibrous' fee comes off on top. */
	returns: Record<SwapProviderId, number | "no route" | "down" | "silent">;
	/** Share of its value that a token loses when it is sold, because its market is thin. */
	losses: Record<string, number>;
	/** Requests to a provider that fail before the connection holds. */
	drops: Partial<Record<SwapProviderId, number>>;
	/** Pools in each part of Fibrous' route. */
	fibrousRoute: number[];
	/** Providers whose routes fail on chain, whatever they quote. */
	broken: SwapProviderId[];
	/** Share by which each purchase in a transaction makes the next one of that token worse. */
	wear: number;
	/** Changes what an API sends, as a faulty or compromised one could. */
	tamper: {
		fibrous?: (calldata: (string | number)[]) => (string | number)[];
		avnu?: (calls: ApiCall[]) => ApiCall[];
	};
	/** Everything that was asked, as "<url> <body>". */
	requests: string[];
	/** Runs the calls of a transaction like a node: returns what it moved, or why it reverted. */
	run: (calls: Call[]) => { moved: Movement[] } | { revert: string };
	/** Network fee of a transaction, in STRK base units. */
	networkFee: (calls: Call[]) => bigint;
	/** How many transactions were simulated. */
	simulations: number;
}

interface Movement {
	token: string;
	/** Positive when the account receives. */
	amount: bigint;
}

const byAddress = (address: string): Token => {
	const token = Object.values(mainnetTokens).find((t) => BigInt(t.address) === BigInt(address));
	if (!token) throw new Error(`no token at ${address}`);
	return token;
};
const hex = (value: bigint): string => `0x${value.toString(16)}`;

/** What `amount` of one token is worth in another, in base units, times `rate`. */
export function atMarket(sold: Token, amount: bigint, bought: Token, rate = 1): bigint {
	const price = ({ symbol }: Token) => (PRICES[symbol] ?? UNPRICED[symbol])!;
	const units = (Number(amount) / 10 ** sold.decimals) * (price(sold) / price(bought)) * rate;
	return Amount.parse(units.toFixed(Math.min(bought.decimals, 8)), bought).toBase();
}

/** The market of the test that is running. Accounts trade on it. */
let current: Market;

export function stubMarket(overrides: Partial<Market> = {}): Market {
	const market: Market = {
		returns: { fibrous: 1, avnu: 1, ekubo: 1 },
		losses: {},
		drops: {},
		fibrousRoute: [1],
		broken: [],
		wear: 0,
		tamper: {},
		requests: [],
		run,
		networkFee: () => 1n,
		simulations: 0,
		...overrides,
	};
	current = market;
	const avnuQuotes = new Map<
		string,
		{ sold: Token; amount: bigint; bought: Token; out: bigint }
	>();
	const trade = (sold: Token, amount: bigint, bought: Token, rate: number) =>
		atMarket(sold, amount, bought, rate * (1 - (market.losses[sold.symbol] ?? 0)));

	const answer = async (url: URL, body: string): Promise<Response> => {
		if (url.host === "starknet.impulse.avnu.fi") {
			const { tokens } = JSON.parse(body) as { tokens: string[] };
			return Response.json(
				tokens.map((address) => {
					const { symbol } = byAddress(address);
					const market = (usd?: number) => (usd === undefined ? null : { usd });
					return {
						address,
						starknetMarket: market(PRICES[symbol]),
						globalMarket: market(ELSEWHERE[symbol]),
					};
				})
			);
		}

		const provider = url.host.includes("fibrous")
			? "fibrous"
			: url.host.includes("ekubo")
				? "ekubo"
				: "avnu";
		const rate = market.returns[provider];
		if (rate === "silent") return Promise.withResolvers<Response>().promise;
		const drops = market.drops[provider] ?? 0;
		market.drops[provider] = drops - 1;
		if (rate === "down" || drops > 0) throw new TypeError("fetch failed");

		if (provider === "fibrous") {
			if (rate === "no route") return new Response("Internal server error", { status: 500 });
			return fibrous(url, rate);
		}
		if (provider === "ekubo") {
			if (rate === "no route") {
				return Response.json({ error: "Insufficient liquidity" }, { status: 404 });
			}
			return ekubo(url, rate);
		}
		if (url.pathname.endsWith("/build")) return avnuBuild(body);
		return rate === "no route" ? Response.json([]) : avnuQuote(url, rate);
	};

	function run(calls: Call[]): ReturnType<Market["run"]> {
		market.simulations++;
		const moved: Movement[] = [];
		const purchases = new Map<string, number>();
		let sent: { token: string; amount: bigint } | undefined;

		for (const { contractAddress, entrypoint, calldata } of calls) {
			const args = calldata as string[];
			const at = (index: number) => BigInt(args[index]!);
			const swap =
				entrypoint === "swap" && args.length > 7 && BigInt(args[6]!) === BigInt(ACCOUNT)
					? { by: "fibrous", sold: args[0]!, amount: at(2), bought: args[1]!, min: at(4) }
					: entrypoint === "multi_route_swap"
						? {
								by: "avnu",
								sold: args[0]!,
								amount: at(1),
								bought: args[3]!,
								min: at(6),
							}
						: entrypoint === "clear_minimum" && sent
							? {
									by: "ekubo",
									sold: sent.token,
									amount: sent.amount,
									bought: args[0]!,
									min: at(1),
								}
							: null;
			if (entrypoint === "transfer") sent = { token: contractAddress, amount: at(1) };
			if (!swap) continue;

			const provider = swap.by as SwapProviderId;
			if (market.broken.includes(provider)) return { revert: "'NOT_INITIALIZED'" };
			const bought = byAddress(swap.bought);
			const earlier = purchases.get(bought.symbol) ?? 0;
			purchases.set(bought.symbol, earlier + 1);
			const pools = market.fibrousRoute.reduce((sum, count) => sum + count, 0);
			const fee = provider === "fibrous" ? (pools === 1 ? 0.0002 : 0.0015) : 0;
			const rate =
				Number(market.returns[provider]) * (1 - fee) * (1 - market.wear) ** earlier;
			const out = trade(byAddress(swap.sold), swap.amount, bought, rate);
			if (out < swap.min) return { revert: "'Min.received amount not reached'" };
			moved.push(
				{ token: swap.sold, amount: -swap.amount },
				{ token: bought.address, amount: out }
			);
		}
		return { moved };
	}

	function fibrous(url: URL, rate: number): Response {
		const query = Object.fromEntries(url.searchParams) as Record<string, string>;
		const [sold, bought] = [
			byAddress(query.tokenInAddress!),
			byAddress(query.tokenOutAddress!),
		];
		const amount = BigInt(query.amount!);
		const out = trade(sold, amount, bought, rate);
		const route = {
			outputAmount: out.toString(),
			route: market.fibrousRoute.map((pools) => ({
				swaps: Array.from({ length: pools }, () => [{ poolName: "Ekubo" }]),
			})),
		};
		if (url.pathname.endsWith("/route")) return Response.json(route);

		// Like the real API: the minimum ignores the router's fee, and formats are mixed.
		const bps = BigInt(Math.round(Number(query.slippage) * 100));
		const calldata = [
			sold.address,
			bought.address,
			amount.toString(),
			"0x00",
			(out - (out * bps) / 10_000n).toString(),
			"0x00",
			query.destination ?? "0x0",
			market.fibrousRoute.reduce((sum, pools) => sum + pools, 0),
			"0x7",
		];
		return Response.json({ route, calldata: market.tamper.fibrous?.(calldata) ?? calldata });
	}

	function avnuQuote(url: URL, rate: number): Response {
		const query = Object.fromEntries(url.searchParams) as Record<string, string>;
		const sold = byAddress(query.sellTokenAddress!);
		const bought = byAddress(query.buyTokenAddress!);
		const amount = BigInt(query.sellAmount!);
		const out = trade(sold, amount, bought, rate);
		const quoteId = `quote-${avnuQuotes.size}`;
		avnuQuotes.set(quoteId, { sold, amount, bought, out });
		return Response.json([
			{
				quoteId,
				sellTokenAddress: sold.address,
				sellAmount: hex(amount),
				sellAmountInUsd: 1,
				buyTokenAddress: bought.address,
				buyAmount: hex(out),
				buyAmountInUsd: 1,
				fee: {
					feeToken: bought.address,
					avnuFees: "0x0",
					avnuFeesInUsd: 0,
					avnuFeesBps: "0xa",
					integratorFees: "0x0",
					integratorFeesInUsd: 0,
					integratorFeesBps: "0x0",
				},
				chainId: "0x534e5f4d41494e",
				routes: [],
				gasFees: "0x0",
				priceImpact: 66.05,
			},
		]);
	}

	function avnuBuild(body: string): Response {
		const { quoteId, takerAddress, slippage } = JSON.parse(body) as {
			quoteId: string;
			takerAddress: string;
			slippage: number;
		};
		const { sold, amount, bought, out } = avnuQuotes.get(quoteId)!;
		const min = (out * (10_000n - BigInt(Math.round(slippage * 10_000)))) / 10_000n;
		const calls: ApiCall[] = [
			{
				contractAddress: sold.address,
				entrypoint: "approve",
				calldata: [AVNU_EXCHANGE, hex(amount), "0x0"],
			},
			{
				contractAddress: AVNU_EXCHANGE,
				entrypoint: "multi_route_swap",
				calldata: [
					...[sold.address, hex(amount), "0x0"],
					...[bought.address, hex(out), "0x0", hex(min), "0x0"],
					...[takerAddress, "0x0", "0x0", "0x0"],
				],
			},
		];
		return Response.json({
			chainId: "0x534e5f4d41494e",
			calls: market.tamper.avnu?.(calls) ?? calls,
		});
	}

	function ekubo(url: URL, rate: number): Response {
		const [, , amount = "", sold = "", bought = ""] = url.pathname.split("/");
		const out = trade(byAddress(sold), BigInt(amount), byAddress(bought), rate).toString();
		return Response.json({
			total_calculated: out,
			price_impact: 0.0006,
			splits: [
				{
					amount_specified: amount,
					amount_calculated: out,
					route: [
						{
							pool_key: {
								token0: sold,
								token1: bought,
								fee: "0x1",
								tick_spacing: 1,
								extension: "0x0",
							},
							sqrt_ratio_limit: "0x1",
							skip_ahead: 0,
						},
					],
				},
			],
		});
	}

	vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
		const body = typeof init?.body === "string" ? init.body : "";
		market.requests.push(`${String(input)} ${body}`.trim());
		return answer(new URL(input), body);
	});
	return market;
}

const TRANSFER = hash.getSelectorFromName("Transfer");

/** What a node answers when it is asked to simulate a transaction. */
function simulate(market: Market, calls: Call[]) {
	const result = market.run(calls);
	return {
		simulated_transactions: [
			{
				transaction_trace: {
					execute_invocation:
						"revert" in result
							? { revert_reason: `(${result.revert})` }
							: {
									contract_address: ACCOUNT,
									calls: result.moved.map(({ token, amount }) => ({
										contract_address: token,
										events: [
											{
												keys: [
													TRANSFER,
													amount < 0n ? ACCOUNT : "0x1",
													amount < 0n ? "0x1" : ACCOUNT,
												],
												data: [hex(amount < 0n ? -amount : amount), "0x0"],
											},
										],
									})),
								},
				},
				overall_fee: market.networkFee(calls),
			},
		],
	};
}

/**
 * A wallet that holds the given amounts. A balance of null cannot be read. Transactions
 * are simulated on `market`; without one the account is not deployed.
 */
export function fakeContext(
	balances: Record<string, string | null> = {},
	overrides: Partial<WalletContext> = {}
): WalletContext {
	const fetcher: typeof fetch = (input, init) => fetch(input, init);
	const providers = { avnu: new AvnuSwapProvider(), ekubo: new EkuboSwapProvider({ fetcher }) };
	const wallet = {
		address: ACCOUNT,
		isDeployed: () => Promise.resolve(true),
		getAccount: () => ({
			simulateTransaction: ([{ payload }]: [{ payload: Call[] }]) =>
				Promise.resolve(simulate(current, payload)),
		}),
		tx: () => new TxBuilder(wallet as unknown as WalletInterface),
		erc20: (token: Token) => new Erc20(token, {} as never),
		getSwapProvider: (id: keyof typeof providers) => providers[id],
		balanceOf: (token: Token) => {
			const balance = balances[token.symbol];
			return balance === null
				? Promise.reject(new Error("contract error"))
				: Promise.resolve(Amount.parse(balance ?? "0", token));
		},
	};
	return {
		network: "mainnet",
		chainId: ChainId.MAINNET,
		fees: { mode: "gasless", token: "STRK" },
		wallet,
		...overrides,
	} as unknown as WalletContext;
}
