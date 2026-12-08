// /trade view math. Fixed-point bigint only (price/quote/base 1e6, bps 1e4); rounding always
// against the trader (liquidation shown early, margin requirements rounded up). Mirrors the
// checks in programs/astraea/src/instructions/{open,modify,close}_position.rs.
import {
  BPS_SCALE,
  MAX_CONF_BPS,
  MAX_PRICE_AGE,
  MM_ADDON_MAX_BPS,
  PRICE_SCALE,
  U64_MAX,
  equity as equityOf,
  fundingOwed,
  initialMargin,
  isLiquidatable,
  leverage1e6,
  maintenanceMargin,
  mulDivCeil,
  newEntryPrice,
  notional,
  realizedPnlOnReduce,
  unrealizedPnl,
} from "@astraea/core";
import type { Side } from "@astraea/core";

/** Parse a user decimal string ("12.5") into a bigint at 10^decimals. null when invalid. */
export function parseDecimal(input: string, decimals = 6): bigint | null {
  const s = input.trim();
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") return null;
  const [ip = "", fp = ""] = s.split(".");
  if (fp.length > decimals) return null;
  const v = BigInt(ip === "" ? "0" : ip) * 10n ** BigInt(decimals) + BigInt((fp + "0".repeat(decimals)).slice(0, decimals) || "0");
  return v > U64_MAX ? null : v;
}

/** Display-only formatting of a 1e6-scaled value with thousands separators. */
export function fmt(x: bigint | null | undefined, decimals = 2, scale: bigint = PRICE_SCALE): string {
  if (x === null || x === undefined) return "";
  const neg = x < 0n;
  const abs = neg ? -x : x;
  const ip = abs / scale;
  const frac = ((abs % scale) * 10n ** BigInt(decimals)) / scale;
  const ipStr = ip.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const s = decimals > 0 ? `${ipStr}.${frac.toString().padStart(decimals, "0")}` : ipStr;
  return neg && (ip !== 0n || frac !== 0n) ? `-${s}` : s;
}

/** bps -> "5.25%". */
export const fmtBps = (bps: bigint): string => `${fmt(bps, 2, 100n)}%`;
/** prob 1e6 -> "2.10%". */
export const fmtProb = (p: bigint): string => `${fmt(p, 2, 10_000n)}%`;
/** leverage 1e6 -> "4.20x". */
export const fmtLev = (l: bigint): string => `${fmt(l, 2)}x`;

/** Taker fee, identical to the program: ceil(size * price * feeBps / 1e10). */
export function takerFee(size: bigint, price: bigint, feeBps: bigint): bigint {
  return mulDivCeil(size * price, feeBps, PRICE_SCALE * BPS_SCALE);
}

/**
 * Price at which equity == maintenance (mmBps), given cushion = margin - fundingOwed.
 * Long:  P = ceil((size*entry - cushion*1e6) * 1e4 / (size * (1e4 - mm)))  (rounded UP = earlier)
 * Short: P = floor((size*entry + cushion*1e6) * 1e4 / (size * (1e4 + mm))) (rounded DOWN = earlier)
 * Returns 0n for a long that cannot be liquidated by price alone, null when size == 0.
 */
export function liquidationPrice(side: Side, size: bigint, entry: bigint, cushion: bigint, mmBps: bigint): bigint | null {
  if (size <= 0n) return null;
  if (side === "LONG") {
    const num = size * entry - cushion * PRICE_SCALE;
    if (num <= 0n) return 0n;
    const den = size * (BPS_SCALE - mmBps);
    if (den <= 0n) return U64_MAX; // maintenance >= 100% of notional: always liquidatable
    return mulDivCeil(num, BPS_SCALE, den);
  }
  const num = size * entry + cushion * PRICE_SCALE;
  if (num <= 0n) return 0n;
  return (num * BPS_SCALE) / (size * (BPS_SCALE + mmBps));
}

/** Health = equity / maintenance in bps (10_000 = exactly at maintenance). null when no maintenance. */
export function healthBps(eq: bigint, maint: bigint): bigint | null {
  if (maint <= 0n) return null;
  if (eq <= 0n) return 0n;
  return (eq * BPS_SCALE) / maint;
}

export type HealthLevel = "safe" | "warn" | "danger" | "liquidatable";

export function healthLevel(eq: bigint, maint: bigint): HealthLevel {
  if (isLiquidatable(eq, maint)) return "liquidatable";
  const h = healthBps(eq, maint);
  if (h === null) return "safe";
  if (h < 12_500n) return "danger";
  if (h < 20_000n) return "warn";
  return "safe";
}

/** Market margin parameters the view needs. */
export interface MarketParams {
  imBps: bigint;
  mmBaseBps: bigint;
  mmAddonBps: bigint;
  mmAddonTargetBps: bigint;
  takerFeeBps: bigint;
  fundingIndex: bigint;
}

