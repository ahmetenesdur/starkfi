import chalk from "chalk";
import type { Command } from "commander";
import { queryCommand } from "../../cli/run.js";
import { formatUsd, truncateDecimals } from "../../lib/amounts.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";
import type { PortfolioRow, SectionName } from "../../services/portfolio/portfolio.js";

type Column = [header: string, cell: (row: PortfolioRow) => string];

const amount = (value: unknown, token: unknown): string =>
	`${truncateDecimals(String(value))} ${String(token)}`;
const pair = (value: unknown): string => {
	if (value === null || value === undefined) return "";
	const { amount: units, token } = value as { amount: string; token: string };
	return amount(units, token);
};
const usd = (value: number | null): string => (value === null ? "unknown" : formatUsd(value));
const text = (value: unknown): string =>
	value === null || value === undefined ? "" : String(value);

const TABLES: Record<SectionName, { title: string; columns: Column[] }> = {
	balances: {
		title: "Wallet",
		columns: [["Token", (row) => amount(row.amount, row.token)]],
	},
	staking: {
		title: "Staking",
		columns: [
			["Validator", (row) => text(row.validator)],
			["Staked", (row) => amount(row.staked, row.token)],
			["Rewards", (row) => amount(row.rewards, row.rewardToken)],
			["Unstaking", (row) => (row.unpooling === "0" ? "" : amount(row.unpooling, row.token))],
		],
	},
	lst: {
		title: "Liquid staking",
		columns: [
			["Token", (row) => amount(row.shares, row.lst)],
			["Worth", (row) => amount(row.value, row.asset)],
		],
	},
	lstWithdrawals: {
		title: "Liquid staking withdrawals",
		columns: [
			["Amount", (row) => amount(row.amount, row.asset)],
			["Paid out by", (row) => text(row.claimableBy).slice(0, 10)],
		],
	},
	troves: {
		title: "Troves vaults",
		columns: [
			["Strategy", (row) => text(row.name)],
			["Holds", (row) => (row.amounts as unknown[]).map(pair).join(" + ")],
			["APY", (row) => (row.apyPercent === null ? "" : `${text(row.apyPercent)}%`)],
		],
	},
	lending: {
		title: "Vesu lending",
		columns: [
			["Pool", (row) => text(row.pool)],
			["Supplied", (row) => pair(row.collateral)],
			["Debt", (row) => pair(row.debt)],
			["Health", (row) => text(row.healthFactor)],
		],
	},
	dca: {
		title: "Recurring buys",
		columns: [
			["Order", (row) => `${text(row.sellToken)} > ${text(row.buyToken)}`],
			["Provider", (row) => text(row.provider)],
			[
				"Sold",
				(row) => `${text(row.amountSold)} of ${amount(row.sellAmount, row.sellToken)}`,
			],
		],
	},
	confidential: {
		title: "Confidential",
		columns: [
			["Balance", (row) => amount(row.balance, row.token)],
			["Pending", (row) => amount(row.pending, row.token)],
		],
	},
};

export function registerPortfolioCommands(program: Command): void {
	queryCommand<[], { address?: string }>(
		program
			.command("portfolio")
			.description("Show everything an account holds and owes, with USD values")
			.option("-a, --address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Covers the wallet, staking, liquid staking, Troves vaults, Vesu lending, recurring
buys and the confidential balance. The total is assets minus debt.

Examples:
  $ starkfi portfolio
  $ starkfi portfolio --address 0x04a3... --json`
			),
		async ({ app, options, status }) => {
			status("Reading balances and positions...");
			const portfolio = await app.getPortfolio(
				await app.openWallet("account", { address: options.address })
			);
			const { address, network, totalUsdValue, assetsUsd, debtUsd, unpriced, unavailable } =
				portfolio;

			const tables = Object.entries(TABLES).flatMap(([name, { title, columns }]) => {
				const rows = portfolio[name as SectionName];
				if (rows.length === 0) return [];
				const all: Column[] = [...columns, ["USD", ({ valueUsd }) => usd(valueUsd)]];
				return [
					heading(title) +
						formatTable(
							all.map(([header]) => header),
							rows.map((row) => all.map(([, cell]) => cell(row)))
						),
				];
			});
			const warnings = [
				...(unpriced.length
					? [`No price for ${unpriced.join(", ")}; the total leaves them out.`]
					: []),
				...unavailable.map(({ section, reason }) => `Missing: ${section} (${reason})`),
			];

			return {
				data: portfolio,
				text: [
					heading("Portfolio") +
						formatFields({
							address,
							network,
							total: usd(totalUsdValue),
							...(debtUsd === 0
								? {}
								: { assets: usd(assetsUsd), debt: usd(debtUsd) }),
						}),
					...(tables.length > 0 ? tables : ["\n  No tokens or positions."]),
					...(warnings.length > 0
						? [`\n${warnings.map((line) => `  ${chalk.yellow(line)}`).join("\n")}`]
						: []),
				].join("\n"),
			};
		}
	);
}
