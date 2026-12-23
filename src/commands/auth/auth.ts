import { readFileSync } from "node:fs";
import { text as readAll } from "node:stream/consumers";
import type { Command } from "commander";
import { queryCommand } from "../../cli/run.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { formatFields, formatTable, heading } from "../../lib/format.js";
import { canPrompt, confirm, promptNewPassword, promptSecret } from "../../lib/prompt.js";
import { ACCOUNT_CLASSES } from "../../lib/types.js";
import { parseChoice } from "../../lib/validation.js";

const NETWORK_OPTION = [
	"-n, --network <network>",
	"mainnet or sepolia (default: the configured network)",
] as const;

/** The password that encrypts a keystore: from the environment, or typed twice. */
function newPassword(): Promise<string> {
	const fromEnv = process.env.STARKFI_KEYSTORE_PASSWORD;
	if (fromEnv) return Promise.resolve(fromEnv);
	if (canPrompt()) return promptNewPassword();
	throw new StarkfiError(
		ErrorCode.KEYSTORE_LOCKED,
		"A password is needed to encrypt the key. Run this in a terminal, or set STARKFI_KEYSTORE_PASSWORD."
	);
}

function readKeystore(file: string): string {
	try {
		return readFileSync(file, "utf-8");
	} catch (error) {
		throw new StarkfiError(
			ErrorCode.INVALID_INPUT,
			`Cannot read the keystore: ${error instanceof Error ? error.message : file}`
		);
	}
}

