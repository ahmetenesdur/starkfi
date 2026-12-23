import type { Address, Token } from "starkzap";
import { usdValue } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import {
	getConfidentialBalance,
	presentConfidentialBalance,
} from "../confidential/confidential.js";
import { hasTongoKey } from "../confidential/key.js";
import { getOpenDcaOrders, presentDcaOrder } from "../dca/orders.js";
import { getLstPositions, listLsts } from "../lst/lst.js";
import { presentLstPosition, presentLstWithdrawal } from "../lst/present.js";
import { getLstWithdrawals } from "../lst/withdrawals.js";
import { getUsdPrices } from "../price/price.js";
import { getStakePositions } from "../staking/positions.js";
import { presentStakePosition } from "../staking/present.js";
import { getBalances } from "../tokens/balances.js";
import { listTokens } from "../tokens/tokens.js";
import { getTrovesPositions } from "../troves/positions.js";
import { presentTrovesPosition } from "../troves/present.js";
import type { TokenAmount } from "../tx/operation.js";
import { getLendingPositions, presentLendingPosition } from "../vesu/positions.js";
import type { WalletContext } from "../wallet/context.js";

/** One position: what it is worth, and how it is shown. */
interface Holding {
	fields: Record<string, unknown>;
	assets: TokenAmount[];
	debts?: TokenAmount[];
}

interface Section {
	holdings: Holding[];
	/** Parts of the section that could not be read. */
	unavailable?: string[];
}

/**
 * Where an account can hold value. No asset may be in two sections: liquid staking
 * tokens, for example, are wallet balances too, but are listed only under `lst`.
 */
const SECTIONS = {
	balances: async (ctx) => {
		const lsts = new Set(listLsts(ctx.chainId).map(({ lst }) => BigInt(lst.address)));
		const tokens = listTokens(ctx.chainId).filter(({ address }) => !lsts.has(BigInt(address)));
		const { amounts, unavailable } = await getBalances(ctx, tokens);
		return {
			holdings: tokens.flatMap((token) => {
				const amount = amounts.get(token.address);
				return amount && !amount.isZero()
					? [
							{
								fields: { token: token.symbol, amount: amount.toUnit() },
								assets: [{ token, amount }],
							},
						]
					: [];
			}),
			unavailable: unavailable.map(({ symbol }) => symbol),
		};
	},
	staking: async (ctx) => {
		const { positions, unavailable } = await getStakePositions(ctx);
		return {
			holdings: positions.map((position) => ({
				fields: presentStakePosition(position),
				assets: [
					{ token: position.token, amount: position.staked },
					{ token: position.token, amount: position.unpooling },
					{ token: position.rewardToken, amount: position.rewards },
				],
			})),
			unavailable,
		};
	},
	lst: async (ctx) => ({
		holdings: (await getLstPositions(ctx)).map((position) => ({
			fields: presentLstPosition(position),
			assets: [{ token: position.asset, amount: position.value }],
		})),
	}),
	lstWithdrawals: async (ctx) => ({
		holdings: (await getLstWithdrawals(ctx)).map((withdrawal) => ({
			fields: presentLstWithdrawal(withdrawal),
			assets: [{ token: withdrawal.asset, amount: withdrawal.amount }],
		})),
	}),
	troves: async (ctx) => {
		if (ctx.network !== "mainnet") return { holdings: [] };
		const { positions, unavailable } = await getTrovesPositions(ctx);
		return {
			holdings: positions.map((position) => ({
				fields: presentTrovesPosition(position),
				assets: position.amounts,
			})),
			unavailable,
		};
	},
	lending: async (ctx) => ({
		holdings: (await getLendingPositions(ctx)).map((position) => ({
			fields: presentLendingPosition(position),
			assets: position.collateral ? [position.collateral] : [],
			debts: position.debt ? [position.debt] : [],
		})),
	}),
	dca: async (ctx) => {
		const { orders, unavailable } = await getOpenDcaOrders(ctx);
		return {
			holdings: orders.map((order) => ({
				fields: presentDcaOrder(order),
				assets: order.returnable,
			})),
			unavailable,
		};
	},
	confidential: async (ctx) => {
		// Another account's confidential balance is private, and this machine's key is not theirs.
		if (!ctx.session || !hasTongoKey()) return { holdings: [] };
		if (!process.env.STARKFI_KEYSTORE_PASSWORD && !process.env.STARKFI_TONGO_KEY) {
			throw new StarkfiError(
				ErrorCode.KEYSTORE_LOCKED,
				"locked with your password; see 'starkfi conf-balance'"
			);
		}
		const balance = await getConfidentialBalance(ctx);
		if (!balance) return { holdings: [] };
		return {
			holdings: [
				{
					fields: presentConfidentialBalance(balance),
					assets: [
						{ token: balance.token, amount: balance.balance },
						{ token: balance.token, amount: balance.pending },
					],
				},
			],
		};
	},
} satisfies Record<string, (ctx: WalletContext) => Promise<Section>>;

