// Derived, display-side numbers computed with @astraea/core (the same deterministic math as the program).
import {
  bankruptcyPrice,
  candidateLeverage1e6,
  equity as equityOf,
  fundingOwed,
  i80f48ToProb1e6,
  insuranceFeeShareBps,
  isLiquidatable,
  keyToHex,
  leverage1e6,
  maintenanceMargin,
  notional as notionalOf,
  pmYesProbability1e6,
  proRataWeight,
  queueScore,
  rankQueue,
  targetAddonBps,
  twap,
  unrealizedPnl,
  DEFAULT_RISK_PARAMS,
  type AdlRule,
  type Candidate,
  type Side,
} from "@astraea/core";
import type { MarketView, PmMarketView, PositionView, RiskWindowView } from "./accounts";

export interface PositionMetrics {
  notional: bigint;
  pnl: bigint;
  funding: bigint;
  equity: bigint;
  /** Maintenance margin at the effective rate (base + risk add-on). */
  maintenance: bigint;
  /** Maintenance margin at the base rate only (what it would be without the market signal). */
  maintenanceBase: bigint;
  /** Extra maintenance caused by the ADL-risk add-on. */
  addonCharge: bigint;
  leverage1e6: bigint;
  liquidatable: boolean;
  bankruptcyPrice: bigint | null;
  /** Mark price at which equity == maintenance (approximate, integer search), null if flat. */
  liquidationPrice: bigint | null;
}

/** Full margin picture for one position at `mark` (1e6). Throws FixedPointError on overflow. */
export function positionMetrics(pos: PositionView, market: MarketView, mark: bigint): PositionMetrics {
  const size = pos.size;
  const notional = notionalOf(size, mark);
  const pnl = unrealizedPnl(pos.side, size, pos.entryPrice, mark);
  const funding = fundingOwed(pos.side, size, pos.lastFundingIndex, market.fundingIndex);
  const eq = equityOf(pos.margin, pnl, funding);
  const maintenance = maintenanceMargin(size, mark, market.mmEffectiveBps);
  const maintenanceBase = maintenanceMargin(size, mark, market.mmBaseBps);
  const lev = leverage1e6(notional, eq);
  let bk: bigint | null = null;
  if (size > 0n) {
    try {
      bk = bankruptcyPrice(pos.side, size, pos.entryPrice, pos.margin, funding);
    } catch {
      bk = null;
    }
  }
  return {
    notional,
    pnl,
    funding,
    equity: eq,
    maintenance,
    maintenanceBase,
    addonCharge: maintenance - maintenanceBase,
    leverage1e6: lev,
    liquidatable: size > 0n && isLiquidatable(eq, maintenance),
    bankruptcyPrice: bk,
    liquidationPrice: size > 0n ? liquidationPrice(pos, market) : null,
  };
}

/**
 * Smallest-move mark price at which the position becomes liquidatable, found by binary search
 * over integer prices with the exact core predicate. Null if none within [1, 2 * entry * 10].
 */
