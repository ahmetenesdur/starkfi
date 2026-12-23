import { describe, expect, it } from "vitest";
import { classifyRisk, describeMargin, presentHealth } from "./health.js";
import {
	addCollateralAmountForTarget,
	borrowAmountForTarget,
	fixedHealthFactor,
	repayAmountForTarget,
	valuePosition,
	type PricedPosition,
} from "./rebalance-math.js";

const USD = 10n ** 18n; // values and prices are 1e18-scaled
const ETH = 10n ** 18n; // 18 decimals
const USDC = 10n ** 6n; // 6 decimals
const MAX_LTV_80 = 8n * 10n ** 17n; // Vesu max_ltv 0.8, 1e18 scale
const MAX_LTV_100 = 10n ** 18n;

const eth = { price: 2000n * USD, scale: ETH };
const usdc = { price: USD, scale: USDC };

function position(
	pair: Pick<PricedPosition, "collateral" | "debt">,
	collateralAmount: bigint,
	debtAmount: bigint,
	maxLtv = MAX_LTV_80
): PricedPosition {
	return { ...pair, ...valuePosition({ ...pair, maxLtv }, collateralAmount, debtAmount) };
}

describe("fixedHealthFactor", () => {
	const healthFactor = (collateralValue: bigint, debtValue: bigint) =>
		fixedHealthFactor({ collateralValue, debtValue, maxLtv: MAX_LTV_80 });

	it("is 1.0 exactly at the pair's max LTV, where Vesu starts liquidating", () => {
		// $1000 collateral, $800 debt: LTV 0.8 = max LTV.
		expect(healthFactor(1000n * USD, 800n * USD)).toBe(1_000_000n);
	});

	it("reads below 1.0 for a liquidatable position whose raw collateral/debt ratio is 1.2", () => {
		// LTV 0.833 > max LTV 0.8, so Vesu can liquidate it.
		expect(healthFactor(1200n * USD, 1000n * USD)).toBe(960_000n);
	});

	it("never rounds a liquidatable position up to 1.0", () => {
		// One wei of USD above the liquidation boundary.
		expect(healthFactor(1000n * USD, 800n * USD + 1n)).toBe(999_999n);
	});

	it("is unbounded without debt", () => {
		expect(healthFactor(1000n * USD, 0n)).toBeNull();
	});
});

describe("repayAmountForTarget", () => {
	it("sizes a USDC (6 decimals) repayment against ETH collateral in USDC units", () => {
		// 1 ETH @ $2000 collateral, 1700 USDC debt, max LTV 0.8 -> HF 0.941
		const loan = position({ collateral: eth, debt: usdc }, 1n * ETH, 1700n * USDC);
		// 1700 - 2000 * 0.8 / 1.3 = 469.230769... USDC, rounded up to the next base unit
		expect(repayAmountForTarget(loan, 1.3)).toBe(469_230_770n);
	});

	it("sizes an ETH (18 decimals) repayment against USDC collateral in wei", () => {
		// 5000 USDC collateral, 2 ETH @ $2000 debt, max LTV 0.8 -> HF 1.0
		const loan = position({ collateral: usdc, debt: eth }, 5000n * USDC, 2n * ETH);
		// (4000 - 5000 * 0.8 / 1.3) USD / $2000 = 0.4615384615... ETH, rounded up
		expect(repayAmountForTarget(loan, 1.3)).toBe(461_538_461_538_461_539n);
	});

	it("matches the unadjusted ratio when max LTV is 1", () => {
		const loan = position({ collateral: eth, debt: usdc }, ETH, 1700n * USDC, MAX_LTV_100);
		// 1700 - 2000 / 1.3 = 161.538461... USDC
		expect(repayAmountForTarget(loan, 1.3)).toBe(161_538_462n);
	});

	it("returns 0 when the position already meets the target", () => {
		// HF = 2000 * 0.8 / 1000 = 1.6
		const loan = position({ collateral: eth, debt: usdc }, 1n * ETH, 1000n * USDC);
		expect(repayAmountForTarget(loan, 1.3)).toBe(0n);
	});

	it("never repays more than the outstanding debt", () => {
		const loan = position({ collateral: eth, debt: usdc }, 0n, 50n * USDC);
		expect(repayAmountForTarget(loan, 1.3)).toBe(50n * USDC);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects target %s", (target) => {
		const loan = position({ collateral: eth, debt: usdc }, 1n * ETH, 1700n * USDC);
		expect(() => repayAmountForTarget(loan, target)).toThrow(/Invalid target/);
	});
});

