import type { Command } from "commander";
import { queryCommand, transactionCommand, type App } from "../../cli/run.js";
import { truncateDecimals } from "../../lib/amounts.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";

type Pool = ReturnType<App["presentLendingPools"]>["pools"][number];
type Position = ReturnType<App["presentLendingPosition"]>;

const POOL = "Pool name, such as Prime, or its address";
const ADDRESS = "Another account; needs no login";
const HEALTH_FACTOR = `
Health factor = collateral value × the pair's max LTV / debt value.
Below 1.0 Vesu can liquidate the position.`;

export function registerLendingCommands(program: Command): void {
	queryCommand<[name?: string]>(
		program
			.command("lend-pools")
			.description("List Vesu lending pools; with a name, show their tokens and rates")
			.argument("[name]", "Part of a pool name, or an address")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lend-pools
  $ starkfi lend-pools prime
  $ starkfi lend-pools --json`
			),
		async ({ app, args: [name], status }) => {
			status("Reading pools...");
			const ctx = await app.openWallet("public");
			const data = app.presentLendingPools(await app.listLendingPools(ctx, name));
			return { data, text: name ? data.pools.map(poolRates).join("\n") : poolList(data) };
		}
	);

	transactionCommand<[amount: string], { pool: string; token: string }>(
		program
			.command("lend-supply")
			.description("Supply tokens to a Vesu pool to earn interest")
			.argument("<amount>", 'Amount, or "max"')
			.requiredOption("-p, --pool <name|address>", POOL)
			.requiredOption("-t, --token <symbol>", "Token to supply, such as USDC")
			.addHelpText(
				"after",
				`
Examples:
  $ starkfi lend-supply 100 -p Prime -t USDC
  $ starkfi lend-supply 0.5 -p Prime -t ETH --simulate`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareLendSupply(ctx, { ...options, amount })
	);

	transactionCommand<[amount: string], { pool: string; token: string }>(
		program
			.command("lend-withdraw")
			.description("Withdraw supplied tokens from a Vesu pool")
			.argument("<amount>", 'Amount, or "max"')
			.requiredOption("-p, --pool <name|address>", POOL)
			.requiredOption("-t, --token <symbol>", "Token to withdraw, such as USDC")
			.addHelpText(
				"after",
				`
This is for supplied tokens. To take out the collateral of a loan, use lend-close.

Examples:
  $ starkfi lend-withdraw 50 -p Prime -t USDC
  $ starkfi lend-withdraw max -p Prime -t ETH --simulate`
			),
		({ app, ctx, args: [amount], options }) =>
			app.prepareLendWithdraw(ctx, { ...options, amount })
	);

	transactionCommand<
		[],
		{
			pool: string;
			collateralAmount: string;
			collateralToken: string;
			borrowAmount: string;
			borrowToken: string;
			useSupplied?: boolean;
		}
	>(
		program
			.command("lend-borrow")
			.description("Borrow from a Vesu pool against collateral")
			.requiredOption("-p, --pool <name|address>", POOL)
			.requiredOption(
				"--collateral-amount <amount>",
				'Collateral to add, or "max"; 0 to borrow against what is already there'
			)
			.requiredOption("--collateral-token <symbol>", "Collateral token, such as ETH")
			.requiredOption(
				"--borrow-amount <amount>",
				"Amount to borrow; 0 to only add collateral"
			)
			.requiredOption("--borrow-token <symbol>", "Token to borrow, such as USDC")
			.option(
				"--use-supplied",
				"Take the collateral out of the tokens you have supplied to this pool, not the wallet"
			)
			.addHelpText(
				"after",
				`${HEALTH_FACTOR}
A loan that would start at or below that is refused.

Examples:
  $ starkfi lend-borrow -p Prime --collateral-amount 0.5 --collateral-token ETH \\
      --borrow-amount 300 --borrow-token USDC --simulate
  $ starkfi lend-borrow -p Prime --collateral-amount 5000 --collateral-token STRK \\
      --borrow-amount 100 --borrow-token USDC --use-supplied`
			),
		({ app, ctx, options }) => app.prepareLendBorrow(ctx, options)
	);

	transactionCommand<[amount: string], { pool: string; token: string; collateralToken: string }>(
		program
			.command("lend-repay")
			.description("Repay a loan from a Vesu pool")
			.argument("<amount>", 'Amount, or "max" for all debt with its interest')
			.requiredOption("-p, --pool <name|address>", POOL)
			.requiredOption("-t, --token <symbol>", "Borrowed token, such as USDC")
			.requiredOption("--collateral-token <symbol>", "Collateral of the loan, such as ETH")
			.addHelpText(
				"after",
				`
The collateral stays in the pool. lend-close repays everything and takes it out.

Examples:
  $ starkfi lend-repay 500 -p Prime -t USDC --collateral-token ETH
  $ starkfi lend-repay max -p Prime -t USDT --collateral-token STRK --simulate`
			),
		({ app, ctx, args: [amount], options }) => app.prepareLendRepay(ctx, { ...options, amount })
	);

	transactionCommand<[], { pool: string; collateralToken: string; borrowToken: string }>(
		program
			.command("lend-close")
			.description("Repay all debt of a loan and take out all its collateral at once")
			.requiredOption("-p, --pool <name|address>", POOL)
			.requiredOption("--collateral-token <symbol>", "Collateral of the loan, such as ETH")
			.requiredOption("--borrow-token <symbol>", "Borrowed token, such as USDC")
			.addHelpText(
				"after",
				`
The wallet must hold the debt. A loan that is already repaid needs nothing.

Examples:
  $ starkfi lend-close -p Prime --collateral-token ETH --borrow-token USDC --simulate`
			),
		({ app, ctx, options }) => app.prepareLendClose(ctx, options)
	);

	queryCommand<
		[],
		{ pool?: string; collateralToken?: string; borrowToken?: string; address?: string }
	>(
		program
			.command("lend-status")
			.description("Show supplied tokens and loans on Vesu")
			.option("-p, --pool <name|address>", "Only this pool")
			.option("--collateral-token <symbol>", "Only this supplied or collateral token")
			.option("--borrow-token <symbol>", "Only loans of this token")
			.option("-a, --address <address>", ADDRESS)
			.addHelpText(
				"after",
				`${HEALTH_FACTOR}

Examples:
  $ starkfi lend-status
  $ starkfi lend-status -p Prime --collateral-token ETH --borrow-token USDC
  $ starkfi lend-status --address 0x04a3... --json`
			),
		async ({ app, options: { address, ...filter }, status }) => {
			status("Reading positions...");
			const ctx = await app.openWallet("account", { address });
			const positions = await app.getLendingPositions(ctx, filter);
			const data = app.presentLendingPositions(ctx, positions);
			return { data, text: positionReport(data.positions) };
		}
	);

	queryCommand<
		[],
		{
			pool?: string;
			collateralToken?: string;
			borrowToken?: string;
			warningThreshold: string;
			address?: string;
		}
	>(
		program
			.command("lend-monitor")
			.description("Check loans for liquidation risk; exits with 1 when one is at risk")
			.option("-p, --pool <name|address>", "Only this pool")
			.option("--collateral-token <symbol>", "Only this collateral token")
			.option("--borrow-token <symbol>", "Only loans of this token")
			.option("--warning-threshold <number>", "Health factor that needs attention", "1.3")
			.option("-a, --address <address>", ADDRESS)
			.addHelpText(
				"after",
				`${HEALTH_FACTOR}

Exit code: 0 when every loan is above the threshold, or there is none; 1 when a loan is at
or below it, or Vesu's prices for it are out of date. A check that fails never exits with 0
either, so a cron job can alert on the exit code alone.

Examples:
  $ starkfi lend-monitor
  $ starkfi lend-monitor --address 0x04a3... --warning-threshold 1.5
  $ starkfi lend-monitor > /tmp/loans.txt || mail -s "Vesu loan at risk" me < /tmp/loans.txt`
			),
		async ({ app, options: { address, ...query }, status }) => {
			status("Checking loans...");
			const ctx = await app.openWallet("account", { address });
			const data = app.presentLendingMonitor(ctx, await app.monitorPositions(ctx, query));
			const { positions, alertCount } = data;
			// A single loan is shown with all its fields, the alert among them.
			const alerts = positions.length > 1 ? positions.filter(({ alert }) => alert) : [];
			return {
				data,
				text: [
					positionReport(positions, "No loans."),
					...alerts.map(({ pool, collateral, debt, alert, recommendation }) =>
						[
							`\n  ${pool}, ${collateral.token}/${debt?.token}: ${alert}`,
							...(recommendation ? [`  ${recommendation}.`] : []),
						].join("\n")
					),
				].join("\n"),
				...(alertCount > 0 ? { exitCode: 1 } : {}),
			};
		}
	);

	transactionCommand<
		[],
		{
			pool: string;
			collateralToken: string;
			borrowToken: string;
			strategy: string;
			targetHf: string;
		}
	>(
		program
			.command("lend-auto")
			.description("Raise the health factor of a loan with a repayment or more collateral")
			.requiredOption("-p, --pool <name|address>", POOL)
			.requiredOption("--collateral-token <symbol>", "Collateral of the loan, such as ETH")
			.requiredOption("--borrow-token <symbol>", "Borrowed token, such as USDC")
			.option(
				"--strategy <name>",
				"repay, add-collateral, or auto: repay if the wallet can, else add collateral",
				"auto"
			)
			.option("--target-hf <number>", "Health factor to reach", "1.3")
			.addHelpText(
				"after",
				`${HEALTH_FACTOR}
It uses the least amount that reaches the target.

Examples:
  $ starkfi lend-auto -p Prime --collateral-token ETH --borrow-token USDC --simulate
  $ starkfi lend-auto -p Prime --collateral-token ETH --borrow-token USDC \\
      --strategy repay --target-hf 1.5`
			),
		({ app, ctx, options: { targetHf, ...options } }) =>
			app.prepareLendAuto(ctx, { ...options, targetHealthFactor: targetHf })
	);
}

const MAX_TOKENS = 7;

function poolList({ pools }: { pools: Pool[] }): string {
	const rows = pools.map(({ name, assets }) => {
		const tokens = assets.map(({ token }) => token);
		const more = tokens.length - MAX_TOKENS;
		return [
			name,
			`${tokens.slice(0, MAX_TOKENS).join(", ")}${more > 0 ? `, +${more} more` : ""}`,
		];
	});
	return [
		heading("Vesu pools"),
		formatTable(["Pool", "Tokens"], rows),
		"\n  'starkfi lend-pools <name>' shows the rates of a pool.",
	].join("\n");
}

function poolRates({ name, address, assets }: Pool): string {
	const percent = (value: number | null) => (value === null ? "unknown" : `${value}%`);
	return [
		`${heading(name)}  ${address}\n`,
		formatTable(
			["Token", "Supply APY", "Borrow APR", "Lent out"],
			assets.map((asset) => [
				asset.token,
				percent(asset.supplyApyPercent),
				asset.canBeBorrowed ? percent(asset.borrowAprPercent) : "collateral only",
				percent(asset.utilizationPercent),
			])
		),
	].join("\n");
}

/** One position in full, several as a table. */
function positionReport(positions: Position[], none = "No lending positions found."): string {
	const [first, ...others] = positions;
	if (!first) return `  ${none}`;
	if (others.length === 0) return `${heading("Lending position")}\n${formatFields(first)}`;

	const amount = (value: { amount: string; token: string } | null) =>
		value ? `${truncateDecimals(value.amount)} ${value.token}` : "";
	return [
		heading("Lending positions"),
		formatTable(
			["Pool", "Supplied", "Debt", "Health", "LTV", "Risk"],
			positions.map((position) => [
				position.pool,
				amount(position.collateral),
				amount(position.debt),
				position.healthFactor === null
					? ""
					: truncateDecimals(String(position.healthFactor), 2),
				"ltvPercent" in position && position.ltvPercent !== null
					? `${position.ltvPercent}% of ${position.maxLtvPercent}%`
					: "",
				"riskLevel" in position && position.healthFactor !== null ? position.riskLevel : "",
			])
		),
	].join("\n");
}
