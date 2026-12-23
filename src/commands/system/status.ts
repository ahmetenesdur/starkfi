import type { Command } from "commander";
import { queryCommand } from "../../cli/run.js";
import { EXIT } from "../../lib/errors.js";
import { formatFields, heading } from "../../lib/format.js";

export function registerStatusCommands(program: Command): void {
	queryCommand(
		program.command("status").description("Check the wallet, the auth server and the swap API"),
		async ({ app, status }) => {
			status("Checking...");
			const report = await app.getStatus();
			const { authServer, fibrous, limits, ...account } = report;
			const health = (service: { ok: boolean; message?: string }) =>
				service.ok ? "online" : (service.message ?? "offline");
			return {
				data: report,
				text: `${heading(report.canSign ? "Ready" : "Not ready")}${formatFields({
					...account,
					...(authServer
						? { authServer: `${authServer.url}: ${health(authServer)}` }
						: {}),
					"swap API": health(fibrous),
					...(limits ? { spendingLimits: "set (starkfi limits show)" } : {}),
				})}`,
			};
		}
	);

	queryCommand<[hash: string]>(
		program
			.command("tx-status")
			.description("Check whether a transaction succeeded")
			.argument("<hash>", "Transaction hash")
			.addHelpText("after", "\nExample:\n  $ starkfi tx-status 0x056b..."),
		async ({ app, args: [hash], status }) => {
			status("Looking up the transaction...");
			const result = await app.getTransactionStatus(await app.openWallet("public"), hash);
			return {
				data: result,
				...(result.status === "reverted" ? { exitCode: EXIT.TRANSACTION } : {}),
				...(result.status === "pending" ? { exitCode: EXIT.PENDING } : {}),
			};
		}
	);
}
