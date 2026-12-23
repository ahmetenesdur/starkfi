import { CallData, hash } from "starknet";
import type { Address, Amount, Call, Token } from "starkzap";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { readFelts, u256Args } from "../rpc/view.js";
import type { WalletContext } from "../wallet/context.js";
import type { DcaOrder } from "./orders.js";

export interface Schedule {
	sellToken: Token;
	buyToken: Token;
	sellAmount: Amount;
	sellAmountPerCycle: Amount;
	seconds: number;
}

/** Code of AVNU's order contracts, compared with orders that ran in 2026-12. */
const ORDER_CLASS = "0x2d5af3e59f6b180bb2190957b527dd4db61a2c1095d4fd1e75e3a89732c796b";
/** Starknet's universal deployer. */
const DEPLOYER = "0x41a78e741e5af2fec34b695679bc6891742439f7afb8484ecd7766661ad02bf";
/** Cairo's Option::None. */
const NONE = "1";

/**
 * Checks the calls AVNU's API prepares for an order: an approval of the total for one
 * contract, and the deployment of that contract. It can take everything it is approved
 * for, at any time, and the simulation would not show who that is. So the contract has
 * to be AVNU's own code, set up for this account and exactly these terms.
 */
export function checkOrderCalls(
	calls: readonly Call[],
	account: Address,
	{ sellToken, buyToken, sellAmount, sellAmountPerCycle, seconds }: Schedule
): void {
	const [approval, deployment, ...others] = calls;
	const [classHash, salt] = argumentsOf(deployment);
	const constructor = [
		account,
		sellToken.address,
		...u256Args(sellAmount.toBase()),
		...u256Args(sellAmountPerCycle.toBase()),
		buyToken.address,
		String(seconds),
		// Start now; no least and no most output per purchase.
		NONE,
		NONE,
		NONE,
	];
	if (classHash !== undefined && classHash !== BigInt(ORDER_CLASS)) {
		throw unsafe("it uses an order contract this version of StarkFi does not know");
	}

	const order = hash.calculateContractAddressFromHash(
		String(salt ?? 0),
		ORDER_CLASS,
		constructor,
		0
	);
	const isExpected =
		others.length === 0 &&
		isCall(approval, sellToken.address, "approve", [order, ...u256Args(sellAmount.toBase())]) &&
		isCall(deployment, DEPLOYER, "deployContract", [
			ORDER_CLASS,
			String(salt),
			"0",
			String(constructor.length),
			...constructor,
		]);
	if (!isExpected) throw unsafe("it is not the order you asked for");
}

/**
 * Checks on chain that a contract is one of AVNU's orders and belongs to the account. The
 * address comes from AVNU's API; cancelling at a wrong one would succeed, and look like
 * it, while the real order keeps buying.
 */
export async function assertOwnOrder(
	{ wallet }: Pick<WalletContext, "wallet">,
	{ orderAddress }: Pick<DcaOrder, "orderAddress">
): Promise<void> {
	const owner = readFelts({ wallet }, orderAddress, "get_owner");
	// Another contract fails this call too; its class is the better explanation.
	owner.catch(() => undefined);
	const classHash = await wallet
		.getProvider()
		.getClassHashAt(orderAddress)
		.catch((error: unknown) => {
			if (error instanceof Error && /contract not found/i.test(error.message)) return "0x0";
			throw error;
		});
	const isOwn =
		BigInt(classHash) === BigInt(ORDER_CLASS) && (await owner)[0] === BigInt(wallet.address);
	if (!isOwn) {
		throw new StarkfiError(
			ErrorCode.UNSAFE_TRANSACTION,
			`Refusing to cancel: AVNU names ${orderAddress} as the contract of this order, but that is not an order of your account that StarkFi knows. Nothing was sent, and the order may still be buying. Cancel it in AVNU's app: https://app.avnu.fi`,
			{ provider: "avnu", orderAddress }
		);
	}
}

/** Closes the order and takes its approval back. */
export function cancelCalls({
	sellToken,
	orderAddress,
}: Pick<DcaOrder, "sellToken" | "orderAddress">): Call[] {
	return [
		{
			contractAddress: sellToken.address,
			entrypoint: "approve",
			calldata: [orderAddress, ...u256Args(0n)],
		},
		{ contractAddress: orderAddress, entrypoint: "close_order", calldata: [] },
	];
}

const argumentsOf = (call: Call | undefined): bigint[] =>
	CallData.compile(call?.calldata ?? []).map(BigInt);

function isCall(
	call: Call | undefined,
	contract: string,
	entrypoint: string,
	calldata: string[]
): boolean {
	const actual = argumentsOf(call);
	return (
		call !== undefined &&
		BigInt(call.contractAddress) === BigInt(contract) &&
		call.entrypoint === entrypoint &&
		actual.length === calldata.length &&
		calldata.every((felt, index) => BigInt(felt) === actual[index])
	);
}

function unsafe(reason: string): StarkfiError {
	return new StarkfiError(
		ErrorCode.UNSAFE_TRANSACTION,
		`Refusing the transaction prepared by AVNU: ${reason}. Nothing was sent. Update StarkFi, or use the provider ekubo.`,
		{ provider: "avnu" }
	);
}