export type SectionName = keyof typeof SECTIONS;

/** A position with its net USD value; null when a price is missing. */
export type PortfolioRow = Record<string, unknown> & { valueUsd: number | null };

export type Portfolio = Record<SectionName, PortfolioRow[]> & {
	address: string;
	network: string;
	/**
	 * Assets minus debt, of what could be read and priced. null when nothing could, or when
	 * the price of a debt is missing: without the debt the total would be too high.
	 */
	totalUsdValue: number | null;
	assetsUsd: number | null;
	debtUsd: number | null;
	/** Tokens without a price. They are not part of the totals. */
	unpriced: string[];
	/** What could not be read. It is missing above, not empty. */
	unavailable: { section: string; reason: string }[];
};

export async function getPortfolio(ctx: WalletContext): Promise<Portfolio> {
	const names = Object.keys(SECTIONS) as SectionName[];
	const results = await Promise.allSettled(names.map((name) => SECTIONS[name](ctx)));

	const unavailable: Portfolio["unavailable"] = [];
	const sections = new Map<SectionName, Holding[]>();
	for (const [index, result] of results.entries()) {
		const section = names[index]!;
		if (result.status === "rejected") {
			unavailable.push({ section, reason: explainError(result.reason) });
			continue;
		}
		const { holdings, unavailable: missing = [] }: Section = result.value;
		sections.set(section, holdings);
		if (missing.length > 0) {
			unavailable.push({ section, reason: `could not read ${missing.join(", ")}` });
		}
	}

	const tokens = new Map<Address, Token>(
		[...sections.values()]
			.flat()
			.flatMap(({ assets, debts = [] }) => [...assets, ...debts])
			.filter(({ amount }) => !amount.isZero())
			.map(({ token }) => [token.address, token])
	);
	let prices = new Map<Address, number>();
	try {
		prices = await getUsdPrices([...tokens.values()], ctx.chainId);
	} catch (error) {
		unavailable.push({ section: "prices", reason: explainError(error) });
	}

	const total = { assets: 0, debts: 0 };
	const valueOf = (amounts: TokenAmount[], kind: keyof typeof total): number | null => {
		let sum = 0;
		let complete = true;
		for (const { token, amount } of amounts) {
			if (amount.isZero()) continue;
			const price = prices.get(token.address);
			if (price === undefined) complete = false;
			else sum += usdValue(amount.toBase(), token, price);
		}
		total[kind] += sum;
		return complete ? sum : null;
	};
	const rowsOf = (section: SectionName): PortfolioRow[] =>
		(sections.get(section) ?? [])
			.map(({ fields, assets, debts = [] }) => {
				const [held, owed] = [valueOf(assets, "assets"), valueOf(debts, "debts")];
				return {
					...fields,
					valueUsd: held === null || owed === null ? null : cents(held - owed),
				};
			})
			.sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));

	const rows = Object.fromEntries(names.map((name) => [name, rowsOf(name)])) as Record<
		SectionName,
		PortfolioRow[]
	>;
	const isKnown = prices.size > 0 || (tokens.size === 0 && unavailable.length === 0);
	const isDebtKnown = [...sections.values()]
		.flat()
		.flatMap(({ debts = [] }) => debts)
		.every(({ token, amount }) => amount.isZero() || prices.has(token.address));
	return {
		address: ctx.wallet.address,
		network: ctx.network,
		totalUsdValue: isKnown && isDebtKnown ? cents(total.assets - total.debts) : null,
		assetsUsd: isKnown ? cents(total.assets) : null,
		debtUsd: isDebtKnown ? cents(total.debts) : null,
		...rows,
		unpriced: [...tokens.values()]
			.filter(({ address }) => !prices.has(address))
			.map(({ symbol }) => symbol),
		unavailable,
	};
}

function cents(value: number): number {
	return Math.round(value * 100) / 100;
}
