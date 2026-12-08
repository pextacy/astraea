/**
 * What-if helpers for traders (display and planning only, never used by the program):
 * break-even price, a price-move scenario grid, position sizing by risk and ADL-insurance sizing.
 * bigint fixed-point like the rest of the package: price/quote/base 1e6, bps 1e4, probability 1e6.
 */
import type { Side } from "./types.js";
import { BPS_SCALE, FixedPointError, PRICE_SCALE, PROB_SCALE, mulDivCeil, mulDivFloor } from "./fixed.js";
import { equity, maintenanceMargin, notional, unrealizedPnl } from "./position.js";

/**
 * Exit price at which closing the whole position returns exactly its margin: unrealised PnL covers
 * funding owed, fees already paid (`sunkFees`) and the taker fee charged on the closing notional.
 * Rounded against the trader (LONG up, SHORT down). Null when no such price exists (SHORT whose
 * costs exceed the entry value).
 */
export function breakEvenPrice(side: Side, size: bigint, entryPrice: bigint, fundingOwedAmt: bigint, takerFeeBps: bigint, sunkFees = 0n): bigint | null {
  if (size <= 0n) throw new FixedPointError("breakEvenPrice: size must be > 0");
  if (takerFeeBps < 0n || takerFeeBps >= BPS_SCALE) throw new FixedPointError("breakEvenPrice: fee out of range");
  const costs = fundingOwedAmt + sunkFees; // quote 1e6, may be negative (funding received)
  if (side === "LONG") {
    // size*(P-E)/1e6 - size*P*f/1e10 = costs  =>  P = (size*E + costs*1e6) * 1e4 / (size*(1e4 - f))
    const num = (size * entryPrice + costs * PRICE_SCALE) * BPS_SCALE;
    if (num <= 0n) return 0n;
    return mulDivCeil(num, 1n, size * (BPS_SCALE - takerFeeBps));
  }
  // size*(E-P)/1e6 - size*P*f/1e10 = costs  =>  P = (size*E - costs*1e6) * 1e4 / (size*(1e4 + f))
  const num = (size * entryPrice - costs * PRICE_SCALE) * BPS_SCALE;
  if (num <= 0n) return null;
  return mulDivFloor(num, 1n, size * (BPS_SCALE + takerFeeBps));
}

export interface ScenarioRow {
  /** Price move from mark in bps (signed). */
  moveBps: bigint;
  price: bigint;
  pnl: bigint;
  equity: bigint;
  maintenance: bigint;
  /** equity / maintenance in bps (10_000 = exactly at maintenance); null when maintenance is 0. */
  healthBps: bigint | null;
  liquidatable: boolean;
}

/**
 * Position state at `mark * (1 + move)` for each move (bps, signed). Funding owed is held constant
 * and the maintenance rate is `mmBps` (base + current add-on).
 */
export function priceScenarios(
  side: Side,
  size: bigint,
  entryPrice: bigint,
  margin: bigint,
  fundingOwedAmt: bigint,
  mmBps: bigint,
  mark: bigint,
  movesBps: readonly bigint[],
): ScenarioRow[] {
  return movesBps.map((moveBps) => {
    let price = (mark * (BPS_SCALE + moveBps)) / BPS_SCALE;
    if (price < 1n) price = 1n;
    const pnl = unrealizedPnl(side, size, entryPrice, price);
    const eq = equity(margin, pnl, fundingOwedAmt);
    const maint = maintenanceMargin(size, price, mmBps);
    return {
      moveBps,
      price,
      pnl,
      equity: eq,
      maintenance: maint,
      healthBps: maint === 0n ? null : (eq * BPS_SCALE) / maint,
      liquidatable: eq < maint,
    };
  });
}

/** Default grid: -20% .. +20%. */
export const DEFAULT_SCENARIO_MOVES_BPS: readonly bigint[] = [-2_000n, -1_000n, -500n, -200n, 0n, 200n, 500n, 1_000n, 2_000n];

/**
 * Base size (1e6) so that hitting `stopPrice` from `entryPrice` loses `riskAmount` (quote 1e6),
 * rounded down. Null when entry == stop.
 */
export function sizeForRisk(riskAmount: bigint, entryPrice: bigint, stopPrice: bigint): bigint | null {
  const dist = entryPrice > stopPrice ? entryPrice - stopPrice : stopPrice - entryPrice;
  if (dist === 0n || riskAmount <= 0n) return null;
  return mulDivFloor(riskAmount, PRICE_SCALE, dist);
}

/** Leverage (1e6) of a position of `size` at `price` backed by `margin`; null when margin is 0. */
export function leverageOf(size: bigint, price: bigint, margin: bigint): bigint | null {
  if (margin <= 0n) return null;
  return mulDivFloor(notional(size, price), PRICE_SCALE, margin);
}

/**
 * YES tokens (1e6, each pays 1 USDC on YES) so that the payout minus their cost equals `cover`
 * (quote 1e6) at YES price `p1e6`: n = cover / (1 - p), rounded up. Null when p >= 100%.
 */
export function yesHedgeSize(cover: bigint, p1e6: bigint): bigint | null {
  if (p1e6 < 0n || p1e6 >= PROB_SCALE) return null;
  if (cover <= 0n) return 0n;
  return mulDivCeil(cover, PROB_SCALE, PROB_SCALE - p1e6);
}

export interface YesValue {
  /** Cost of `tokens` YES at price p (quote 1e6). */
  cost: bigint;
  /** Payout if YES (quote 1e6) = tokens. */
  payout: bigint;
  /** Net if YES / if NO. */
  netIfYes: bigint;
  netIfNo: bigint;
  /** Expected value at the trader's own probability q (quote 1e6, signed). */
  expected: bigint;
}

/** Value of `tokens` YES bought at market price p, judged at the trader's own probability q. Fees and slippage ignored. */
export function yesValue(tokens: bigint, p1e6: bigint, q1e6: bigint): YesValue {
  const cost = mulDivCeil(tokens, p1e6, PROB_SCALE);
  const payout = tokens;
  const expected = (tokens * q1e6) / PROB_SCALE - cost;
  return { cost, payout, netIfYes: payout - cost, netIfNo: -cost, expected };
}

/**
 * Distance from `mark` to `liquidationPrice` in bps of mark, signed so that positive means room left
 * (LONG: mark above the liquidation price, SHORT: below). Null when either price is missing or 0.
 */
export function liquidationDistanceBps(side: Side, mark: bigint, liquidationPrice: bigint | null): bigint | null {
  if (liquidationPrice === null || mark <= 0n || liquidationPrice <= 0n) return null;
  const diff = side === "LONG" ? mark - liquidationPrice : liquidationPrice - mark;
  return (diff * BPS_SCALE) / mark;
}

/**
 * Margin (quote 1e6) to add so that equity / maintenance reaches `targetHealthBps`
 * (10_000 = exactly at maintenance), rounded up. Adding margin does not change maintenance.
 * 0 when already there; null when maintenance is 0 (flat position).
 */
export function marginToReachHealth(equityAmt: bigint, maintenance: bigint, targetHealthBps: bigint): bigint | null {
  if (maintenance <= 0n) return null;
  if (targetHealthBps <= 0n) throw new FixedPointError("marginToReachHealth: target must be > 0");
  const need = mulDivCeil(maintenance, targetHealthBps, BPS_SCALE) - equityAmt;
  return need > 0n ? need : 0n;
}
