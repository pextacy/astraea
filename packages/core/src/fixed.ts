/**
 * Fixed-point helpers (mirror of programs/astraea/src/math/fixed.rs). bigint only.
 * Functions throw `FixedPointError` where Rust returns None (overflow beyond u128 / i128,
 * division by zero, or an input outside the Rust parameter type's range).
 *
 * Rounding notes: JS bigint `/` truncates toward zero, exactly like Rust integer division.
 * Floor / ceil variants below adjust the truncated quotient explicitly.
 */

export const PRICE_SCALE = 1_000_000n;
export const QUOTE_SCALE = 1_000_000n;
export const BASE_SCALE = 1_000_000n;
export const PROB_SCALE = 1_000_000n;
export const BPS_SCALE = 10_000n;
export const FUNDING_SCALE = 1_000_000n;
/** Funding rate per hour at full open-interest skew, bps of price (FUNDING_MAX_BPS_PER_HOUR). */
export const FUNDING_MAX_BPS_PER_HOUR = 1n;
/** A skewed market whose funding delta truncates to 0 keeps its clock for up to this long (FUNDING_CARRY_MAX_SECS). */
export const FUNDING_CARRY_MAX_SECS = 60n;
export const U64_MAX = (1n << 64n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;
export const I128_MAX = (1n << 127n) - 1n;
export const I128_MIN = -(1n << 127n);
export const I64_MAX = (1n << 63n) - 1n;
export const I64_MIN = -(1n << 63n);

export class FixedPointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixedPointError";
  }
}

/** Throws unless 0 <= x <= u128::MAX. Returns x. */
export function assertU128(x: bigint, what = "value"): bigint {
  if (x < 0n || x > U128_MAX) throw new FixedPointError(`${what} out of u128 range: ${x}`);
  return x;
}

/** Throws unless i128::MIN <= x <= i128::MAX. Returns x. */
export function assertI128(x: bigint, what = "value"): bigint {
  if (x < I128_MIN || x > I128_MAX) throw new FixedPointError(`${what} out of i128 range: ${x}`);
  return x;
}

/** Throws unless i64::MIN <= x <= i64::MAX (Rust to_i64). Returns x. */
export function assertI64(x: bigint, what = "value"): bigint {
  if (x < I64_MIN || x > I64_MAX) throw new FixedPointError(`${what} out of i64 range: ${x}`);
  return x;
}

/** Throws unless 0 <= x <= u64::MAX (Rust to_u64 / u64 parameter). Returns x. */
export function assertU64(x: bigint, what = "value"): bigint {
  if (x < 0n || x > U64_MAX) throw new FixedPointError(`${what} out of u64 range: ${x}`);
  return x;
}

/** floor(a * b / d) for non-negative u128 inputs; throws if d == 0n or a*b exceeds u128. */
export function mulDivFloor(a: bigint, b: bigint, d: bigint): bigint {
  assertU128(a, "a");
  assertU128(b, "b");
  assertU128(d, "d");
  if (d === 0n) throw new FixedPointError("division by zero");
  const p = assertU128(a * b, "a*b");
  return p / d;
}

/** ceil(a * b / d) for non-negative u128 inputs; throws if d == 0n or a*b exceeds u128. */
export function mulDivCeil(a: bigint, b: bigint, d: bigint): bigint {
  assertU128(a, "a");
  assertU128(b, "b");
  assertU128(d, "d");
  if (d === 0n) throw new FixedPointError("division by zero");
  const p = assertU128(a * b, "a*b");
  const q = p / d;
  return p % d === 0n ? q : q + 1n; // q + 1 <= u128::MAX since d >= 2 whenever remainder != 0
}

/**
 * floor(n / d) toward negative infinity (Rust div_floor_i128). Throws if d == 0n, an input is
 * outside i128, or the quotient overflows i128 (i128::MIN / -1).
 */