export function registerAuthCommands(program: Command): void {
	const auth = program
		.command("auth")
		.description("Create, import or connect a wallet")
		.commandsGroup("Wallet on this machine:");

	queryCommand<[], { network?: string }>(
		auth
			.command("create")
			.description("Create a wallet whose key stays on this machine, encrypted")
			.option(...NETWORK_OPTION)
			.addHelpText(
				"after",
				`
The key is encrypted with your password (scrypt, AES-128-CTR) and never leaves
this machine. Nobody can restore it: back up the keystore file and the password.

Examples:
  $ starkfi auth create
  $ STARKFI_KEYSTORE_PASSWORD=... starkfi auth create --json`
			),
		async ({ app, options }) => {
			const network = app.sessionNetwork(options.network);
			const { session, keystore } = await app.createLocalWallet(network, await newPassword());
			const data = { address: session.address, network, keystore };
			return {
				data,
				text: `${heading("Wallet created")}${formatFields(data)}

  Next:
  1. Back up the keystore file and remember its password.
  2. Send some STRK to the address. The first transaction deploys the account.`,
			};
		}
	);

	queryCommand<
		[],
		{
			network?: string;
			address?: string;
			accountClass?: string;
			keystore?: string;
			keyStdin?: boolean;
		}
	>(
		auth
			.command("import")
			.description("Import an existing private key or keystore")
			.option(...NETWORK_OPTION)
			.option("-a, --address <address>", "Account address (default: the key's own account)")
			.option("--account-class <class>", `Account type: ${ACCOUNT_CLASSES.join(", ")}`)
			.option(
				"--keystore <file>",
				"Read the key from a keystore file, such as one from starkli"
			)
			.option("--key-stdin", "Read the private key from standard input")
			.addHelpText(
				"after",
				`
The key is asked for without showing it. It is never taken as an argument, where
your shell history and other processes could see it.

Examples:
  $ starkfi auth import
  $ starkfi auth import --address 0x04a3... --keystore ~/.starkli/key.json
  $ pass show starknet/key | starkfi auth import --key-stdin`
			),
		async ({ app, options, status }) => {
			const network = app.sessionNetwork(options.network);
			const accountClass =
				options.accountClass === undefined
					? undefined
					: parseChoice(options.accountClass, ACCOUNT_CLASSES, "account class");

			let privateKey: string;
			let password: string | undefined;
			if (options.keystore) {
				const keystore = app.parseKeystore(readKeystore(options.keystore));
				password = process.env.STARKFI_KEYSTORE_PASSWORD;
				if (!password) {
					if (!canPrompt()) {
						throw new StarkfiError(
							ErrorCode.KEYSTORE_LOCKED,
							"The keystore is locked. Run this in a terminal, or set STARKFI_KEYSTORE_PASSWORD."
						);
					}
					password = await promptSecret(`Password of ${options.keystore}: `);
				}
				privateKey = await app.decryptKey(keystore, password);
			} else if (options.keyStdin) {
				privateKey = await readAll(process.stdin);
			} else if (canPrompt()) {
				privateKey = await promptSecret("Private key (hidden): ");
			} else {
				throw new StarkfiError(
					ErrorCode.INVALID_INPUT,
					"Pass the key with --key-stdin or --keystore, or run this in a terminal."
				);
			}
			privateKey = app.parsePrivateKey(privateKey);

			// The keystore's own password keeps protecting the key.
			password ??= await newPassword();
			status("Looking up the account...");
			const { wallet } = await app.openWallet("public", { network });
			const { session, keystore, deployed } = await app.importLocalWallet(
				wallet.getProvider(),
				{
					privateKey,
					password,
					network,
					address: options.address,
					accountClass,
				}
			);
			return {
				data: {
					address: session.address,
					network,
					accountClass: session.accountClass,
					deployed,
					keystore,
				},
			};
		}
	);

	queryCommand<[address?: string], { network?: string }>(
		auth
			.command("use")
			.description("Switch to another wallet on this machine, or list them")
			.argument("[address]", "Wallet to make active")
			.option(...NETWORK_OPTION)
			.addHelpText(
				"after",
				"\nExamples:\n  $ starkfi auth use\n  $ starkfi auth use 0x04a3..."
			),
		async ({ app, args: [address], options }) => {
			if (address !== undefined) {
				const network = app.sessionNetwork(options.network);
				const session = app.useLocalWallet(address, network);
				return { data: { address: session.address, network } };
			}
			const active = app.getSession()?.address;
			const wallets = app.listWallets().map(({ address: stored, accountClass }) => ({
				address: stored,
				accountClass,
				active: active !== undefined && BigInt(stored) === BigInt(active),
			}));
			return {
				data: { wallets },
				text: wallets.length
					? formatTable(
							["Address", "Account", ""],
							wallets.map((w) => [
								w.address,
								w.accountClass,
								w.active ? "active" : "",
							])
						)
					: "No wallets on this machine. Create one with 'starkfi auth create'.",
			};
		}
	);

	queryCommand(
		auth
			.command("export")
			.description("Show the private key of the active local wallet")
			.addHelpText("after", "\nAnyone who sees the key controls the account."),
		async ({ app }) => {
			const session = app.getSession();
			if (session?.type !== "local") {
				throw new StarkfiError(
					ErrorCode.WALLET_NOT_FOUND,
					"The active wallet has no key on this machine."
				);
			}
			// An agent that runs commands has no terminal, so it cannot reach the key.
			if (!canPrompt() || !(await confirm(`Show the private key of ${session.address}?`))) {
				throw new StarkfiError(
					ErrorCode.APPROVAL_REQUIRED,
					"The key was not shown. Exporting it needs your confirmation in a terminal."
				);
			}
			return {
				data: { address: session.address, privateKey: await app.unlockWallet(session) },
			};
		}
	);

	auth.commandsGroup("Wallet on an auth server:");

	queryCommand<[email: string]>(
		auth
			.command("login")
			.description("Ask the auth server to email a login code")
			.argument("<email>", "Your email address")
			.addHelpText(
				"after",
				`
The auth server holds the wallet's key at Privy and signs for you. Run your own
and set STARKFI_API_URL to its address: https://docs.starkfi.app/docs/authentication

Example:
  $ starkfi auth login you@example.com`
			),
		async ({ app, args: [email], status }) => {
			status("Requesting the code...");
			await app.apiLogin(email);
			return {
				data: { success: true, email },
				text: `Code sent to ${email}. Then run: starkfi auth verify ${email} <code>`,
			};
		}
	);

	queryCommand<[email: string, code: string], { network?: string }>(
		auth
			.command("verify")
			.description("Log in with the emailed code")
			.argument("<email>", "Your email address")
			.argument("<code>", "The code from the email")
			.option(...NETWORK_OPTION),
		async ({ app, args: [email, code], options, status }) => {
			status("Verifying...");
			const network = app.sessionNetwork(options.network);
			const { session, isExisting } = await app.completeLogin(email, code, network);
			const data = { address: session.address, network, isExisting };
			return {
				data,
				text: `${heading("Logged in")}${formatFields(data)}${
					isExisting
						? ""
						: "\n\n  Send some STRK to the address. The first transaction deploys the account."
				}`,
			};
		}
	);

	queryCommand(
		auth.command("logout").description("End the session, and revoke it on the auth server"),
		async ({ app }) => {
			const outcome = await app.logout();
			switch (outcome.status) {
				case "no-session":
					return { data: outcome, text: "No active session." };
				case "local":
					return {
						data: outcome,
						text: `Logged out. The keystore stays on this machine; 'starkfi auth use ${outcome.address}' activates it again.`,
					};
				case "revoked":
					return {
						data: outcome,
						text: "Logged out. The auth server revoked the account's sessions on every device.",
					};
				case "already-invalid":
					return {
						data: outcome,
						text: "Logged out. The auth server had already ended this session.",
					};
				case "not-revoked":
					return {
						data: outcome,
						text:
							`Logged out on this machine only: ${outcome.serverUrl} could not revoke the session ` +
							`(${outcome.reason}). Its token stays valid there ` +
							`${outcome.expiresAt ? `until ${outcome.expiresAt.toISOString()}` : "until it expires"}. ` +
							"To revoke it, log in again and run 'starkfi auth logout' while the server is reachable.",
					};
			}
		}
	);
}