export function liquidationPrice(pos: PositionView, market: MarketView): bigint | null {
  if (pos.size === 0n || pos.entryPrice === 0n) return null;
  const liq = (mark: bigint): boolean => {
    try {
      const pnl = unrealizedPnl(pos.side, pos.size, pos.entryPrice, mark);
      const f = fundingOwed(pos.side, pos.size, pos.lastFundingIndex, market.fundingIndex);
      return isLiquidatable(equityOf(pos.margin, pnl, f), maintenanceMargin(pos.size, mark, market.mmEffectiveBps));
    } catch {
      return true;
    }
  };
  const entry = pos.entryPrice;
  if (liq(entry)) return entry;
  if (pos.side === "LONG") {
    // Liquidatable for low prices: find the highest price p < entry with liq(p).
    if (!liq(1n)) return null;
    let lo = 1n; // liq(lo)
    let hi = entry; // !liq(hi)
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (liq(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  let lo = entry; // !liq(lo)
  let hi = entry * 20n;
  if (!liq(hi)) return null;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (liq(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

export interface LedgerRow {
  position: PositionView;
  candidate: Candidate;
  /** 1-based ADL rank within its side (QUEUE order for QUEUE markets, weight order otherwise). */
  rank: number;
  /** QUEUE score or PRO_RATA_RISK weight, depending on rule. */
  score: bigint;
  leverage1e6: bigint;
  /** Share of total ranked weight, 1e6 = 100% (pro-rata intuition, informational for QUEUE). */
  share1e6: bigint;
}

export interface SideLedger {
  /** Side whose profitable positions would be deleveraged (opposite of the bankrupt side). */
  side: Side;
  rule: AdlRule;
  rows: LedgerRow[];
  totalPnl: bigint;
}

/** ADL candidate for a profitable position (pnl > 0), else null. Mirrors the program's candidate build. */
export function toCandidate(pos: PositionView, market: MarketView, mark: bigint): Candidate | null {
  if (pos.size === 0n) return null;
  const pnl = unrealizedPnl(pos.side, pos.size, pos.entryPrice, mark);
  if (pnl <= 0n) return null;
  const f = fundingOwed(pos.side, pos.size, pos.lastFundingIndex, market.fundingIndex);
  const eq = equityOf(pos.margin, pnl, f);
  return {
    key: keyToHex(pos.address.toBase58()),
    pnl,
    margin: pos.margin,
    equity: eq < 0n ? 0n : eq,
    notional: notionalOf(pos.size, mark),
  };
}

/** Public ADL ledger for one side: who gets hit first, and how hard, under the market's rule. */
export function sideLedger(positions: PositionView[], market: MarketView, mark: bigint, side: Side): SideLedger {
  const pairs: { position: PositionView; candidate: Candidate }[] = [];
  for (const p of positions) {
    if (p.side !== side) continue;
    const c = toCandidate(p, market, mark);
    if (c) pairs.push({ position: p, candidate: c });
  }
  const cands = pairs.map((x) => x.candidate);
  const rule = market.adlRule;
  const scores = cands.map((c) => (rule === "QUEUE" ? queueScore(c) : proRataWeight(c)));
  const order = rule === "QUEUE" ? rankQueue(cands) : rankByScore(cands, scores);
  const totalWeight = scores.reduce((a, b) => a + b, 0n);
  const rows: LedgerRow[] = order.map((i, r) => ({
    position: pairs[i]!.position,
    candidate: cands[i]!,
    rank: r + 1,
    score: scores[i]!,
    leverage1e6: candidateLeverage1e6(cands[i]!),
    share1e6: totalWeight > 0n ? (scores[i]! * 1_000_000n) / totalWeight : 0n,
  }));
  return { side, rule, rows, totalPnl: cands.reduce((a, c) => a + c.pnl, 0n) };
}

function rankByScore(cands: Candidate[], scores: bigint[]): number[] {
  return cands
    .map((_, i) => i)
    .sort((a, b) => {
      if (scores[a]! !== scores[b]!) return scores[a]! > scores[b]! ? -1 : 1;
      return cands[a]!.key < cands[b]!.key ? -1 : cands[a]!.key > cands[b]!.key ? 1 : a - b;
    });
}

/** pm-AMM implied YES probability (1e6). Null if no liquidity yet and no usable initial price. */
export function pmYesProbability(pm: PmMarketView): bigint | null {
  if (pm.resolved) return pm.winningSide === 1 ? 1_000_000n : pm.winningSide === 2 ? 0n : null;
  if (pm.lZero === 0n) {
    try {
      return pm.initialPrice > 0n ? i80f48ToProb1e6(pm.initialPrice) : null;
    } catch {
      return null;
    }
  }
  return pmYesProbability1e6(pm.lZero, pm.reserveYes, pm.reserveNo, pm.endTs, pm.lastAccrualTs);
}

export interface RiskSignal {
  /** TWAP over the window (1e6), null without samples. */
  twap1e6: bigint | null;
  /** Add-on the engine is steering toward at this TWAP. */
  targetAddonBps: bigint;
  /** Insurance-fund fee share at this TWAP. */
  feeInsBps: bigint;
}

/** Recompute the risk-engine signal client-side from a window's samples (matches update_risk_addon). */
export function riskSignal(window: RiskWindowView, nowSecs: bigint): RiskSignal {
  const p = DEFAULT_RISK_PARAMS;
  const t = twap(window.samples, nowSecs, p.twapWindowSecs);
  const prob = t ?? 0n;
  return {
    twap1e6: t,
    targetAddonBps: targetAddonBps(prob, p.p0, p.mmAddonMaxBps),
    feeInsBps: insuranceFeeShareBps(prob, p.p0, p.feeInsBaseBps, p.feeInsMaxBps),
  };
}

export const nowSecs = (): bigint => BigInt(Math.floor(Date.now() / 1000));
