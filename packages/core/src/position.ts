/**
 * Position math (mirror of programs/astraea/src/math/position.rs, PLAN 4.1). bigint only.
 * pnl = sign * size * (mark - entry) / 1e6 (floor toward -inf);
 * equity = margin + pnl - fundingOwed; maintenance = ceil(size * mark * mmBps / (1e6 * 1e4)).
 *
 * Every function throws `FixedPointError` where the Rust counterpart returns None.
 * Parameters typed u64 / i128 in Rust are range-checked here.
 */
import type { Side } from "./types.js";
import {
  BPS_SCALE,
  FUNDING_MAX_BPS_PER_HOUR,
  FUNDING_SCALE,
  FixedPointError,
  PRICE_SCALE,
  PROB_SCALE,
  U64_MAX,
  assertI128,
  assertI64,
  assertU128,
  assertU64,
  divCeilSigned,
  divFloorSigned,
  mulDivCeil,
  mulDivFloor,
  mulDivFloorSigned,
} from "./fixed.js";

function sideSign(side: Side): bigint {
  if (side === "LONG") return 1n;
  if (side === "SHORT") return -1n;
  throw new FixedPointError(`invalid side: ${String(side)}`);
}

/** floor(size * price / 1e6), quote 1e6. */
export function notional(size: bigint, price: bigint): bigint {
  assertU64(size, "size");
  assertU64(price, "price");
  return mulDivFloor(size, price, PRICE_SCALE);
}

/** Signed unrealised PnL, floor toward -inf: floor(sign * size * (mark - entry) / 1e6). */
export function unrealizedPnl(side: Side, size: bigint, entryPrice: bigint, markPrice: bigint): bigint {
  const sign = sideSign(side);
  assertU64(size, "size");
  assertU64(entryPrice, "entryPrice");
  assertU64(markPrice, "markPrice");
  return mulDivFloorSigned(size, sign * (markPrice - entryPrice), PRICE_SCALE);
}

/** Funding owed (positive = trader pays): ceil(sign*size*(current-last)/FUNDING_SCALE). */
export function fundingOwed(
  side: Side,
  size: bigint,
  lastFundingIndex: bigint,
  currentFundingIndex: bigint,
): bigint {
  const sign = sideSign(side);
  assertU64(size, "size");
  assertI128(lastFundingIndex, "lastFundingIndex");
  assertI128(currentFundingIndex, "currentFundingIndex");
  const delta = assertI128(currentFundingIndex - lastFundingIndex, "index delta");
  const signedDelta = assertI128(sign * delta, "signed index delta");
  const p = assertI128(size * signedDelta, "size*delta");
  return assertI128(divCeilSigned(p, FUNDING_SCALE), "funding");
}

/** Open-interest skew (long - short) / (long + short), 1e6 = all long, truncated toward zero. */
export function oiSkewPpm(oiLong: bigint, oiShort: bigint): bigint {
  assertU64(oiLong, "oiLong");
  assertU64(oiShort, "oiShort");
  const total = oiLong + oiShort;
  if (total === 0n) return 0n;
  return ((oiLong - oiShort) * PROB_SCALE) / total;
}

/**
 * Funding index increment over `dt` seconds at `price`:
 * price * FUNDING_MAX_BPS_PER_HOUR * skew * dt / (1e4 * 3600 * 1e6), truncated toward zero.
 * Positive when longs dominate (longs pay).
 */
export function fundingIndexDelta(price: bigint, oiLong: bigint, oiShort: bigint, dt: bigint): bigint {
  assertU64(price, "price");
  assertI64(dt, "dt");
  if (dt <= 0n) return 0n;
  const n = assertI128(price * FUNDING_MAX_BPS_PER_HOUR * oiSkewPpm(oiLong, oiShort) * dt, "funding numerator");
  return n / (BPS_SCALE * 3_600n * PROB_SCALE);
}

/** Current hourly funding rate in parts per million of price (positive = longs pay). */
export function fundingRatePpmPerHour(oiLong: bigint, oiShort: bigint): bigint {
  return (FUNDING_MAX_BPS_PER_HOUR * 100n * oiSkewPpm(oiLong, oiShort)) / PROB_SCALE;
}

