// Funding accrual (PLAN 4.1 + Market::accrue_funding): sign, zero cases, additivity and the live
// projections in packages/core/src/funding.ts. Offline, pure bigint.
import { describe, expect, it } from "vitest";
import {
  FixedPointError,
  fundingAprPpm,
  fundingIndexDelta,
  fundingOwed,
  fundingRatePpmPerHour,
  liveFundingOwed,
  oiSkewPpm,
  projectFundingIndex,
  projectedFunding,
} from "@astraea/core";

const P = 150_000_000n; // $150

describe("oiSkewPpm / fundingRatePpmPerHour", () => {
  it("is 0 with no or balanced open interest and +-1e6 at full skew", () => {
    expect(oiSkewPpm(0n, 0n)).toBe(0n);
    expect(oiSkewPpm(5n, 5n)).toBe(0n);
    expect(oiSkewPpm(5n, 0n)).toBe(1_000_000n);
    expect(oiSkewPpm(0n, 5n)).toBe(-1_000_000n);
  });
  it("is antisymmetric", () => {
    for (const [l, s] of [[1n, 2n], [7n, 3n], [1_000_000n, 999_999n]] as const) expect(oiSkewPpm(l, s)).toBe(-oiSkewPpm(s, l));
  });
  it("caps the hourly rate at 1 bps (100 ppm) of price", () => {
    expect(fundingRatePpmPerHour(1n, 0n)).toBe(100n);
    expect(fundingRatePpmPerHour(0n, 1n)).toBe(-100n);
    expect(fundingAprPpm(1n, 0n)).toBe(876_000n);
  });
});

describe("fundingIndexDelta", () => {
  it("longs pay when longs dominate, shorts when shorts dominate", () => {
    expect(fundingIndexDelta(P, 2n, 1n, 3_600n) > 0n).toBe(true);
    expect(fundingIndexDelta(P, 1n, 2n, 3_600n) < 0n).toBe(true);
  });
  it("is 0 for dt <= 0 and balanced OI", () => {
    expect(fundingIndexDelta(P, 1n, 0n, 0n)).toBe(0n);
    expect(fundingIndexDelta(P, 1n, 0n, -60n)).toBe(0n);
    expect(fundingIndexDelta(P, 3n, 3n, 86_400n)).toBe(0n);
  });
  it("is linear in dt up to truncation", () => {
    const one = fundingIndexDelta(P, 3n, 1n, 3_600n);
    const two = fundingIndexDelta(P, 3n, 1n, 7_200n);
    expect(two - 2n * one >= 0n && two - 2n * one <= 1n).toBe(true);
  });
  it("rejects dt outside i64", () => {
    expect(() => fundingIndexDelta(P, 1n, 0n, 1n << 64n)).toThrow(FixedPointError);
  });
});

describe("projectFundingIndex", () => {
  it("matches one accrue_funding step and never moves backwards in time", () => {
    expect(projectFundingIndex(10n, 1_000n, 4_600n, P, 1n, 0n)).toBe(10n + fundingIndexDelta(P, 1n, 0n, 3_600n));
    expect(projectFundingIndex(10n, 1_000n, 1_000n, P, 1n, 0n)).toBe(10n);
    expect(projectFundingIndex(10n, 1_000n, 900n, P, 1n, 0n)).toBe(10n);
  });
});

describe("fundingOwed with live projection", () => {
  const market = { fundingIndex: 0n, lastFundingTs: 0n, openInterestLong: 3_000_000n, openInterestShort: 1_000_000n };
  it("a long pays and a short receives the same index move (rounding against both)", () => {
    const long = liveFundingOwed("LONG", 1_000_000n, 0n, market, P, 3_600n);
    const short = liveFundingOwed("SHORT", 1_000_000n, 0n, market, P, 3_600n);
    expect(long > 0n).toBe(true);
    expect(short < 0n).toBe(true);
    expect(long + short >= 0n && long + short <= 1n).toBe(true);
  });
  it("projectedFunding equals fundingOwed over a fresh index delta", () => {
    const d = fundingIndexDelta(P, 3_000_000n, 1_000_000n, 86_400n);
    expect(projectedFunding("LONG", 2_000_000n, P, 3_000_000n, 1_000_000n, 86_400n)).toBe(fundingOwed("LONG", 2_000_000n, 0n, d));
  });
});
