/**
 * Risk engine + pm-AMM implied probability (mirror of programs/astraea/src/math/risk.rs, PLAN 4.6).
 * bigint only, integer-only algorithms; every division is TRUNCATING (bigint `/` == Rust integer
 * `/` on i128/u128), so the Rust mirror is bit-identical when it follows the same steps.
 * Golden vectors: fixtures/golden/risk.json.
 */
import { FixedPointError, PROB_SCALE, U128_MAX, isqrt } from "./fixed.js";
import type { RiskParams, TwapSample } from "./types.js";

// DOCS section 5 constants (+ Astraea defaults), mirror of constants.rs.
export const MAX_PRICE_AGE = 30n;
export const MAX_CONF_BPS = 50n;
export const MM_BASE_BPS = 500n;
export const IM_BASE_BPS = 1_000n;
export const MM_ADDON_MAX_BPS = 300n;
export const MAX_ADDON_STEP_BPS = 25n;
export const ADDON_STEP_SECS = 300n;
export const P0 = 20_000n;
export const TWAP_WINDOW = 1_800n;
export const TWAP_SAMPLES = 32;
export const MIN_SAMPLE_INTERVAL_SECS = 60n;
export const RISK_WINDOW_SECS = 86_400n;
export const ADL_BATCH = 8;
export const TAKER_FEE_BPS = 5n;
export const FEE_INS_BASE_BPS = 2_000n;
export const FEE_INS_MAX_BPS = 5_000n;
// Liquidation forfeits all positive residual equity to insurance; there is no separate penalty rate.
export const PM_PROB_MIN = 100n;
export const PM_PROB_MAX = 999_900n;
const I80F48_ONE = 1n << 48n;

export const DEFAULT_RISK_PARAMS: RiskParams = {
  p0: P0,
  mmBaseBps: MM_BASE_BPS,
  mmAddonMaxBps: MM_ADDON_MAX_BPS,
  maxAddonStepBps: MAX_ADDON_STEP_BPS,
  addonStepSecs: ADDON_STEP_SECS,
  twapWindowSecs: TWAP_WINDOW,
  feeInsBaseBps: FEE_INS_BASE_BPS,
  feeInsMaxBps: FEE_INS_MAX_BPS,
};

// ---------------------------------------------------------------------------------------------
// TWAP
// ---------------------------------------------------------------------------------------------

/**
 * Time-weighted average probability (1e6) over `[now - windowSecs, now]`, exactly as risk.rs `twap`:
 * - `samples` are chronological (oldest first); samples with `ts > now` are ignored.
 * - Sample i holds from `ts_i` until the next VALID sample's ts (the last valid one until `now`).
 * - Each segment is clipped to start at `now - windowSecs`; dt_i = max(0, end - max(ts_i, start)).
 * - Result = floor(sum(prob_i * dt_i) / sum(dt_i)).
 * - null if no sample has ts <= now. If sum(dt) == 0: if exactly one sample has ts == now, its
 *   prob; otherwise null.
 */
export function twap(samples: TwapSample[], now: bigint, windowSecs: bigint): bigint | null {
  const valid = samples.filter((s) => s.ts <= now);
  if (valid.length === 0) return null;
  const start = now - windowSecs;
  let weighted = 0n;
  let covered = 0n;
  for (let i = 0; i < valid.length; i++) {
    const s = valid[i]!;
    const end = i + 1 < valid.length ? valid[i + 1]!.ts : now;
    const begin = s.ts > start ? s.ts : start;
    const dt = end > begin ? end - begin : 0n;
    if (dt === 0n) continue;
    weighted += s.prob * dt;
    covered += dt;
  }
  if (covered === 0n) {
    const atNow = valid.filter((s) => s.ts === now);
    return atNow.length === 1 ? atNow[0]!.prob : null;
  }
  return weighted / covered;
}

/**
 * True iff the valid samples (ts <= now) cover the whole window `[now - windowSecs, now]`: some
 * valid sample has `ts <= now - windowSecs`. Mirrors risk.rs `twap_covers_window`.
 */
export function twapCoversWindow(samples: TwapSample[], now: bigint, windowSecs: bigint): boolean {
  const start = now - windowSecs;
  return samples.some((s) => s.ts <= now && s.ts <= start);
}

/**
 * TWAP used by the risk add-on (`update_risk_addon`): `twap(..)` if `twapCoversWindow(..)`, else
 * null. Mirrors risk.rs `addon_twap`.
 */
