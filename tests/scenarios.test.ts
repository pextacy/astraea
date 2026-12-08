// packages/core/src/scenarios.ts: what-if helpers used by /trade and /tools (display only).
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SCENARIO_MOVES_BPS,
  breakEvenPrice,
  equity,
  leverageOf,
  liquidationDistanceBps,
  marginToReachHealth,
  maintenanceMargin,
  priceScenarios,
  sizeForRisk,
  unrealizedPnl,
  yesHedgeSize,
  yesValue,
} from "@astraea/core";

const E = 150_000_000n;

describe("breakEvenPrice", () => {
  it("is the entry price with no costs and no fee", () => {
    expect(breakEvenPrice("LONG", 1_000_000n, E, 0n, 0n)).toBe(E);
    expect(breakEvenPrice("SHORT", 1_000_000n, E, 0n, 0n)).toBe(E);
  });
  it("moves against the trader with fees and funding", () => {
    expect(breakEvenPrice("LONG", 1_000_000n, E, 1_000n, 5n)! > E).toBe(true);
    expect(breakEvenPrice("SHORT", 1_000_000n, E, 1_000n, 5n)! < E).toBe(true);
  });
  it("closing a LONG at break-even returns the costs (pnl - fee >= costs)", () => {
    const be = breakEvenPrice("LONG", 2_000_000n, E, 3_000n, 5n, 15_000n)!;
    const pnl = unrealizedPnl("LONG", 2_000_000n, E, be);
    const fee = (2_000_000n * be * 5n) / 10_000_000_000n;
    expect(pnl - fee >= 18_000n).toBe(true);
  });
});

describe("priceScenarios", () => {
  it("has a row per move and the 0 move is today's equity", () => {
    const rows = priceScenarios("LONG", 1_000_000n, E, 20_000_000n, 0n, 500n, E, DEFAULT_SCENARIO_MOVES_BPS);
    expect(rows).toHaveLength(DEFAULT_SCENARIO_MOVES_BPS.length);
    const flat = rows.find((r) => r.moveBps === 0n)!;
    expect(flat.equity).toBe(equity(20_000_000n, 0n, 0n));
    expect(flat.maintenance).toBe(maintenanceMargin(1_000_000n, E, 500n));
  });
  it("a long gets liquidatable on a large drop, not on a rally", () => {
    const rows = priceScenarios("LONG", 1_000_000n, E, 20_000_000n, 0n, 500n, E, [-2_000n, 2_000n]);
    expect(rows[0]!.liquidatable).toBe(true);
    expect(rows[1]!.liquidatable).toBe(false);
  });
});

describe("sizing helpers", () => {
  it("sizeForRisk loses at most the risk amount at the stop", () => {
    const size = sizeForRisk(10_000_000n, E, 140_000_000n)!;
    expect(-unrealizedPnl("LONG", size, E, 140_000_000n) <= 10_000_000n).toBe(true);
    expect(sizeForRisk(1n, E, E)).toBeNull();
  });
  it("leverageOf is notional / margin", () => {
    expect(leverageOf(1_000_000n, E, 15_000_000n)).toBe(10_000_000n);
    expect(leverageOf(1n, E, 0n)).toBeNull();
  });
  it("yesHedgeSize covers the target net of cost", () => {
    const n = yesHedgeSize(100_000_000n, 200_000n)!;
    const v = yesValue(n, 200_000n, 200_000n);
    expect(v.netIfYes >= 100_000_000n - 1n).toBe(true);
    expect(yesHedgeSize(1n, 1_000_000n)).toBeNull();
  });
});

describe("liquidationDistanceBps / marginToReachHealth", () => {
  it("is positive with room left and negative past the liquidation price", () => {
    expect(liquidationDistanceBps("LONG", 100_000_000n, 90_000_000n)).toBe(1_000n);
    expect(liquidationDistanceBps("SHORT", 100_000_000n, 110_000_000n)).toBe(1_000n);
    expect(liquidationDistanceBps("SHORT", 100_000_000n, 90_000_000n)).toBe(-1_000n);
    expect(liquidationDistanceBps("LONG", 100_000_000n, null)).toBeNull();
  });
  it("tops equity up to the target health and no further", () => {
    expect(marginToReachHealth(5_000_000n, 4_000_000n, 15_000n)).toBe(1_000_000n);
    expect(marginToReachHealth(9_000_000n, 4_000_000n, 15_000n)).toBe(0n);
    expect(marginToReachHealth(1n, 0n, 15_000n)).toBeNull();
  });
});
