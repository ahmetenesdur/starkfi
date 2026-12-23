import type { Command } from "commander";
import { queryCommand, transactionCommand, type App } from "../../cli/run.js";
import { formatAmount, formatAmountShort } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";
import type { StakePosition, StakePositions } from "../../services/staking/positions.js";

interface TargetOptions {
	pool?: string;
	validator?: string;
	token?: string;
}

const shortAddress = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;
/** Unknown validators are named by their address, and some names are long. */
const shortName = (name: string): string =>
	name.startsWith("0x") ? shortAddress(name) : name.length > 24 ? `${name.slice(0, 23)}…` : name;
const percent = (value: number | null): string => (value === null ? "-" : `${value}%`);

function targetOptions(command: Command, tokenHelp: string): Command {
	return command
		.option("-v, --validator <name>", "Validator name or staker address")
		.option("-p, --pool <address>", "Pool address, instead of a validator")
		.option("-t, --token <symbol>", tokenHelp);
}

export function registerStakingCommands(program: Command): void {
	transactionCommand<[amount: string], TargetOptions>(
		targetOptions(
			program
				.command("stake")
				.description("Stake STRK or BTC tokens with a validator")
				.argument("<amount>", 'Amount, or "max"'),
			"Token to stake (default: STRK)"
		).addHelpText(
			"after",
			`
Examples:
  $ starkfi stake 10 -v karnot --simulate
  $ starkfi stake 0.01 -v karnot -t WBTC
  $ starkfi stake 100 -p 0x07d6...`
		),
		({ app, ctx, args: [amount], options: { pool, validator, token } }) =>
			app.prepareStake(ctx, { amount, pool, validator, token })
	);

	transactionCommand<[action: string], TargetOptions & { amount?: string }>(
		targetOptions(
			program
				.command("unstake")
				.description("Take stake back in two steps: intent, then exit after the wait")
				.argument("<action>", '"intent" to start, "exit" to withdraw afterwards'),
			"Token of the validator's pool (default: STRK)"
		)
			.option("-a, --amount <amount>", 'Amount for the intent step, or "max"')
			.addHelpText(
				"after",
				`
The intent step takes the amount out of the stake and starts the waiting period;
'starkfi stake-status' shows when it ends. The exit step then pays it out.

Examples:
  $ starkfi unstake intent -v karnot -a 10
  $ starkfi unstake exit -v karnot`
			),
		({ app, ctx, args: [action], options: { pool, validator, token, amount } }) =>
			app.prepareUnstake(ctx, { action, pool, validator, token, amount })
	);

	transactionCommand<[], TargetOptions & { claim?: boolean; compound?: boolean }>(
		targetOptions(
			program
				.command("rewards")
				.description("Show staking rewards, claim them, or add them to the stake"),
			"Token of the validator's pool (default: STRK)"
		)
			.option("--claim", "Claim the rewards of one pool")
			.option("--compound", "Claim the rewards of one STRK pool and stake them there")
			.addHelpText(
				"after",
				`
Rewards are always paid in STRK, in BTC pools too.

Examples:
  $ starkfi rewards
  $ starkfi rewards --claim -v karnot
  $ starkfi rewards --compound -v karnot --simulate`
			),
		({ app, ctx, options: { pool, validator, token, compound } }) =>
			compound
				? app.prepareCompoundRewards(ctx, { pool, validator, token })
				: app.prepareClaimRewards(ctx, { pool, validator, token }),
		async ({ app, options, status }) => {
			const { claim, compound, pool, validator, token } = options;
			if (claim && compound) {
				throw new StarkfiError(
					ErrorCode.INVALID_INPUT,
					"Use --claim or --compound, not both: compounding claims the rewards as well."
				);
			}
			if (claim || compound) return undefined;

			status("Reading rewards...");
			const ctx = await app.openWallet("own");
			if (pool === undefined && token === undefined) {
				return positionsOutput(
					app,
					ctx,
					await app.getStakePositions(ctx, { validator }),
					validator
				);
			}
			const { position } = await app.getPoolInfo(ctx, { pool, validator, token });
			return positionsOutput(
				app,
				ctx,
				{
					positions: position ? [position] : [],
					unavailable: [],
				},
				pool ?? validator
			);
		}
	);

	queryCommand<[validator: string]>(
		program
			.command("pools")
			.description("List a validator's staking pools")
			.argument("<validator>", "Validator name or staker address")
			.addHelpText("after", "\nExamples:\n  $ starkfi pools karnot"),
		async ({ app, args: [query], status }) => {
			status("Reading pools...");
			const { validator, pools } = await app.listPools(await app.openWallet("public"), query);
			const active = pools.some(({ open }) => open);
			return {
				data: { ...validator, pools: pools.map(app.presentStakingPool) },
				text: [
					heading(validator.name),
					formatFields({
						stakerAddress: validator.stakerAddress,
						commission: active
							? percent(pools[0]?.commissionPercent ?? null)
							: undefined,
						note:
							pools.length > 0 && !active
								? "This validator has left staking: stake can only be taken out"
								: undefined,
					}),
					"",
					pools.length
						? formatTable(
								["Token", "Delegated", "Pool"],
								pools.map(({ token, delegated, address }) => [
									token.symbol,
									delegated ? formatAmountShort(delegated, "") : "-",
									address,
								])
							)
						: "  No pools.",
				].join("\n"),
			};
		}
	);

	queryCommand(
		program
			.command("validators")
			.description("List the validators StarkFi knows, with their commission and tokens"),
		async ({ app, status }) => {
			status("Reading validators...");
			const ctx = await app.openWallet("public");
			const { validators, exited } = await app.listValidators(ctx);
			return {
				data: { network: ctx.network, validators, exited },
				text: [
					heading(`${validators.length} validators on ${ctx.network}`),
					formatTable(
						["Validator", "Commission", "Tokens", "Staker"],
						validators.map(({ name, commissionPercent, tokens, stakerAddress }) => [
							name,
							percent(commissionPercent),
							tokens.join(", ") || "-",
							shortAddress(stakerAddress),
						])
					),
					...(exited.length ? ["", `  Left staking: ${exited.join(", ")}`] : []),
				].join("\n"),
			};
		}
	);

	queryCommand<[validator: string | undefined], { address?: string }>(
		program
			.command("stake-status")
			.description("Show stake, rewards and withdrawals in progress")
			.argument("[validator]", "Only this validator: name or staker address")
			.option("-a, --address <address>", "Another account; needs no login")
			.addHelpText(
				"after",
				`
Without an argument, all validators of 'starkfi validators' are checked. For others,
name the validator by its staker address.

Examples:
  $ starkfi stake-status
  $ starkfi stake-status karnot --json`
			),
		async ({ app, args: [validator], options, status }) => {
			status("Reading stake...");
			const ctx = await app.openWallet("account", { address: options.address });
			return positionsOutput(
				app,
				ctx,
				await app.getStakePositions(ctx, { validator }),
				validator
			);
		}
	);
}

