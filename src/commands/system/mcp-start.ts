import type { Command } from "commander";
import { printError } from "../../cli/run.js";

export function registerMcpCommand(program: Command): void {
	program
		.command("mcp-start")
		.description("Start the MCP server for AI agents (stdio)")
		.option("--read-only", "Leave out every tool that sends transactions or changes settings")
		.option(
			"--toolsets <names>",
			"Only these tools: wallet,trade,staking,lending,dca,confidential,troves,lst"
		)
		.addHelpText(
			"after",
			`
Add it to an MCP client such as Claude or Cursor:

  {
    "mcpServers": {
      "starkfi": { "command": "npx", "args": ["-y", "starkfi@latest", "mcp-start"] }
    }
  }

STARKFI_MCP_READ_ONLY=true and STARKFI_MCP_TOOLSETS do the same as the options.
Set spending limits with 'starkfi limits set' before you let an agent trade.`
		)
		.action(async (options: { readOnly?: boolean; toolsets?: string }) => {
			try {
				// Loaded on demand for the same reason as the runtime in cli/run.ts: it pulls in the SDKs.
				const { resolveSelection, startMcpServer } = await import("../../mcp/server.js");
				await startMcpServer(resolveSelection(options));
			} catch (error) {
				printError(error, false);
			}
		});
}
