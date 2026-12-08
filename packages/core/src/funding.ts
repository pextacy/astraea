/**
 * Funding projections for display and tooling (mirror of `Market::accrue_funding` in
 * programs/astraea/src/state.rs). The program only moves the index when a transaction touches the
 * market; these helpers show what the index, a rate or a position's funding is "right now".
 * bigint fixed-point: price 1e6, funding index FUNDING_SCALE (1e6), rates in ppm of price.
 */
import type { Side } from "./types.js";
import { FUNDING_CARRY_MAX_SECS, FUNDING_SCALE, assertI128, assertI64 } from "./fixed.js";
import { fundingIndexDelta, fundingOwed, fundingRatePpmPerHour } from "./position.js";

export const HOURS_PER_YEAR = 8_760n;

/**
 * Exactly `Market::accrue_funding`: the stored index and clock after an accrual at `now`. The clock
 * stays put while a skewed market's delta truncates to 0 (for under FUNDING_CARRY_MAX_SECS), so
 * frequent calls cannot round funding away.
 */
export function accrueFunding(
  market: { fundingIndex: bigint; lastFundingTs: bigint; openInterestLong: bigint; openInterestShort: bigint },
  price: bigint,
  now: bigint,
): { fundingIndex: bigint; lastFundingTs: bigint } {
  const dt = now - market.lastFundingTs;
  const kept = { fundingIndex: market.fundingIndex, lastFundingTs: market.lastFundingTs };
  if (dt <= 0n) return kept;
  const delta = fundingIndexDelta(price, market.openInterestLong, market.openInterestShort, dt);
  if (delta === 0n && market.openInterestLong !== market.openInterestShort && dt < FUNDING_CARRY_MAX_SECS) return kept;
  return { fundingIndex: assertI128(market.fundingIndex + delta, "funding index"), lastFundingTs: now };
}

/**
 * Funding index after accruing from `lastFundingTs` to `now` at `price` with the current open
 * interest (exactly what `accrue_funding` would store; unchanged when now <= lastFundingTs).
 */
export function projectFundingIndex(
  fundingIndex: bigint,
  lastFundingTs: bigint,
  now: bigint,
  price: bigint,
  oiLong: bigint,
  oiShort: bigint,
): bigint {
  assertI128(fundingIndex, "fundingIndex");
  assertI64(lastFundingTs, "lastFundingTs");
  assertI64(now, "now");
  const dt = now - lastFundingTs;
  if (dt <= 0n) return fundingIndex;
  return assertI128(fundingIndex + fundingIndexDelta(price, oiLong, oiShort, dt), "funding index");
}

/** Funding a position owes at `now` including the not-yet-accrued part (positive = trader pays). */
export function liveFundingOwed(
  side: Side,
  size: bigint,
  lastPositionIndex: bigint,
  market: { fundingIndex: bigint; lastFundingTs: bigint; openInterestLong: bigint; openInterestShort: bigint },
  price: bigint,
  now: bigint,
): bigint {
  const idx = projectFundingIndex(market.fundingIndex, market.lastFundingTs, now, price, market.openInterestLong, market.openInterestShort);
  return fundingOwed(side, size, lastPositionIndex, idx);
}

/** Annualised funding rate in ppm of price (hourly rate * 8760; positive = longs pay). */
export function fundingAprPpm(oiLong: bigint, oiShort: bigint): bigint {
  return fundingRatePpmPerHour(oiLong, oiShort) * HOURS_PER_YEAR;
}

/**
 * Funding (quote 1e6) a position of `size` would pay over `secs` at `price` if open interest stayed
 * as it is (positive = pays). Projection only: OI changes move the rate.
 */
export function projectedFunding(side: Side, size: bigint, price: bigint, oiLong: bigint, oiShort: bigint, secs: bigint): bigint {
  const delta = fundingIndexDelta(price, oiLong, oiShort, secs);
  return fundingOwed(side, size, 0n, delta);
}

/** Index units per FUNDING_SCALE, re-exported for callers that format index values. */
export const FUNDING_INDEX_SCALE = FUNDING_SCALE;
