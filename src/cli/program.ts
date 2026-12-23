import chalk from "chalk";
import { Command } from "commander";
import { registerAuthCommands } from "../commands/auth/auth.js";
import { registerConfidentialCommands } from "../commands/confidential/confidential.js";
import { registerBatchCommand } from "../commands/batch/batch.js";
import { registerConfigCommands } from "../commands/config/config.js";
import { registerLimitsCommands } from "../commands/config/limits.js";
import { registerDcaCommands } from "../commands/dca/dca.js";
import { registerLendingCommands } from "../commands/lending/lending.js";
import { registerLstCommands } from "../commands/lst/lst.js";
import { registerStakingCommands } from "../commands/staking/staking.js";
import { registerPortfolioCommands } from "../commands/portfolio/portfolio.js";
import { registerMcpCommand } from "../commands/system/mcp-start.js";
import { registerStatusCommands } from "../commands/system/status.js";
import { registerTradeCommands } from "../commands/trade/trade.js";
import { registerTrovesCommands } from "../commands/troves/troves.js";
import { registerWalletCommands } from "../commands/wallet/wallet.js";
import { blue, LOGO_ROW_COLORS, mint } from "../lib/brand.js";
import { VERSION } from "../lib/version.js";

const LOGO = [
	"███████╗████████╗ █████╗ ██████╗ ██╗  ██╗███████╗██╗",
	"██╔════╝╚══██╔══╝██╔══██╗██╔══██╗██║ ██╔╝██╔════╝██║",
	"███████╗   ██║   ███████║██████╔╝█████╔╝ █████╗  ██║",
	"╚════██║   ██║   ██╔══██║██╔══██╗██╔═██╗ ██╔══╝  ██║",
	"███████║   ██║   ██║  ██║██║  ██║██║  ██╗██║     ██║",
	"╚══════╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝",
];

const QUICK_START: [command: string, explanation: string][] = [
	["starkfi auth create", "Create a wallet on this machine"],
	["starkfi balance", "Show token balances"],
	["starkfi trade 0.1 ETH USDC --simulate", "Preview a swap"],
	["starkfi stake 10 -v karnot", "Stake STRK with a validator"],
	["starkfi lend-supply 100 -p Prime -t USDC", "Supply to a Vesu pool"],
];

/** The complete command tree. Building it loads no SDK. */
export function createProgram(): Command {
	const program = new Command("starkfi");
	program
		.description("Starknet DeFi from the command line, and an MCP server for AI agents")
		.version(VERSION, "-V, --version", "Print the version")
		.helpOption("-h, --help", "Show help")
		.helpCommand("help [command]", "Show help for a command")
		.configureHelp({
			styleTitle: (title) => chalk.bold(title),
			styleCommandText: (text) => chalk.white(text),
			styleSubcommandText: (text) => blue(text),
			styleOptionText: (text) => blue(text),
			styleArgumentText: (text) => blue(text),
			styleCommandDescription: (text) => text,
			styleDescriptionText: (text) => chalk.dim(text),
			subcommandTerm: (command) => {
				const args = command.registeredArguments.map((argument) =>
					argument.required ? `<${argument.name()}>` : `[${argument.name()}]`
				);
				return [command.name(), ...args].join(" ");
			},
		})
		// Inherited by every subcommand registered below: src/index.ts reports usage errors.
		.exitOverride()
		.configureOutput({ outputError: () => undefined });

	program.addHelpText("before", () => {
		const logo = LOGO.map((line, row) => (LOGO_ROW_COLORS[row] ?? mint).bold(line)).join("\n");
		return `\n${logo}\n\n${chalk.dim("v")}${blue.bold(VERSION)}\n`;
	});
	program.addHelpText("after", () => {
		const width = Math.max(...QUICK_START.map(([command]) => command.length));
		const lines = QUICK_START.map(
			([command, explanation]) =>
				`  ${chalk.white(command.padEnd(width))}  ${chalk.dim(explanation)}`
		);
		return `\n${chalk.bold("Quick start:")}\n${lines.join("\n")}\n\n${chalk.dim(
			"Docs:"
		)} ${blue.underline("https://docs.starkfi.app/docs")}`;
	});

	program.commandsGroup("Account:");
	registerAuthCommands(program);
	registerWalletCommands(program);
	registerPortfolioCommands(program);

	program.commandsGroup("Trading:");
	registerTradeCommands(program);
	registerBatchCommand(program);

	program.commandsGroup("Staking:");
	registerStakingCommands(program);

	program.commandsGroup("Lending:");
	registerLendingCommands(program);

	program.commandsGroup("Recurring buys:");
	registerDcaCommands(program);

	program.commandsGroup("Vaults:");
	registerLstCommands(program);
	registerTrovesCommands(program);

	program.commandsGroup("Confidential transfers:");
	registerConfidentialCommands(program);

	program.commandsGroup("Settings and system:");
	registerConfigCommands(program);
	registerLimitsCommands(program);
	registerStatusCommands(program);
	registerMcpCommand(program);

	return program;
}