/** margin + pnl - fundingOwed (checked i128). */
export function equity(margin: bigint, pnl: bigint, fundingOwedAmt: bigint): bigint {
  assertU64(margin, "margin");
  assertI128(pnl, "pnl");
  assertI128(fundingOwedAmt, "fundingOwed");
  const s = assertI128(margin + pnl, "margin+pnl");
  return assertI128(s - fundingOwedAmt, "equity");
}

/** ceil(size * mark * mmBps / (1e6 * 1e4)) in one step; mmBps = mmBaseBps + mmAddonBps. */
export function maintenanceMargin(size: bigint, markPrice: bigint, mmBps: bigint): bigint {
  assertU64(size, "size");
  assertU64(markPrice, "markPrice");
  assertU64(mmBps, "mmBps");
  return mulDivCeil(size * markPrice, mmBps, PRICE_SCALE * BPS_SCALE);
}

/** ceil(size * price * imBps / (1e6 * 1e4)). */
export function initialMargin(size: bigint, price: bigint, imBps: bigint): bigint {
  assertU64(size, "size");
  assertU64(price, "price");
  assertU64(imBps, "imBps");
  return mulDivCeil(size * price, imBps, PRICE_SCALE * BPS_SCALE);
}

/** equity < maintenance (strict; exact signed-vs-unsigned comparison). */
export function isLiquidatable(equityAmt: bigint, maintenance: bigint): boolean {
  return equityAmt < maintenance;
}

/**
 * Price where equity == 0 (1e6). cushion = margin - fundingOwed (i128).
 * Long:  entry - ceil(cushion * 1e6 / size), floored at 0.
 * Short: entry + floor(cushion * 1e6 / size), floored at 0.
 * Throws if size == 0n or the result exceeds u64.
 */
export function bankruptcyPrice(
  side: Side,
  size: bigint,
  entryPrice: bigint,
  margin: bigint,
  fundingOwedAmt: bigint,
): bigint {
  sideSign(side);
  assertU64(size, "size");
  assertU64(entryPrice, "entryPrice");
  assertU64(margin, "margin");
  assertI128(fundingOwedAmt, "fundingOwed");
  if (size === 0n) throw new FixedPointError("bankruptcyPrice: size == 0");
  const cushion = assertI128(margin - fundingOwedAmt, "cushion");
  const scaled = assertI128(cushion * PRICE_SCALE, "cushion*1e6");
  let price: bigint;
  if (side === "LONG") {
    price = assertI128(entryPrice - divCeilSigned(scaled, size), "price");
  } else {
    price = assertI128(entryPrice + divFloorSigned(scaled, size), "price");
  }
  if (price < 0n) price = 0n;
  if (price > U64_MAX) throw new FixedPointError(`bankruptcyPrice exceeds u64: ${price}`);
  return price;
}

/** floor(notional * 1e6 / max(equity, 1n)); equity <= 0n treated as 1n. */
export function leverage1e6(notionalAmt: bigint, equityAmt: bigint): bigint {
  assertU128(notionalAmt, "notional");
  assertI128(equityAmt, "equity");
  const e = equityAmt < 1n ? 1n : equityAmt;
  return mulDivFloor(notionalAmt, PRICE_SCALE, e);
}

/**
 * New average entry when increasing on the same side, rounded in the protocol's favour (mirrors
 * Rust `new_entry_price`): LONG ceil((oldSize*oldEntry + addSize*price) / (oldSize + addSize)),
 * SHORT floor(..). Throws if total size is 0.
 */
export function newEntryPrice(side: Side, oldSize: bigint, oldEntry: bigint, addSize: bigint, price: bigint): bigint {
  assertU64(oldSize, "oldSize");
  assertU64(oldEntry, "oldEntry");
  assertU64(addSize, "addSize");
  assertU64(price, "price");
  const total = oldSize + addSize; // u128 in Rust, cannot overflow
  if (total === 0n) throw new FixedPointError("newEntryPrice: total size == 0");
  const num = assertU128(oldSize * oldEntry + addSize * price, "weighted sum");
  const q = num / total;
  return assertU64(side === "LONG" && num % total !== 0n ? q + 1n : q, "newEntryPrice");
}

/** Realised PnL of reducing by reduceSize at price (same rounding as unrealizedPnl). */
export function realizedPnlOnReduce(side: Side, reduceSize: bigint, entryPrice: bigint, price: bigint): bigint {
  return unrealizedPnl(side, reduceSize, entryPrice, price);
}