export interface PositionLike {
  side: Side;
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
  lastFundingIndex: bigint;
}

/** Live metrics of an open position at mark. */
export interface PositionMetrics {
  notional: bigint;
  pnl: bigint;
  funding: bigint;
  equity: bigint;
  mmBps: bigint;
  maintenance: bigint;
  /** Maintenance at base only (no add-on) and at base + MM_ADDON_MAX (worst case). */
  maintenanceBase: bigint;
  maintenanceWorst: bigint;
  /** Part of maintenance caused by the risk add-on. */
  addonMargin: bigint;
  health: bigint | null;
  level: HealthLevel;
  leverage: bigint;
  liqPrice: bigint | null;
  liqPriceBase: bigint | null;
  liqPriceWorst: bigint | null;
  /** Close now: equity after fee (fee capped at equity), what returns to the wallet. */
  closeFee: bigint;
  closePayout: bigint;
  /** True if the owner cannot close (equity < 0: bad debt, liquidation path). */
  bankrupt: boolean;
}

export function positionMetrics(p: PositionLike, m: MarketParams, mark: bigint): PositionMetrics {
  const mmBps = m.mmBaseBps + m.mmAddonBps;
  const worstBps = m.mmBaseBps + (m.mmAddonBps > MM_ADDON_MAX_BPS ? m.mmAddonBps : MM_ADDON_MAX_BPS);
  const pnl = unrealizedPnl(p.side, p.size, p.entryPrice, mark);
  const funding = fundingOwed(p.side, p.size, p.lastFundingIndex, m.fundingIndex);
  const eq = equityOf(p.margin, pnl, funding);
  const maint = maintenanceMargin(p.size, mark, mmBps);
  const maintBase = maintenanceMargin(p.size, mark, m.mmBaseBps);
  const maintWorst = maintenanceMargin(p.size, mark, worstBps);
  const cushion = p.margin - funding;
  const fee = takerFee(p.size, mark, m.takerFeeBps);
  const cappedFee = eq <= 0n ? 0n : fee < eq ? fee : eq;
  const n = notional(p.size, mark);
  return {
    notional: n,
    pnl,
    funding,
    equity: eq,
    mmBps,
    maintenance: maint,
    maintenanceBase: maintBase,
    maintenanceWorst: maintWorst,
    addonMargin: maint - maintBase,
    health: healthBps(eq, maint),
    level: healthLevel(eq, maint),
    leverage: leverage1e6(n, eq),
    liqPrice: liquidationPrice(p.side, p.size, p.entryPrice, cushion, mmBps),
    liqPriceBase: liquidationPrice(p.side, p.size, p.entryPrice, cushion, m.mmBaseBps),
    liqPriceWorst: liquidationPrice(p.side, p.size, p.entryPrice, cushion, worstBps),
    closeFee: cappedFee,
    closePayout: eq > cappedFee ? eq - cappedFee : 0n,
    bankrupt: eq < 0n,
  };
}

/** Pre-trade preview result. `error` mirrors the program's rejection (InsufficientMargin etc.). */
export interface Preview {
  ok: boolean;
  error: string | null;
  fee: bigint;
  newSize: bigint;
  newEntry: bigint;
  marginAfter: bigint;
  equityAfter: bigint;
  initialRequired: bigint;
  maintenanceAfter: bigint;
  leverage: bigint;
  liqPrice: bigint | null;
  liqPriceWorst: bigint | null;
  realized: bigint;
  health: bigint | null;
}

function worstBpsOf(m: MarketParams): bigint {
  return m.mmBaseBps + (m.mmAddonBps > MM_ADDON_MAX_BPS ? m.mmAddonBps : MM_ADDON_MAX_BPS);
}

/** open_position from flat: existing flat margin + deposit, fee from margin, IM and MM at mark. */
export function previewOpen(side: Side, size: bigint, deposit: bigint, flatMargin: bigint, m: MarketParams, mark: bigint): Preview {
  const mmBps = m.mmBaseBps + m.mmAddonBps;
  const margin = flatMargin + deposit;
  const fee = takerFee(size, mark, m.takerFeeBps);
  const marginAfter = margin >= fee ? margin - fee : 0n;
  const im = initialMargin(size, mark, m.imBps);
  const mm = maintenanceMargin(size, mark, mmBps);
  let error: string | null = null;
  if (size <= 0n) error = "Size must be greater than 0.";
  else if (margin < fee) error = "Margin does not cover the taker fee.";
  else if (marginAfter < im) error = `Margin after fee is below initial margin (${fmtBps(m.imBps)} of notional).`;
  else if (isLiquidatable(marginAfter, mm)) error = "Margin after fee is below maintenance (base + add-on).";
  return {
    ok: error === null,
    error,
    fee,
    newSize: size,
    newEntry: mark,
    marginAfter,
    equityAfter: marginAfter,
    initialRequired: im + fee,
    maintenanceAfter: mm,
    leverage: leverage1e6(notional(size, mark), marginAfter),
    liqPrice: size > 0n ? liquidationPrice(side, size, mark, marginAfter, mmBps) : null,
    liqPriceWorst: size > 0n ? liquidationPrice(side, size, mark, marginAfter, worstBpsOf(m)) : null,
    realized: 0n,
    health: healthBps(marginAfter, mm),
  };
}

