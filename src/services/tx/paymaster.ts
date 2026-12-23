import { constants, outsideExecution, stark, typedData, type PreparedTransaction } from "starknet";
import type { Call } from "starkzap";
import { z } from "zod";
import { formatUnits } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import type { GasToken } from "../config/settings.js";
import { getGasTokenPrices } from "../price/price.js";
import { callView, u256Args, u256At } from "../rpc/view.js";
import { parseAmount } from "../tokens/amount.js";
import { resolveToken } from "../tokens/tokens.js";
import type { WalletContext } from "../wallet/context.js";
import type { AccountDeployment } from "../wallet/local.js";
import type { PaymasterFee } from "./confirm.js";

/**
 * Transactions that a paymaster submits and pays for (SNIP-29). The account signs a
 * message with its calls, and the paymaster delivers that message.
 *
 * StarkFi does not trust it. It writes the message itself, from its own calls and the
 * fee, and takes only the caller, the nonce and the times from the answer. Then both
 * have to be the same message. executePaymasterTransaction() of starknet.js would
 * sign the message as the paymaster wrote it, after a check of its own.
 */

/** Afterwards nobody can use the signature any more, whatever became of the transaction. */
export const SIGNATURE_VALID_SECONDS = 10 * 60;

/** AVNU asks for three to five times the network's estimate, and refunds the rest (2026-12). */
const MAX_FEE_FACTOR = 10n;

/**
 * About 20 USD in each token (2026-12). The prices that convert the estimate come from
 * AVNU, which also runs the paymaster, so they must not be the only bound.
 */
const HIGHEST_FEE: Record<GasToken, string> = {
	STRK: "400",
	ETH: "0.013",
	USDC: "20",
	USDT: "20",
	DAI: "20",
	WBTC: "0.0004",
	"USDC.e": "20",
};

/** Most a paymaster may take, in base units of the gas token, given the estimate in STRK. */
export async function maxPaymasterFee(token: GasToken, estimate: bigint): Promise<bigint> {
	const gasToken = resolveToken(token);
	const highest = parseAmount(HIGHEST_FEE[token], gasToken).toBase();
	const inStrk = estimate * MAX_FEE_FACTOR;
	if (token === "STRK") return inStrk < highest ? inStrk : highest;

	const prices = await getGasTokenPrices(["STRK", token]);
	const usd = Number(formatUnits(inStrk, 18)) * prices.STRK;
	const converted = BigInt(Math.ceil((usd / prices[token]) * 10 ** gasToken.decimals));
	return converted < highest ? converted : highest;
}

export interface PaymasterRequest {
	calls: Call[];
	/** Fee of the transaction in STRK base units, as the network estimates it. */
	estimate: bigint;
	/** Deploys the account in the same transaction. */
	deployment?: AccountDeployment;
}

export interface PaymasterReceipt {
	hash: string;
	/** What the account has signed; null when a deployment needed no signature. */
	signed: { nonce: string; fee: PaymasterFee | null } | null;
}

/** Signs and submits the calls. */
export async function executeWithPaymaster(
	ctx: WalletContext,
	{ calls, estimate, deployment }: PaymasterRequest
): Promise<PaymasterReceipt> {
	const { wallet, fees, chainId } = ctx;
	const account = wallet.getAccount();
	const executeBefore = Math.floor(Date.now() / 1000) + SIGNATURE_VALID_SECONDS;
	const fee =
		fees.mode === "gasless"
			? {
					token: resolveToken(fees.token, chainId).address,
					max: await maxPaymasterFee(fees.token, estimate),
				}
			: null;

	const deploymentData = deployment && {
		address: deployment.contractAddress,
		class_hash: deployment.classHash,
		salt: toHex(deployment.addressSalt),
		calldata: deployment.constructorCalldata.map(toHex),
		version: 1 as const,
	};
	const prepared = await account.buildPaymasterTransaction(calls, {
		feeMode: fee ? { mode: "default", gasToken: fee.token } : { mode: "sponsored" },
		timeBounds: { executeBefore },
		...(deploymentData && { deploymentData }),
	});

	const type = deploymentData ? (calls.length > 0 ? "deploy_and_invoke" : "deploy") : "invoke";
	if (prepared.type === "deploy" && type === "deploy") {
		// Nothing to sign: it creates the account, and only at the address of its key.
		const { transaction_hash } = await account.paymaster.executeTransaction(
			{ type, deployment: deploymentData! },
			prepared.parameters
		);
		return { hash: transaction_hash, signed: null };
	}
	// For a deployment alone it may still need a signature, for the fee.
	if (prepared.type === "deploy" || (prepared.type !== type && type !== "deploy")) {
		throw refusal(`it answered with a transaction of type "${prepared.type}"`);
	}

	const { message, ...signed } = verifiedMessage(prepared, {
		calls,
		fee,
		executeBefore,
		chain: chainId.toLiteral(),
		account: account.address,
	});
	// With a used nonce the message could never run, and yet it would look executed afterwards.
	if (await isNonceUsed(ctx, signed.nonce)) {
		throw refusal("its message has a number that your account has used before");
	}
	const invoke = {
		userAddress: account.address,
		typedData: prepared.typed_data,
		signature: stark.signatureToHexArray(await account.signMessage(message)),
	};
	const { transaction_hash } = await account.paymaster.executeTransaction(
		deploymentData
			? { type: "deploy_and_invoke", invoke, deployment: deploymentData }
			: { type: "invoke", invoke },
		prepared.parameters
	);
	return { hash: transaction_hash, signed };
}

