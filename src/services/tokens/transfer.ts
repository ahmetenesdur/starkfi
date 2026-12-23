import { formatAmount } from "../../lib/amounts.js";
import { ErrorCode, StarkfiError } from "../../lib/errors.js";
import { parseAddress } from "../../lib/validation.js";
import { isDeployed } from "../rpc/view.js";
import type { Operation } from "../tx/operation.js";
import type { WalletContext } from "../wallet/context.js";
import { parseSpend } from "./balances.js";
import { resolveToken, tokenAt } from "./tokens.js";

export async function prepareSend(
	ctx: WalletContext,
	input: { amount: string; token: string; recipient: string }
): Promise<Operation> {
	const token = resolveToken(input.token, ctx.chainId);
	const to = parseAddress(input.recipient, "recipient address");
	const contract = tokenAt(to, ctx.chainId);
	if (contract) {
		throw new StarkfiError(
			ErrorCode.INVALID_ADDRESS,
			`${to} is the ${contract.symbol} token contract. Tokens sent there cannot be recovered.`
		);
	}

	const [amount, known] = await Promise.all([
		parseSpend(ctx, input.amount, token),
		isDeployed(ctx.wallet.getProvider(), to),
	]);
	return {
		action: "send",
		builder: ctx.wallet.tx().transfer(token, { to, amount }),
		spends: [{ token, amount }],
		recipients: [to],
		details: { amount: formatAmount(amount), to },
		done: "Transfer confirmed",
		...(known
			? {}
			: {
					note: "No account is deployed at the recipient address yet. That is normal for a new wallet; make sure the address is right.",
				}),
	};
}