export function addonTwap(samples: TwapSample[], now: bigint, windowSecs: bigint): bigint | null {
  if (!twapCoversWindow(samples, now, windowSecs)) return null;
  return twap(samples, now, windowSecs);
}

// ---------------------------------------------------------------------------------------------
// Add-on and fee share
// ---------------------------------------------------------------------------------------------

/**
 * risk.rs `ramp`: floor(span * (p - p0) / (1e6 - p0)) for p > p0, else 0; p capped at 1e6, the
 * result capped at span. Returns 0 when p0 >= 1e6.
 */
function ramp(p: bigint, p0: bigint, span: bigint): bigint {
  if (p0 >= PROB_SCALE || p <= p0) return 0n;
  const pc = p < PROB_SCALE ? p : PROB_SCALE;
  const r = (span * (pc - p0)) / (PROB_SCALE - p0);
  return r < span ? r : span;
}

/**
 * Target add-on (bps), risk.rs `target_addon_bps`: 0 if p <= p0 or p0 >= 1e6;
 * else min(addonMax, floor(addonMax * (min(p, 1e6) - p0) / (1e6 - p0))).
 */
export function targetAddonBps(pTwap: bigint, p0: bigint, addonMaxBps: bigint): bigint {
  return ramp(pTwap, p0, addonMaxBps);
}

/** Move current toward target by at most maxStep (never past the target, never below 0). */
export function stepAddon(currentBps: bigint, targetBps: bigint, maxStepBps: bigint): bigint {
  if (targetBps > currentBps) {
    const up = currentBps + maxStepBps;
    return up < targetBps ? up : targetBps;
  }
  if (targetBps < currentBps) {
    const down = currentBps > maxStepBps ? currentBps - maxStepBps : 0n;
    return down > targetBps ? down : targetBps;
  }
  return currentBps;
}

/** now - lastUpdateTs >= stepSecs (Rust computes in i128, no overflow). */
export function canStep(lastUpdateTs: bigint, now: bigint, stepSecs: bigint): boolean {
  return now - lastUpdateTs >= stepSecs;
}

/**
 * Insurance fee share (bps of fees), risk.rs `insurance_fee_share_bps`:
 * span = max(feeMax - feeBase, 0); min(feeMax, feeBase + ramp(p, p0, span)).
 * The feeMax cap always applies (a misconfigured feeBase > feeMax returns feeMax).
 */
export function insuranceFeeShareBps(pTwap: bigint, p0: bigint, feeBaseBps: bigint, feeMaxBps: bigint): bigint {
  const span = feeMaxBps > feeBaseBps ? feeMaxBps - feeBaseBps : 0n;
  const v = feeBaseBps + ramp(pTwap, p0, span);
  return v < feeMaxBps ? v : feeMaxBps;
}

// ---------------------------------------------------------------------------------------------
// Normal CDF (integer-only), bit-identical port of risk.rs
// ---------------------------------------------------------------------------------------------

/** Internal scale of the CDF computation (1e12). */
const S = 1_000_000_000_000n;
/** 1/sqrt(2) at 1e12. */
const INV_SQRT2_S = 707_106_781_187n;
/** e^-1 at 1e12. */
const E_INV_S = 367_879_441_171n;
/** Abramowitz-Stegun 7.1.26 constants at 1e12. */
const AS_P = 327_591_100_000n;
const AS_A1 = 254_829_592_000n;
const AS_A2 = -284_496_736_000n;
const AS_A3 = 1_421_413_741_000n;
const AS_A4 = -1_453_152_027_000n;
const AS_A5 = 1_061_405_429_000n;
/** |z| at or above 8 saturates. */
const Z_SAT_1E6 = 8_000_000n;
/** Taylor terms for e^f, f in [0, 1). */
const EXP_TERMS = 18n;

/**
 * e^-y at scale S for y >= 0 at scale S (risk.rs `exp_neg_s`): n = y / S, f = y % S;
 * e^f = sum_{k=0..18} f^k/k! with term = term * f / S / k; r = S*S / sum; then n times
 * r = r * E_INV_S / S (stopping early at r == 0).
 */
function expNegS(y: bigint): bigint {
  const n = y / S;
  const f = y % S;
  let term = S;
  let sum = S;
  for (let k = 1n; k <= EXP_TERMS; k++) {
    term = (term * f) / S / k;
    sum += term;
  }
  let r = (S * S) / sum;
  for (let i = 0n; i < n && r > 0n; i++) r = (r * E_INV_S) / S;
  return r;
}