/**
 * An account accepts a nonce until it has executed the message that carries it. null when it
 * cannot be asked: it is not on chain, too old for the question, or the endpoint fails.
 */
export async function isNonceUsed(ctx: WalletContext, nonce: string): Promise<boolean | null> {
	const { address } = ctx.wallet;
	try {
		const isUnused = await callView(ctx, address, "is_valid_outside_execution_nonce", [nonce]);
		return isUnused.felt() === 0n;
	} catch {
		return null;
	}
}

const felt = z
	.union([z.string(), z.number()])
	.refine(
		(value) =>
			/^(0x[0-9a-f]{1,64}|\d{1,78})$/i.test(String(value)) && BigInt(value) < constants.PRIME
	);
const felts = z.array(felt.transform(BigInt));

/** What StarkFi takes from an answer. Version 1 of the standard is for older accounts. */
const answerSchema = z.union([
	z.object({
		domain: z.object({ version: z.literal(["2", 2]).transform(() => "2" as const) }),
		message: z
			.object({
				Caller: felt,
				Nonce: felt,
				"Execute After": felt,
				"Execute Before": felt.transform(BigInt),
				Calls: z.array(z.object({ Calldata: felts })),
			})
			.transform((message) => ({
				caller: message.Caller,
				nonce: message.Nonce,
				after: message["Execute After"],
				before: message["Execute Before"],
				lastCall: message.Calls.at(-1)?.Calldata ?? [],
			})),
	}),
	z.object({
		domain: z.object({ version: z.literal(["1", 1]).transform(() => "1" as const) }),
		message: z
			.object({
				caller: felt,
				nonce: felt,
				execute_after: felt,
				execute_before: felt.transform(BigInt),
				calls: z.array(z.object({ calldata: felts })),
			})
			.transform((message) => ({
				caller: message.caller,
				nonce: message.nonce,
				after: message.execute_after,
				before: message.execute_before,
				lastCall: message.calls.at(-1)?.calldata ?? [],
			})),
	}),
]);

interface Expected {
	calls: Call[];
	/** The fee token and the most of it the paymaster may take; null when someone else pays. */
	fee: { token: string; max: bigint } | null;
	executeBefore: number;
	chain: string;
	account: string;
}

/** The message for these calls, written by StarkFi. Throws when the paymaster's is another. */
export function verifiedMessage(
	{ typed_data }: Exclude<PreparedTransaction, { type: "deploy" }>,
	{ calls, fee, executeBefore, chain, account }: Expected
) {
	const { data } = answerSchema.safeParse(typed_data);
	if (!data) throw refusal("its message has an unknown format");
	const { domain, message } = data;
	if (message.before > BigInt(executeBefore)) {
		throw refusal("it wants a signature that is valid for longer");
	}

	const all = [...calls];
	let payment: PaymasterFee | null = null;
	if (fee) {
		const [recipient, ...amount] = message.lastCall;
		const charged = amount.length === 2 ? u256At(amount) : -1n;
		if (recipient === undefined || charged < 0n) {
			throw refusal("its message does not end with the payment of the fee");
		}
		if (charged > fee.max) {
			throw refusal("it asks for many times the fee that the network estimates");
		}
		payment = { token: fee.token, payee: `0x${recipient.toString(16)}`, max: charged };
		all.push({
			contractAddress: fee.token,
			entrypoint: "transfer",
			calldata: [payment.payee, ...u256Args(charged)],
		});
	}

	const own = outsideExecution.getTypedData(
		chain,
		{
			caller: String(message.caller),
			execute_after: message.after,
			execute_before: message.before.toString(),
		},
		message.nonce,
		all,
		domain.version
	);
	const expected = typedData.getMessageHash(own, account);
	let actual: string | undefined;
	try {
		actual = typedData.getMessageHash(typed_data, account);
	} catch {
		// Its types or values cannot even be encoded.
	}
	if (actual !== expected) throw refusal("its message has other calls than yours");
	return { message: own, nonce: String(message.nonce), fee: payment };
}

const toHex = (value: string): string => `0x${BigInt(value).toString(16)}`;

function refusal(reason: string): StarkfiError {
	return new StarkfiError(
		ErrorCode.UNSAFE_TRANSACTION,
		`Refusing to sign what the paymaster prepared: ${reason}. Nothing was sent. Try again ` +
			"later, or pay fees in STRK without it: 'starkfi config set-gas-token direct'."
	);
}
