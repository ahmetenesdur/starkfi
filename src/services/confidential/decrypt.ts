import { ec } from "starknet";
import type { TongoConfidential } from "starkzap";

/**
 * An encrypted balance is a curve point `balance * G`, so reading it means finding a
 * discrete logarithm. The SDK counts up from zero; a received transfer of 10,000 USDC
 * takes it over a minute, during which the process answers nothing. Baby-step
 * giant-step needs a second.
 */

const { ProjectivePoint } = ec.starkCurve;
type Point = InstanceType<typeof ProjectivePoint>;
const G = ProjectivePoint.BASE;

const STEP = 4096;
const BATCH = 256;
const MAX_BALANCE = 2 ** 32;

/** x coordinates of 1G to STEP·G, built on first use. */
let steps: Map<bigint, number> | null = null;

function babySteps(): Map<bigint, number> {
	const points: Point[] = [];
	for (let point = G; points.length < STEP; point = point.add(G)) points.push(point);
	return new Map(ProjectivePoint.normalizeZ(points).map(({ x }, index) => [x, index + 1]));
}

/** Finds the value below 2^32 with `value * G = target`, or null when there is none. */
export function discreteLog(target: Point): bigint | null {
	if (target.equals(ProjectivePoint.ZERO)) return 0n;
	steps ??= babySteps();
	const giant = G.multiply(BigInt(STEP)).negate();

	let point = target;
	for (let offset = 0; offset < MAX_BALANCE; offset += STEP * BATCH) {
		const batch: Point[] = [];
		for (let index = 0; index < BATCH; index++) {
			batch.push(point);
			point = point.add(giant);
		}
		for (const [index, { x }] of ProjectivePoint.normalizeZ(batch).entries()) {
			const step = steps.get(x);
			if (step === undefined) continue;
			// Two points share each x; the check picks the right one.
			const value = BigInt(offset + index * STEP + step);
			if (G.multiply(value).equals(target)) return value;
		}
	}
	return null;
}

interface Cipher {
	L: { toAffine(): { x: bigint; y: bigint } };
	R: { toAffine(): { x: bigint; y: bigint } };
}

interface TongoAccount {
	decryptCipherBalance(cipher: Cipher, hint?: bigint): bigint;
}

/**
 * Lets the SDK's account decrypt quickly. It takes the balance as a hint, which it checks
 * against the encrypted value, so a wrong result here could not go unnoticed.
 */
export function speedUpDecryption(tongo: TongoConfidential, privateKey: string): void {
	const { account } = tongo as unknown as { account: TongoAccount };
	const decrypt = account.decryptCipherBalance.bind(account);
	const key = BigInt(privateKey);
	account.decryptCipherBalance = (cipher, hint) => {
		if (hint !== undefined) return decrypt(cipher, hint);
		const L = ProjectivePoint.fromAffine(cipher.L.toAffine());
		const R = ProjectivePoint.fromAffine(cipher.R.toAffine());
		return decrypt(cipher, discreteLog(L.subtract(R.multiply(key))) ?? undefined);
	};
}