/**
 * Phi(z) at 1e6 with z scaled 1e6; bit-identical to risk.rs norm_cdf_1e6 (S = 1e12, truncating):
 * 1. a = |z|; if a >= 8e6 the tail q = 0.
 * 2. x = a * 1e6 * INV_SQRT2_S / S
 * 3. t = S*S / (S + AS_P * x / S)
 * 4. acc = A5; acc = acc*t/S + A4; ... + A1; poly = acc*t/S
 * 5. e = expNegS(x*x/S)
 * 6. erfc = max(poly*e/S, 0); q = min((erfc/2 + 500_000) / 1_000_000, 500_000)
 * 7. Phi = 1e6 - q if z >= 0, else q.
 */
export function normCdf1e6(z1e6: bigint): bigint {
  const neg = z1e6 < 0n;
  const a = neg ? -z1e6 : z1e6;
  let q = 0n;
  if (a < Z_SAT_1E6) {
    const x = (a * 1_000_000n * INV_SQRT2_S) / S;
    const t = (S * S) / (S + (AS_P * x) / S);
    let acc = AS_A5;
    acc = (acc * t) / S + AS_A4;
    acc = (acc * t) / S + AS_A3;
    acc = (acc * t) / S + AS_A2;
    acc = (acc * t) / S + AS_A1;
    const poly = (acc * t) / S;
    const e = expNegS((x * x) / S);
    let erfc = (poly * e) / S;
    if (erfc < 0n) erfc = 0n;
    q = (erfc / 2n + 500_000n) / 1_000_000n;
    if (q > 500_000n) q = 500_000n;
  }
  return neg ? q : PROB_SCALE - q;
}

// ---------------------------------------------------------------------------------------------
// pm-AMM implied probability
// ---------------------------------------------------------------------------------------------

/**
 * pm-AMM YES probability (1e6) from raw I80F48 u128 fields (risk.rs pm_yes_probability_1e6):
 * P = Phi((reserveNo - reserveYes) / (lZero * sqrt(endTs - lastAccrualTs))), clamped [100, 999_900].
 * 1. null if lZero == 0 or endTs <= lastAccrualTs.
 * 2. s = isqrt(dt * 1e12) (null if dt*1e12 > u128 or s == 0); denom = lZero * s (null if > u128).
 * 3. |z| = min(floor(|no - yes| * 1e12 / denom), 8e6) (exact; Rust uses a 256-bit intermediate).
 * 4. z = sign(no - yes) * |z|; p = clamp(normCdf1e6(z), 100, 999_900).
 */
export function pmYesProbability1e6(lZero: bigint, reserveYes: bigint, reserveNo: bigint, endTs: bigint, lastAccrualTs: bigint): bigint | null {
  if (lZero <= 0n || endTs <= lastAccrualTs) return null;
  if (reserveYes < 0n || reserveNo < 0n || lZero > U128_MAX || reserveYes > U128_MAX || reserveNo > U128_MAX) return null;
  const dt12 = (endTs - lastAccrualTs) * 1_000_000_000_000n;
  if (dt12 > U128_MAX) return null;
  const s = isqrt(dt12);
  if (s === 0n) return null;
  const denom = lZero * s;
  if (denom > U128_MAX) return null;
  const negative = reserveNo < reserveYes;
  const mag = negative ? reserveYes - reserveNo : reserveNo - reserveYes;
  let zAbs = (mag * 1_000_000_000_000n) / denom;
  if (zAbs > Z_SAT_1E6) zAbs = Z_SAT_1E6;
  const p = normCdf1e6(negative ? -zAbs : zAbs);
  if (p < PM_PROB_MIN) return PM_PROB_MIN;
  if (p > PM_PROB_MAX) return PM_PROB_MAX;
  return p;
}

/**
 * floor(raw * 1e6 / 2^48) for an I80F48 value in [0, 1] (raw bits as u128).
 * Throws FixedPointError where Rust i80f48_to_prob_1e6 returns None (raw < 0 or raw > 2^48).
 */
export function i80f48ToProb1e6(raw: bigint): bigint {
  if (raw < 0n || raw > I80F48_ONE) throw new FixedPointError("i80f48ToProb1e6: value outside [0, 1]");
  return (raw * PROB_SCALE) / I80F48_ONE;
}