function positionsOutput(
	app: App,
	{ wallet, network }: Awaited<ReturnType<App["openWallet"]>>,
	{ positions, unavailable }: StakePositions,
	/** The only validator or pool that was checked. */
	validator?: string
) {
	const account = { address: wallet.address, network };
	const leaving = positions.filter(({ unpooling }) => !unpooling.isZero());
	const elsewhere = positions.filter(({ rewardAddress }) => rewardAddress !== wallet.address);
	return {
		data: {
			...account,
			positions: positions.map(app.presentStakePosition),
			...(unavailable.length ? { unavailable } : {}),
		},
		text: [
			heading("Staking"),
			formatFields(account),
			"",
			positions.length
				? formatTable(
						["Validator", "Staked", "Rewards", "Commission", "Pool"],
						positions.map((position) => [
							shortName(position.validator),
							formatAmountShort(position.staked),
							formatAmountShort(position.rewards),
							position.validatorActive
								? percent(position.commissionPercent)
								: "left staking",
							shortAddress(position.pool),
						])
					)
				: validator
					? `  No stake with ${validator}.`
					: "  No stake with the validators of 'starkfi validators'. For another one, name its staker address.",
			...(leaving.length
				? [
						heading("Being unstaked"),
						formatTable(["Validator", "Amount", "Ready"], leaving.map(leavingRow)),
					]
				: []),
			...elsewhere.map(
				({ validator, rewardAddress }) =>
					`\n  Rewards from ${shortName(validator)} are paid to ${rewardAddress}`
			),
			...(unavailable.length ? ["", `  Could not be read: ${unavailable.join(", ")}`] : []),
		].join("\n"),
	};
}

function leavingRow({ validator, unpooling, unpoolTime }: StakePosition): string[] {
	const ready = unpoolTime
		? unpoolTime <= new Date()
			? "now, with 'starkfi unstake exit'"
			: `${unpoolTime.toISOString().slice(0, 16).replace("T", " ")} UTC`
		: "-";
	return [shortName(validator), formatAmount(unpooling), ready];
}