export function divFloorSigned(n: bigint, d: bigint): bigint {
  assertI128(n, "n");
  assertI128(d, "d");
  if (d === 0n) throw new FixedPointError("division by zero");
  const q = assertI128(n / d, "quotient"); // truncates toward zero (Rust semantics)
  if (n % d !== 0n && (n < 0n) !== (d < 0n)) return q - 1n;
  return q;
}

/** ceil(n / d) toward positive infinity (Rust div_ceil_i128); same errors as divFloorSigned. */
export function divCeilSigned(n: bigint, d: bigint): bigint {
  assertI128(n, "n");
  assertI128(d, "d");
  if (d === 0n) throw new FixedPointError("division by zero");
  const q = assertI128(n / d, "quotient");
  if (n % d !== 0n && (n < 0n) === (d < 0n)) return q + 1n;
  return q;
}

/**
 * Signed floor(a * b / d) toward negative infinity (Rust mul_div_floor_i128).
 * Throws if d == 0n, a*b exceeds i128, or the quotient exceeds i128 (i128::MIN / -1).
 */
export function mulDivFloorSigned(a: bigint, b: bigint, d: bigint): bigint {
  assertI128(a, "a");
  assertI128(b, "b");
  assertI128(d, "d");
  if (d === 0n) throw new FixedPointError("division by zero");
  const p = assertI128(a * b, "a*b");
  return assertI128(divFloorSigned(p, d), "quotient");
}

/** Signed ceil(a * b / d) toward positive infinity; same overflow rules as mulDivFloorSigned. */
export function mulDivCeilSigned(a: bigint, b: bigint, d: bigint): bigint {
  assertI128(a, "a");
  assertI128(b, "b");
  assertI128(d, "d");
  if (d === 0n) throw new FixedPointError("division by zero");
  const p = assertI128(a * b, "a*b");
  return assertI128(divCeilSigned(p, d), "quotient");
}

/** floor(amount * bps / 10_000). amount u128, bps u64. */
export function bpsOfFloor(amount: bigint, bps: bigint): bigint {
  assertU64(bps, "bps");
  return mulDivFloor(amount, bps, BPS_SCALE);
}

/** ceil(amount * bps / 10_000). amount u128, bps u64. Used for margin (against the trader). */
export function bpsOfCeil(amount: bigint, bps: bigint): bigint {
  assertU64(bps, "bps");
  return mulDivCeil(amount, bps, BPS_SCALE);
}

/** floor(sqrt(x)) for 0 <= x <= u128::MAX (Rust isqrt_u128). Exact. */
export function isqrt(x: bigint): bigint {
  assertU128(x, "x");
  if (x < 2n) return x;
  // Newton iteration from an initial guess >= sqrt(x); converges monotonically downward.
  let r = 1n << ((BigInt(x.toString(2).length) + 1n) / 2n);
  for (;;) {
    const next = (r + x / r) >> 1n;
    if (next >= r) break;
    r = next;
  }
  return r;
}

/** Clamp x into [lo, hi] (Rust clamp_u64). If lo > hi, lo wins (matches Rust). */
export function clamp(x: bigint, lo: bigint, hi: bigint): bigint {
  if (lo > hi) return lo;
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/**
 * Display helper (UI only): format a scaled bigint as a decimal string, truncated toward zero
 * to `decimals` fractional digits (trailing zeros kept). Not for math.
 */
export function formatScaled(x: bigint, scale: bigint = PRICE_SCALE, decimals = 6): string {
  if (scale <= 0n) throw new FixedPointError("formatScaled: scale must be positive");
  const neg = x < 0n;
  const abs = neg ? -x : x;
  const intPart = abs / scale;
  const frac = abs % scale;
  const d = Math.max(0, Math.trunc(decimals));
  let fracStr = "";
  if (d > 0) {
    // frac / scale expressed with d digits, truncated.
    const digits = (frac * 10n ** BigInt(d)) / scale;
    fracStr = "." + digits.toString().padStart(d, "0");
  }
  const s = intPart.toString() + fracStr;
  const isZero = intPart === 0n && (d === 0 || /^\.0*$/.test(fracStr));
  return neg && !isZero ? "-" + s : s;
}