/** modify_position: funding settled into margin first, then increase (IM + MM) or reduce (MM). */
export function previewModify(p: PositionLike, delta: bigint, m: MarketParams, mark: bigint): Preview {
  const mmBps = m.mmBaseBps + m.mmAddonBps;
  const owed = fundingOwed(p.side, p.size, p.lastFundingIndex, m.fundingIndex);
  let marginI = p.margin - owed;
  let error: string | null = null;
  let fee = 0n;
  let newSize = p.size;
  let newEntry = p.entryPrice;
  let realized = 0n;
  let im = 0n;
  if (delta === 0n) error = "Size change must not be 0.";
  else if (marginI < 0n) error = "Owed funding exceeds margin.";
  else if (delta > 0n) {
    fee = takerFee(delta, mark, m.takerFeeBps);
    marginI -= fee;
    newSize = p.size + delta;
    newEntry = newEntryPrice(p.side, p.size, p.entryPrice, delta, mark);
    if (marginI < 0n) error = "Margin does not cover the taker fee.";
    else {
      im = initialMargin(newSize, mark, m.imBps);
      const eq = marginI + unrealizedPnl(p.side, newSize, newEntry, mark);
      if (eq < 0n || eq < im) error = `Equity after increase is below initial margin (${fmtBps(m.imBps)}).`;
      else if (isLiquidatable(eq, maintenanceMargin(newSize, mark, mmBps))) error = "Equity after increase is below maintenance.";
    }
  } else {
    const reduce = -delta;
    if (reduce > p.size) error = "Cannot reduce by more than the position size (close it instead).";
    else {
      realized = realizedPnlOnReduce(p.side, reduce, p.entryPrice, mark);
      fee = takerFee(reduce, mark, m.takerFeeBps);
      marginI = marginI + realized - fee;
      newSize = p.size - reduce;
      newEntry = newSize === 0n ? 0n : p.entryPrice;
      if (marginI < 0n) error = "Reduce would leave negative margin (position is bankrupt).";
      else if (newSize > 0n) {
        const eq = marginI + unrealizedPnl(p.side, newSize, newEntry, mark);
        if (isLiquidatable(eq, maintenanceMargin(newSize, mark, mmBps))) error = "Remaining position would be below maintenance.";
      }
    }
  }
  const marginAfter = marginI > 0n ? marginI : 0n;
  const pnlAfter = newSize > 0n && newEntry > 0n ? unrealizedPnl(p.side, newSize, newEntry, mark) : 0n;
  const eqAfter = marginI + pnlAfter;
  const mmAfter = newSize > 0n ? maintenanceMargin(newSize, mark, mmBps) : 0n;
  return {
    ok: error === null,
    error,
    fee,
    newSize,
    newEntry,
    marginAfter,
    equityAfter: eqAfter,
    initialRequired: im,
    maintenanceAfter: mmAfter,
    leverage: newSize > 0n ? leverage1e6(notional(newSize, mark), eqAfter) : 0n,
    liqPrice: newSize > 0n ? liquidationPrice(p.side, newSize, newEntry, marginAfter, mmBps) : null,
    liqPriceWorst: newSize > 0n ? liquidationPrice(p.side, newSize, newEntry, marginAfter, worstBpsOf(m)) : null,
    realized,
    health: healthBps(eqAfter, mmAfter),
  };
}

/** Oracle freshness / confidence status, same thresholds as the program. */
export interface OracleStatus {
  ageSecs: bigint;
  stale: boolean;
  confBps: bigint;
  confTooWide: boolean;
}

export function oracleStatus(price: bigint, conf: bigint, publishTs: bigint, nowSecs: bigint): OracleStatus {
  const age = nowSecs - publishTs;
  const confBps = price > 0n ? (conf * BPS_SCALE) / price : BPS_SCALE;
  return {
    ageSecs: age < 0n ? 0n : age,
    stale: publishTs + MAX_PRICE_AGE < nowSecs,
    confBps,
    confTooWide: price <= 0n || conf * BPS_SCALE > price * MAX_CONF_BPS,
  };
}