describe("addCollateralAmountForTarget", () => {
	it("sizes ETH (18 decimals) collateral in wei", () => {
		// 1 ETH @ $2000, 1700 USDC debt, max LTV 0.8:
		// need 1.3 * 1700 / 0.8 - 2000 = $762.5 = 0.38125 ETH
		const loan = position({ collateral: eth, debt: usdc }, 1n * ETH, 1700n * USDC);
		expect(addCollateralAmountForTarget(loan, 1.3)).toBe(381_250_000_000_000_000n);
	});

	it("sizes USDC (6 decimals) collateral in USDC units", () => {
		// 5000 USDC vs $4000 ETH debt, max LTV 0.8: need 1.3 * 4000 / 0.8 - 5000 = 1500 USDC
		const loan = position({ collateral: usdc, debt: eth }, 5000n * USDC, 2n * ETH);
		expect(addCollateralAmountForTarget(loan, 1.3)).toBe(1500n * USDC);
	});

	it("refuses when the pair's max LTV is 0, since collateral cannot help", () => {
		const loan = position({ collateral: eth, debt: usdc }, 1n * ETH, 50n * USDC, 0n);
		expect(() => addCollateralAmountForTarget(loan, 1.3)).toThrow(/max LTV is 0/);
	});
});

describe("sized amounts", () => {
	// Tokens worth less than a cent per billion base units: here the rounding of the pool's USD
	// values weighs more than a base unit, and the amount must still be enough.
	const strk = { price: 56_167_110_000_000_000n, scale: ETH };
	const xstrk = { price: 67_419_350_000_000_000n, scale: ETH };
	const wbtc = { price: 48_127_507_256_000_000_000_000n, scale: 10n ** 8n };

	it.each([
		[
			"xSTRK/STRK",
			{ collateral: xstrk, debt: strk },
			356_975n * ETH + 31n,
			380_123n * ETH + 7n,
		],
		["STRK/xSTRK", { collateral: strk, debt: xstrk }, 9_999n * ETH + 1n, 6_321n * ETH + 3n],
		["WBTC/STRK", { collateral: wbtc, debt: strk }, 19_796_173n, 135_007n * ETH + 11n],
		["ETH/USDC", { collateral: eth, debt: usdc }, 3n * ETH + 5n, 4_700_123_457n],
	])("are the least that reaches the target, for %s", (_name, pair, collateral, debt) => {
		for (const target of [1.3, 1.31, 1.5, 2]) {
			const loan = position(pair, collateral, debt);
			const healthAt = (collateralAmount: bigint, debtAmount: bigint) =>
				fixedHealthFactor(valuePosition(loan, collateralAmount, debtAmount))!;
			const wanted = BigInt(Math.round(target * 1e6));
			expect(healthAt(collateral, debt)).toBeLessThan(wanted);

			const repaid = repayAmountForTarget(loan, target);
			expect(healthAt(collateral, debt - repaid)).toBeGreaterThanOrEqual(wanted);
			expect(healthAt(collateral, debt - repaid + 1_000n)).toBeLessThan(wanted);

			const added = addCollateralAmountForTarget(loan, target);
			expect(healthAt(collateral + added, debt)).toBeGreaterThanOrEqual(wanted);
			expect(healthAt(collateral + added - 1_000n, debt)).toBeLessThan(wanted);

			// What may be borrowed again after the repayment is nothing.
			const settled = position(pair, collateral, debt - repaid);
			expect(borrowAmountForTarget(settled, target)).toBe(0n);
		}
	});
});

describe("presentHealth", () => {
	it("rounds against the user: a risky position never reads as safe", () => {
		const loan = position({ collateral: eth, debt: usdc }, 1n * ETH, 1_600_000_100n);
		expect(presentHealth(loan)).toEqual({
			healthFactor: 0.9999,
			ltvPercent: 80.01,
			maxLtvPercent: 80,
		});
	});
});

describe("describeMargin", () => {
	it("tells how far the collateral may fall, rounded down", () => {
		expect(describeMargin(0.999)).toContain("now");
		expect(describeMargin(1.0004)).toContain("at any moment");
		// 1 - 1 / 1.2307 = 18.74%
		expect(describeMargin(1.2307)).toContain("loses 18.7% against its debt");
	});
});

describe("classifyRisk", () => {
	it("calls a position safe above the user's threshold, even a low one", () => {
		expect([1.31, 1.3, 1.1, 1.05].map((hf) => classifyRisk(hf))).toEqual([
			"SAFE",
			"WARNING",
			"DANGER",
			"CRITICAL",
		]);
		expect(classifyRisk(1.08, 1.02)).toBe("SAFE");
		expect(classifyRisk(1.8, 2)).toBe("WARNING");
		expect(classifyRisk(null)).toBe("SAFE");
	});
});
