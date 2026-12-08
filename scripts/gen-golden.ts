/**
 * Golden-vector generator: fixtures/golden/{fixed,position,adl,risk}.json.
 *
 * Usage:  pnpm tsx scripts/gen-golden.ts [--check] [--out <dir>]
 *   --check  regenerate in memory and compare with the files on disk (no writes); exit 1 on diff.
 *   --out    output directory (default fixtures/golden).
 *
 * Offline, deterministic (fixed-seed PRNG, no clock, no network, no keypair).
 *
 * How expected values are produced:
 * - Every `expected` value is computed by packages/core (imported from source, so no build step).
 * - Every vector is ALSO cross-checked against an independent bigint reference written in this file
 *   from the Rust doc comments in programs/astraea/src/math/*.rs (exact refs), or against a
 *   high-precision series for the normal CDF (tolerance check). A vector whose core output disagrees
 *   with the reference is not written; its name is listed in the file's `pendingParity` array and
 *   the script exits 1. Re-run after fixing packages/core; a clean run has every `pendingParity` empty.
 *
 * File format (Rust: serde_json with #[serde(rename_all = "camelCase")]; unknown fields ignored):
 * - Every integer is a base-10 string (u64 / u128 / i64 / i128 safe). Array indices (queueOrder)
 *   are JSON numbers. Booleans are JSON booleans.
 * - `expected: null` means Rust returns None (TS throws FixedPointError, or returns null).
 * - Side "LONG" | "SHORT"; AdlRule "QUEUE" | "PRO_RATA_RISK".
 * - Keys are 64-char lowercase hex of the 32 pubkey bytes (Pubkey::new_from_array(hex::decode)).
 * - `vectors.<tsFunctionName>` is an array of flat cases: argument fields named like the TS
 *   parameters (camelCase of the Rust parameter), plus `expected` (and an optional `note`).
 *   `rustFns` maps each group to its Rust path.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as core from "../packages/core/src/index.js";
import type { AdlResult, AdlRule, Candidate, Side, TwapSample } from "../packages/core/src/index.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------------------------
// Integer domain constants and helpers (reference side; independent of packages/core)
// ---------------------------------------------------------------------------------------------

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const I64_MAX = (1n << 63n) - 1n;
const I64_MIN = -(1n << 63n);
const I128_MAX = (1n << 127n) - 1n;
const I128_MIN = -(1n << 127n);
const E6 = 1_000_000n;
const E4 = 10_000n;
const ONE_I80F48 = 1n << 48n;

/** Thrown by reference code where Rust returns None. */
class RefNone extends Error {}

function none(): never {
  throw new RefNone("None");
}
function u64(x: bigint): bigint {
  return x < 0n || x > U64_MAX ? none() : x;
}
function u128(x: bigint): bigint {
  return x < 0n || x > U128_MAX ? none() : x;
}
function i128(x: bigint): bigint {
  return x < I128_MIN || x > I128_MAX ? none() : x;
}
function floorDiv(n: bigint, d: bigint): bigint {
  if (d === 0n) none();
  const q = n / d;
  return n % d !== 0n && n < 0n !== d < 0n ? q - 1n : q;
}
function ceilDiv(n: bigint, d: bigint): bigint {
  if (d === 0n) none();
  const q = n / d;
  return n % d !== 0n && n < 0n === d < 0n ? q + 1n : q;
}
function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
function sign(side: Side): bigint {
  return side === "LONG" ? 1n : -1n;
}

// ---------------------------------------------------------------------------------------------
// JSON encoding
// ---------------------------------------------------------------------------------------------

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** bigint -> decimal string, recursively; undefined fields dropped. */
function enc(v: unknown): Json {
  if (typeof v === "bigint") return v.toString(10);
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`non-integer number in golden output: ${v}`);
    return v;
  }
  if (Array.isArray(v)) return v.map(enc);
  if (typeof v === "object") {
    const out: { [k: string]: Json } = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x !== undefined) out[k] = enc(x);
    }
    return out;
  }
  throw new Error(`cannot encode ${typeof v}`);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(enc(a)) === JSON.stringify(enc(b));
}

/** Run core code; FixedPointError -> null (Rust None). Any other exception propagates. */
function runCore<T>(f: () => T): T | null {
  try {
    return f();
  } catch (e) {
    if (e instanceof core.FixedPointError) return null;
    throw e;
  }
}

/** Run reference code; RefNone -> null. */
function runRef<T>(f: () => T): T | null {
  try {
    return f();
  } catch (e) {
    if (e instanceof RefNone) return null;
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// Golden file builder
// ---------------------------------------------------------------------------------------------

type Verify<T> = { ref: () => T } | { check: (out: T | null) => string | null };

class GoldenFile {
  readonly vectors: Record<string, Json[]> = {};
  readonly extra: Record<string, Json[]> = {};
  readonly pending: string[] = [];
  readonly messages: string[] = [];
  private counter = new Map<string, number>();

  constructor(
    readonly file: string,
    readonly description: string,
    readonly rustFns: Record<string, string>,
  ) {}

  private label(group: string, note?: string): string {
    const n = (this.counter.get(group) ?? 0) + 1;
    this.counter.set(group, n);
    return `${group}#${n}${note ? ` (${note})` : ""}`;
  }

  /** Record one flat vector `{...args, expected, note?}` after verification. */
  vec<T>(group: string, args: Record<string, unknown>, compute: () => T, verify: Verify<T>, note?: string): void {
    const label = this.label(group, note);
    let out: T | null;
    try {
      out = runCore(compute);
    } catch (e) {
      this.fail(label, `core threw ${(e as Error).name}: ${(e as Error).message}`);
      return;
    }
    const err = this.verify(out, verify);
    if (err !== null) {
      this.fail(label, `${err}; args ${JSON.stringify(enc(args))}`);
      return;
    }
    (this.vectors[group] ??= []).push(enc({ ...args, expected: out, note }));
  }

  /** Record a structured case into a top-level array (e.g. adl `cases`). */
  item(section: string, label: string, value: Record<string, unknown> | null, error: string | null): void {
    if (error !== null || value === null) {
      this.fail(`${section}:${label}`, error ?? "no value");
      return;
    }
    (this.extra[section] ??= []).push(enc(value));
  }

  fail(label: string, why: string): void {
    this.pending.push(label);
    this.messages.push(`${this.file}: ${label}: ${why}`);
  }

  private verify<T>(out: T | null, v: Verify<T>): string | null {
    if ("ref" in v) {
      let expected: T | null;
      try {
        expected = runRef(v.ref);
      } catch (e) {
        return `reference threw ${(e as Error).message}`;
      }
      return same(out, expected) ? null : `core=${JSON.stringify(enc(out))} ref=${JSON.stringify(enc(expected))}`;
    }
    return v.check(out);
  }

  render(): string {
    const doc: { [k: string]: Json } = {
      schemaVersion: 1,
      generatedBy: "scripts/gen-golden.ts (expected values from packages/core, cross-checked against independent references)",
      description: this.description,
      encoding:
        "Integers are base-10 strings; array indices are numbers; expected null = Rust None / TS FixedPointError or null. Side LONG|SHORT, AdlRule QUEUE|PRO_RATA_RISK, keys = 64 lowercase hex chars of the pubkey bytes.",
      scales: { price: "1000000", quote: "1000000", base: "1000000", probability: "1000000", bps: "10000", funding: "1000000", i80f48One: ONE_I80F48.toString() },
      rustFns: this.rustFns,
      pendingParity: this.pending,
    };
    for (const [k, v] of Object.entries(this.extra)) doc[k] = v;
    doc.vectors = this.vectors;
    return JSON.stringify(doc, null, 2) + "\n";
  }
}

// ---------------------------------------------------------------------------------------------
// Deterministic PRNG (splitmix64) and key helpers
// ---------------------------------------------------------------------------------------------

class Rng {
  private s: bigint;
  constructor(seed: bigint) {
    this.s = seed & U64_MAX;
  }
  next(): bigint {
    this.s = (this.s + 0x9e3779b97f4a7c15n) & U64_MAX;
    let z = this.s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & U64_MAX;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & U64_MAX;
    return z ^ (z >> 31n);
  }
  /** Uniform-ish in [lo, hi] (inclusive; modulo bias irrelevant here). */
  range(lo: bigint, hi: bigint): bigint {
    return lo + (this.next() % (hi - lo + 1n));
  }
  int(lo: number, hi: number): number {
    return Number(this.range(BigInt(lo), BigInt(hi)));
  }
  key(): string {
    let h = "";
    for (let i = 0; i < 4; i++) h += this.next().toString(16).padStart(16, "0");
    return h;
  }
}

/** Key whose 32 bytes are all `b` except the last byte `last`. */
function key(b: number, last = b): string {
  const hb = b.toString(16).padStart(2, "0");
  return hb.repeat(31) + last.toString(16).padStart(2, "0");
}

// =============================================================================================
// fixed.json
// =============================================================================================

function genFixed(): GoldenFile {
  const g = new GoldenFile("fixed.json", "Fixed-point helpers (math::fixed / packages/core/src/fixed.ts).", {
    mulDivFloor: "math::fixed::mul_div_floor(a: u128, b: u128, d: u128) -> Option<u128>",
    mulDivCeil: "math::fixed::mul_div_ceil(a: u128, b: u128, d: u128) -> Option<u128>",
    divFloorSigned: "math::fixed::div_floor_i128(n: i128, d: i128) -> Option<i128>",
    divCeilSigned: "math::fixed::div_ceil_i128(n: i128, d: i128) -> Option<i128>",
    mulDivFloorSigned: "math::fixed::mul_div_floor_i128(a: i128, b: i128, d: i128) -> Option<i128>",
    mulDivCeilSigned: "math::fixed::mul_div_ceil_i128(a: i128, b: i128, d: i128) -> Option<i128>",
    bpsOfFloor: "math::fixed::bps_of_floor(amount: u128, bps: u64) -> Option<u128>",
    bpsOfCeil: "math::fixed::bps_of_ceil(amount: u128, bps: u64) -> Option<u128>",
    isqrt: "math::fixed::isqrt_u128(x: u128) -> u128",
    clamp: "math::fixed::clamp_u64(x: u64, lo: u64, hi: u64) -> u64 (vectors only use lo <= hi)",
    toU64: "math::fixed::to_u64(x: u128) -> Option<u64>  (TS: assertU64)",
    toI64: "math::fixed::to_i64(x: i128) -> Option<i64>  (TS: assertI64)",
  });

  const mdTriples: [bigint, bigint, bigint, string?][] = [
    [0n, 0n, 1n],
    [7n, 3n, 2n, "10.5 -> floor 10 / ceil 11"],
    [6n, 4n, 3n, "exact 8"],
    [1n, 1n, 3n],
    [123_456_789n, 987_654_321n, E6],
    [10n ** 18n, 10n ** 18n, 10n ** 12n],
    [U64_MAX, U64_MAX, 1n, "(2^64-1)^2 fits u128"],
    [U64_MAX, U64_MAX, U64_MAX],
    [U128_MAX, 1n, 1n],
    [U128_MAX, 1n, 2n],
    [U128_MAX, 2n, 2n, "product overflows -> None even though quotient fits"],
    [1n << 64n, 1n << 64n, 1n, "2^128 overflows"],
    [5n, 5n, 0n, "division by zero"],
    [U128_MAX, U128_MAX, U128_MAX, "overflow"],
  ];
  const refMulDivFloor = (a: bigint, b: bigint, d: bigint) => (d === 0n ? none() : u128(a * b) / d);
  const refMulDivCeil = (a: bigint, b: bigint, d: bigint) => (d === 0n ? none() : ceilDiv(u128(a * b), d));
  for (const [a, b, d, note] of mdTriples) {
    g.vec("mulDivFloor", { a, b, d }, () => core.mulDivFloor(a, b, d), { ref: () => refMulDivFloor(a, b, d) }, note);
    g.vec("mulDivCeil", { a, b, d }, () => core.mulDivCeil(a, b, d), { ref: () => refMulDivCeil(a, b, d) }, note);
  }

  const divPairs: [bigint, bigint, string?][] = [
    [7n, 2n],
    [-7n, 2n, "floor -4 / ceil -3"],
    [7n, -2n],
    [-7n, -2n],
    [6n, 3n],
    [-6n, 3n],
    [0n, -5n],
    [-1n, E6, "tiny negative -> floor -1, ceil 0"],
    [1n, E6],
    [I128_MAX, 1n],
    [I128_MIN, 1n],
    [I128_MIN, -1n, "i128::MIN / -1 overflows"],
    [I128_MIN, 2n],
    [I128_MAX, -2n],
    [5n, 0n, "division by zero"],
  ];
  for (const [n, d, note] of divPairs) {
    g.vec("divFloorSigned", { n, d }, () => core.divFloorSigned(n, d), { ref: () => i128(floorDiv(n, d)) }, note);
    g.vec("divCeilSigned", { n, d }, () => core.divCeilSigned(n, d), { ref: () => i128(ceilDiv(n, d)) }, note);
  }

  const smdTriples: [bigint, bigint, bigint, string?][] = [
    [3n, -5n, 2n, "-7.5"],
    [-3n, -5n, 2n],
    [-1n, 1n, 3n],
    [1n, 1n, -3n],
    [10n ** 18n, -(10n ** 18n), 10n ** 6n],
    [I128_MAX, 1n, 1n],
    [I128_MIN, 1n, -1n, "quotient overflow"],
    [1n << 64n, 1n << 63n, 1n, "2^127 product overflows i128"],
    [-(1n << 64n), 1n << 63n, 1n, "-2^127 fits"],
    [9n, 9n, 0n, "division by zero"],
  ];
  for (const [a, b, d, note] of smdTriples) {
    const refF = () => (d === 0n ? none() : i128(floorDiv(i128(a * b), d)));
    const refC = () => (d === 0n ? none() : i128(ceilDiv(i128(a * b), d)));
    g.vec("mulDivFloorSigned", { a, b, d }, () => core.mulDivFloorSigned(a, b, d), { ref: refF }, note);
    g.vec("mulDivCeilSigned", { a, b, d }, () => core.mulDivCeilSigned(a, b, d), { ref: refC }, note);
  }

  const bpsPairs: [bigint, bigint, string?][] = [
    [0n, 500n],
    [1n, 1n, "1e-4 -> floor 0, ceil 1"],
    [1_000_000n, 500n],
    [123_456_789n, 333n],
    [10_000n, 10_000n],
    [999_999n, 7n],
    [U128_MAX, 1n, "product fits only for bps <= 1"],
    [U128_MAX, 2n, "overflow"],
    [1n << 64n, U64_MAX],
  ];
  for (const [amount, bps, note] of bpsPairs) {
    g.vec("bpsOfFloor", { amount, bps }, () => core.bpsOfFloor(amount, bps), { ref: () => refMulDivFloor(amount, bps, E4) }, note);
    g.vec("bpsOfCeil", { amount, bps }, () => core.bpsOfCeil(amount, bps), { ref: () => refMulDivCeil(amount, bps, E4) }, note);
  }

  const refIsqrt = (x: bigint): bigint => {
    let lo = 0n;
    let hi = 1n << 64n;
    while (lo < hi) {
      const mid = (lo + hi + 1n) >> 1n;
      if (mid * mid <= x) lo = mid;
      else hi = mid - 1n;
    }
    return lo;
  };
  const sqrtInputs = [0n, 1n, 2n, 3n, 4n, 5n, 8n, 9n, 15n, 16n, 17n, 99n, 100n, 101n, 1_800n * 10n ** 12n, 86_400n * 10n ** 12n,
    10n ** 12n, (1n << 64n) - 1n, 1n << 64n, (1n << 64n) + 1n, ((1n << 64n) - 1n) ** 2n, ((1n << 64n) - 1n) ** 2n - 1n, U128_MAX];
  const rng = new Rng(0x5157_0001n);
  for (let i = 0; i < 8; i++) sqrtInputs.push((rng.next() << 64n) | rng.next());
  for (const x of sqrtInputs) g.vec("isqrt", { x }, () => core.isqrt(x), { ref: () => refIsqrt(x) });

  const clampCases: [bigint, bigint, bigint][] = [
    [5n, 1n, 10n],
    [0n, 1n, 10n],
    [11n, 1n, 10n],
    [1n, 1n, 1n],
    [U64_MAX, 0n, U64_MAX],
    [100n, 100n, 999_900n],
    [1_000_000n, 100n, 999_900n],
  ];
  for (const [x, lo, hi] of clampCases) {
    g.vec("clamp", { x, lo, hi }, () => core.clamp(x, lo, hi), { ref: () => (x > hi ? (hi < lo ? lo : hi) : x < lo ? lo : x) });
  }

  for (const x of [0n, 1n, U64_MAX, U64_MAX + 1n, U128_MAX]) {
    g.vec("toU64", { x }, () => core.assertU64(x), { ref: () => u64(x) });
  }
  for (const x of [0n, -1n, I64_MAX, I64_MAX + 1n, I64_MIN, I64_MIN - 1n, I128_MIN, I128_MAX]) {
    g.vec("toI64", { x }, () => core.assertI64(x), { ref: () => (x < I64_MIN || x > I64_MAX ? none() : x) });
  }
  return g;
}

// =============================================================================================
// position.json
// =============================================================================================

const refPos = {
  notional: (size: bigint, price: bigint) => u128(size * price) / E6,
  unrealizedPnl: (side: Side, size: bigint, entry: bigint, mark: bigint) => floorDiv(i128(size * i128((mark - entry) * sign(side))), E6),
  fundingOwed: (side: Side, size: bigint, last: bigint, cur: bigint) =>
    ceilDiv(i128(size * i128(i128(cur - last) * sign(side))), E6),
  equity: (margin: bigint, pnl: bigint, funding: bigint) => i128(i128(margin + pnl) - funding),
  requirement: (size: bigint, price: bigint, bps: bigint) => ceilDiv(u128(size * price * bps), E6 * E4),
  bankruptcyPrice: (side: Side, size: bigint, entry: bigint, margin: bigint, funding: bigint) => {
    if (size === 0n) none();
    const n = i128(i128(margin - funding) * E6);
    const p = side === "LONG" ? i128(entry - ceilDiv(n, size)) : i128(entry + floorDiv(n, size));
    return p <= 0n ? 0n : u64(p);
  },
  leverage1e6: (notional: bigint, eq: bigint) => u128(notional * E6) / (eq < 1n ? 1n : eq),
  oiSkew: (l: bigint, sh: bigint) => {
    const t = l + sh;
    if (t === 0n) return 0n;
    const n = (l - sh) * E6;
    return n < 0n ? -(-n / t) : n / t; // truncate toward zero
  },
  fundingDelta: (price: bigint, l: bigint, sh: bigint, dt: bigint) => {
    if (dt <= 0n) return 0n;
    const t = l + sh;
    const skew = t === 0n ? 0n : (l - sh) * E6 < 0n ? -((sh - l) * E6 / t) : ((l - sh) * E6) / t;
    const n = i128(i128(i128(price * 1n) * skew) * dt);
    const d = E4 * 3_600n * E6;
    return n < 0n ? -(-n / d) : n / d;
  },
  newEntryPrice: (side: Side, oldSize: bigint, oldEntry: bigint, addSize: bigint, price: bigint) => {
    const total = oldSize + addSize;
    if (total === 0n) none();
    const num = u128(oldSize * oldEntry + addSize * price);
    return u64(side === "LONG" ? ceilDiv(num, total) : num / total);
  },
};

function genPosition(): GoldenFile {
  const g = new GoldenFile("position.json", "Position math (math::position / packages/core/src/position.ts), PLAN 4.1.", {
    notional: "math::position::notional(size, price) -> Option<u128>",
    unrealizedPnl: "math::position::unrealized_pnl(side, size, entry_price, mark_price) -> Option<i128>",
    fundingOwed: "math::position::funding_owed(side, size, last_funding_index, current_funding_index) -> Option<i128>",
    equity: "math::position::equity(margin, pnl, funding_owed) -> Option<i128>",
    maintenanceMargin: "math::position::maintenance_margin(size, mark_price, mm_bps) -> Option<u128>",
    initialMargin: "math::position::initial_margin(size, price, im_bps) -> Option<u128>",
    isLiquidatable: "math::position::is_liquidatable(equity, maintenance) -> bool",
    bankruptcyPrice: "math::position::bankruptcy_price(side, size, entry_price, margin, funding_owed) -> Option<u64>",
    leverage1e6: "math::position::leverage_1e6(notional, equity) -> Option<u128>",
    newEntryPrice: "math::position::new_entry_price(side, old_size, old_entry, add_size, price) -> Option<u64>; LONG rounds up, SHORT down",
    realizedPnlOnReduce: "math::position::realized_pnl_on_reduce(side, reduce_size, entry_price, price) -> Option<i128>",
    lifecycle: "composite scenario (see note): equity/maintenance/liquidation along a price path",
    oiSkewPpm: "math::position::oi_skew_ppm(oi_long, oi_short) -> Option<i128>; truncated toward zero",
    fundingIndexDelta: "math::position::funding_index_delta(price, oi_long, oi_short, dt) -> Option<i128>; 0 when dt <= 0",
    fundingAccrual: "composite: Market::accrue_funding over a sequence of events (see note)",
  });
  const SIDES: Side[] = ["LONG", "SHORT"];

  const sp: [bigint, bigint, string?][] = [
    [0n, 150_000_000n, "flat"],
    [1_000_000n, 150_000_000n, "1 SOL @150"],
    [2_500_000n, 151_234_567n],
    [1n, 1n, "dust floors to 0"],
    [1n, 999_999n],
    [333_333n, 3_000_001n],
    [U64_MAX, U64_MAX, "max"],
  ];
  for (const [size, price, note] of sp) {
    g.vec("notional", { size, price }, () => core.notional(size, price), { ref: () => refPos.notional(size, price) }, note);
  }

  const pnlCases: [bigint, bigint, bigint, string?][] = [
    [1_000_000n, 150_000_000n, 165_000_000n, "+10%"],
    [1_000_000n, 150_000_000n, 135_000_000n, "-10%"],
    [2_000_000n, 100_000_000n, 100_000_000n, "unchanged"],
    [1n, 100_000_000n, 99_999_999n, "-1e-12 floors to -1"],
    [1n, 100_000_000n, 100_000_001n, "+1e-12 floors to 0"],
    [333_333n, 150_000_000n, 149_999_997n],
    [0n, 150_000_000n, 1n, "flat"],
    [5_000_000n, 1n, U64_MAX, "huge gain"],
    [U64_MAX, U64_MAX, 0n, "max loss"],
  ];
  for (const side of SIDES) {
    for (const [size, entryPrice, markPrice, note] of pnlCases) {
      const args = { side, size, entryPrice, markPrice };
      g.vec("unrealizedPnl", args, () => core.unrealizedPnl(side, size, entryPrice, markPrice), { ref: () => refPos.unrealizedPnl(side, size, entryPrice, markPrice) }, note);
      g.vec("realizedPnlOnReduce", { side, reduceSize: size, entryPrice, price: markPrice }, () => core.realizedPnlOnReduce(side, size, entryPrice, markPrice), { ref: () => refPos.unrealizedPnl(side, size, entryPrice, markPrice) }, note);
    }
  }

  const fundCases: [bigint, bigint, bigint, string?][] = [
    [1_000_000n, 0n, 1_000n, "index +0.001 per unit"],
    [1_000_000n, 1_000n, 0n, "index falls"],
    [3n, 0n, 1n, "3e-12 ceil 1 for long, ceil(-3e-12)=0 for short"],
    [1_500_000n, -500n, 250n],
    [7_777_777n, 123_456n, 123_456n, "no change"],
    [0n, 0n, 1_000_000n, "flat"],
    [U64_MAX, 0n, 1n << 63n, "size*delta = (2^64-1)*2^63 fits i128"],
    [U64_MAX, 0n, 1n << 64n, "overflow"],
    [1n, I128_MIN, I128_MAX, "delta overflows i128"],
  ];
  for (const side of SIDES) {
    for (const [size, lastFundingIndex, currentFundingIndex, note] of fundCases) {
      g.vec("fundingOwed", { side, size, lastFundingIndex, currentFundingIndex }, () => core.fundingOwed(side, size, lastFundingIndex, currentFundingIndex), { ref: () => refPos.fundingOwed(side, size, lastFundingIndex, currentFundingIndex) }, note);
    }
  }
  g.vec("fundingOwed", { side: "SHORT", size: 1n, lastFundingIndex: 0n, currentFundingIndex: I128_MIN }, () => core.fundingOwed("SHORT", 1n, 0n, I128_MIN), { ref: () => refPos.fundingOwed("SHORT", 1n, 0n, I128_MIN) }, "-(i128::MIN) overflows");

  const eqCases: [bigint, bigint, bigint, string?][] = [
    [100_000_000n, 15_000_000n, 1_000n],
    [100_000_000n, -150_000_000n, 0n, "negative equity"],
    [0n, 0n, -5n, "funding received"],
    [U64_MAX, I128_MAX - U64_MAX, 0n, "max fits"],
    [U64_MAX, I128_MAX - U64_MAX + 1n, 0n, "overflow"],
    [0n, I128_MIN, 1n, "underflow"],
  ];
  for (const [margin, pnl, fundingOwed, note] of eqCases) {
    g.vec("equity", { margin, pnl, fundingOwed }, () => core.equity(margin, pnl, fundingOwed), { ref: () => refPos.equity(margin, pnl, fundingOwed) }, note);
  }

  const reqCases: [bigint, bigint, bigint, string?][] = [
    [1_000_000n, 150_000_000n, 500n, "5% of 150 = 7.5"],
    [1_000_000n, 150_000_000n, 800n, "base + max add-on"],
    [1n, 1n, 1n, "ceil to 1"],
    [0n, 150_000_000n, 500n, "flat"],
    [3_333_333n, 149_999_999n, 525n],
    [10_000_000_000n, 60_000_000_000n, 1_000n],
    [U64_MAX, U64_MAX, 1n, "max product * 1 fits"],
    [U64_MAX, U64_MAX, 2n, "overflow"],
  ];
  for (const [size, price, bps, note] of reqCases) {
    g.vec("maintenanceMargin", { size, markPrice: price, mmBps: bps }, () => core.maintenanceMargin(size, price, bps), { ref: () => refPos.requirement(size, price, bps) }, note);
    g.vec("initialMargin", { size, price, imBps: bps }, () => core.initialMargin(size, price, bps), { ref: () => refPos.requirement(size, price, bps) }, note);
  }

  const liqCases: [bigint, bigint, string?][] = [
    [7_500_000n, 7_500_000n, "equal -> not liquidatable"],
    [7_499_999n, 7_500_000n],
    [7_500_001n, 7_500_000n],
    [0n, 0n],
    [-1n, 0n, "negative equity"],
    [I128_MIN, U128_MAX],
    [I128_MAX, U128_MAX],
    [0n, 1n],
  ];
  for (const [equity, maintenance, note] of liqCases) {
    g.vec("isLiquidatable", { equity, maintenance }, () => core.isLiquidatable(equity, maintenance), { ref: () => equity < maintenance }, note);
  }

  const bkCases: [bigint, bigint, bigint, bigint, string?][] = [
    [1_000_000n, 150_000_000n, 15_000_000n, 0n, "10x"],
    [3_000_000n, 150_000_000n, 10_000_000n, 0n, "rounding"],
    [1_000_000n, 150_000_000n, 15_000_000n, 2_000_000n, "funding owed shrinks cushion"],
    [1_000_000n, 150_000_000n, 15_000_000n, -2_000_000n, "funding received"],
    [1_000_000n, 150_000_000n, 200_000_000n, 0n, "overcollateralised long -> 0"],
    [1_000_000n, 150_000_000n, 0n, 1_000_000n, "already under water"],
    [0n, 150_000_000n, 15_000_000n, 0n, "size 0 -> None"],
    [1n, U64_MAX, U64_MAX, 0n, "short result exceeds u64 -> None"],
  ];
  for (const side of SIDES) {
    for (const [size, entryPrice, margin, fundingOwed, note] of bkCases) {
      g.vec("bankruptcyPrice", { side, size, entryPrice, margin, fundingOwed }, () => core.bankruptcyPrice(side, size, entryPrice, margin, fundingOwed), { ref: () => refPos.bankruptcyPrice(side, size, entryPrice, margin, fundingOwed) }, note);
    }
  }

  const levCases: [bigint, bigint, string?][] = [
    [150_000_000n, 15_000_000n, "10x"],
    [150_000_000n, 0n, "equity 0 treated as 1"],
    [150_000_000n, -5n, "negative equity treated as 1"],
    [1n, 3n],
    [0n, 1_000_000n],
    [U128_MAX / E6, 1n, "max fits"],
    [U128_MAX / E6 + 1n, 1n, "overflow"],
  ];
  for (const [notional, equity, note] of levCases) {
    g.vec("leverage1e6", { notional, equity }, () => core.leverage1e6(notional, equity), { ref: () => refPos.leverage1e6(notional, equity) }, note);
  }

  const neCases: [bigint, bigint, bigint, bigint, string?][] = [
    [1_000_000n, 150_000_000n, 1_000_000n, 160_000_000n],
    [1_000_000n, 150_000_000n, 2_000_000n, 151_000_001n, "inexact: LONG ceil, SHORT floor"],
    [3n, 100n, 3n, 101n, "half unit: LONG ceil, SHORT floor"],
    [0n, 0n, 5_000_000n, 99_000_000n, "open from flat"],
    [3n, 1n, 0n, 0n, "no add"],
    [0n, 0n, 0n, 0n, "total size 0 -> None"],
    [U64_MAX, U64_MAX, U64_MAX, U64_MAX, "weighted sum overflows u128 -> None"],
  ];
  for (const side of SIDES) {
    for (const [oldSize, oldEntry, addSize, price, note] of neCases) {
      g.vec("newEntryPrice", { side, oldSize, oldEntry, addSize, price }, () => core.newEntryPrice(side, oldSize, oldEntry, addSize, price), { ref: () => refPos.newEntryPrice(side, oldSize, oldEntry, addSize, price) }, note);
    }
  }

  // Lifecycle: one position marked along a path; maintenance = base + add-on.
  const path: [bigint, bigint][] = [
    [150_000_000n, 0n],
    [145_000_000n, 0n],
    [140_000_000n, 25n],
    [137_000_000n, 50n],
    [136_000_000n, 75n],
    [135_500_000n, 100n],
    [130_000_000n, 100n],
  ];
  for (const side of SIDES) {
    const size = 2_000_000n;
    const entryPrice = 150_000_000n;
    const margin = 30_000_000n;
    const mmBaseBps = 500n;
    const lastFundingIndex = 0n;
    const currentFundingIndex = side === "LONG" ? 1_500n : -1_500n;
    const steps = path.map(([p, addon]) => ({ markPrice: side === "LONG" ? p : 300_000_000n - p, mmAddonBps: addon }));
    const coreRun = () =>
      steps.map((s) => {
        const pnl = core.unrealizedPnl(side, size, entryPrice, s.markPrice);
        const f = core.fundingOwed(side, size, lastFundingIndex, currentFundingIndex);
        const eq = core.equity(margin, pnl, f);
        const mm = core.maintenanceMargin(size, s.markPrice, mmBaseBps + s.mmAddonBps);
        return { ...s, pnl, fundingOwed: f, equity: eq, maintenance: mm, liquidatable: core.isLiquidatable(eq, mm), leverage1e6: core.leverage1e6(core.notional(size, s.markPrice), eq) };
      });
    const refRun = () =>
      steps.map((s) => {
        const pnl = refPos.unrealizedPnl(side, size, entryPrice, s.markPrice);
        const f = refPos.fundingOwed(side, size, lastFundingIndex, currentFundingIndex);
        const eq = refPos.equity(margin, pnl, f);
        const mm = refPos.requirement(size, s.markPrice, mmBaseBps + s.mmAddonBps);
        return { ...s, pnl, fundingOwed: f, equity: eq, maintenance: mm, liquidatable: eq < mm, leverage1e6: refPos.leverage1e6(refPos.notional(size, s.markPrice), eq) };
      });
    g.vec(
      "lifecycle",
      { side, size, entryPrice, margin, mmBaseBps, lastFundingIndex, currentFundingIndex, bankruptcyPrice: core.bankruptcyPrice(side, size, entryPrice, margin, core.fundingOwed(side, size, lastFundingIndex, currentFundingIndex)) },
      coreRun,
      { ref: refRun },
      "expected[i] = per-step {markPrice, mmAddonBps, pnl, fundingOwed, equity, maintenance(base+addon), liquidatable, leverage1e6}",
    );
  }

  // Funding accrual (Market::accrue_funding): skew and index delta, then a composite sequence.
  const skewCases: [bigint, bigint, string?][] = [
    [0n, 0n, "no open interest"],
    [1_000_000n, 0n, "all long"],
    [0n, 1_000_000n, "all short"],
    [3_000_000n, 1_000_000n, "+50%"],
    [1n, 2n, "-1/3 truncates toward zero"],
    [2n, 1n, "+1/3 truncates toward zero"],
    [U64_MAX, U64_MAX, "balanced at max"],
    [U64_MAX, 0n, "max long"],
    [7n, U64_MAX, "tiny long vs max short"],
  ];
  for (const [oiLong, oiShort, note] of skewCases) {
    g.vec("oiSkewPpm", { oiLong, oiShort }, () => core.oiSkewPpm(oiLong, oiShort), { ref: () => refPos.oiSkew(oiLong, oiShort) }, note);
  }
  const deltaCases: [bigint, bigint, bigint, bigint, string?][] = [
    [100_000_000n, 1n, 0n, 3_600n, "all long, 1 h at $100: 1 bps of price"],
    [100_000_000n, 0n, 1n, 3_600n, "all short: negative"],
    [150_000_000n, 3_000_000n, 1_000_000n, 60n, "+50% skew, 1 min"],
    [150_000_000n, 1_000_000n, 1_000_000n, 86_400n, "balanced: 0"],
    [150_000_000n, 1n, 0n, 0n, "dt = 0"],
    [150_000_000n, 1n, 0n, -5n, "dt < 0 (clock went back): 0"],
    [1n, 1n, 0n, 1n, "dust truncates to 0"],
    [1n, 0n, 1n, 1n, "negative dust truncates toward zero"],
    [U64_MAX, 1n, 0n, 1_000_000n, "max price, ~11.6 days: fits i128"],
    [U64_MAX, 1n, 0n, I64_MAX, "max price and dt: i128 overflow"],
    [0n, 1n, 0n, 3_600n, "price 0"],
  ];
  for (const [price, oiLong, oiShort, dt, note] of deltaCases) {
    g.vec("fundingIndexDelta", { price, oiLong, oiShort, dt }, () => core.fundingIndexDelta(price, oiLong, oiShort, dt), { ref: () => refPos.fundingDelta(price, oiLong, oiShort, dt) }, note);
  }
  // Sequence: each event first accrues at the event price with the OI held so far, then sets the new OI.
  const events: { ts: bigint; price: bigint; oiLong: bigint; oiShort: bigint }[] = [
    { ts: 1_000n, price: 150_000_000n, oiLong: 2_000_000n, oiShort: 0n },
    { ts: 1_600n, price: 151_000_000n, oiLong: 2_000_000n, oiShort: 1_000_000n },
    { ts: 1_600n, price: 151_000_000n, oiLong: 2_000_000n, oiShort: 3_000_000n },
    { ts: 5_200n, price: 149_250_000n, oiLong: 2_000_000n, oiShort: 3_000_000n },
    { ts: 5_100n, price: 149_000_000n, oiLong: 1_000_000n, oiShort: 3_000_000n },
    { ts: 91_600n, price: 120_000_000n, oiLong: 0n, oiShort: 0n },
    { ts: 95_200n, price: 120_000_000n, oiLong: 3_000_000n, oiShort: 1_000_000n },
    { ts: 95_205n, price: 10_000_000n, oiLong: 3_000_000n, oiShort: 1_000_000n },
    { ts: 95_210n, price: 10_000_000n, oiLong: 3_000_000n, oiShort: 1_000_000n },
    { ts: 95_211n, price: 1n, oiLong: 3_000_000n, oiShort: 1_000_000n },
    { ts: 95_300n, price: 1n, oiLong: 3_000_000n, oiShort: 1_000_000n },
  ];
  const FUNDING_CARRY_MAX_SECS = 60n;
  const accrue = (delta: (p: bigint, l: bigint, sh: bigint, dt: bigint) => bigint) => {
    let index = 0n;
    let lastTs = 0n;
    let oiLong = 0n;
    let oiShort = 0n;
    return events.map((e) => {
      const dt = e.ts - lastTs;
      if (dt > 0n) {
        const d = delta(e.price, oiLong, oiShort, dt);
        // Program: a skewed market whose delta truncates to 0 keeps its clock for up to 60 s.
        if (!(d === 0n && oiLong !== oiShort && dt < FUNDING_CARRY_MAX_SECS)) {
          index = i128(index + d);
          lastTs = e.ts;
        }
      }
      oiLong = e.oiLong;
      oiShort = e.oiShort;
      return { ...e, fundingIndex: index, lastFundingTs: lastTs };
    });
  };
  g.vec(
    "fundingAccrual",
    { startIndex: 0n, startTs: 0n, events },
    () => accrue(core.fundingIndexDelta),
    { ref: () => accrue(refPos.fundingDelta) },
    "expected[i] = {ts, price, oiLong, oiShort, fundingIndex, lastFundingTs} after event i (accrue with the previous OI, then set the event's OI; a skewed delta that truncates to 0 keeps lastFundingTs while dt < 60)",
  );
  return g;
}

// =============================================================================================
// adl.json
// =============================================================================================

const refAdl = {
  leverage: (c: Candidate) => (c.notional * E6) / max(c.equity, 1n),
  queueScore: (c: Candidate) => min(((c.pnl * E6) / max(c.margin, 1n)) * refAdl.leverage(c) / E6, U128_MAX),
  weight: (c: Candidate) => min((c.pnl * refAdl.leverage(c)) / E6, U128_MAX),
  rankBy: (cands: Candidate[], idx: number[], vals: bigint[]) =>
    [...idx].sort((a, b) => {
      const va = vals[a]!;
      const vb = vals[b]!;
      if (va !== vb) return va > vb ? -1 : 1;
      const ka = cands[a]!.key;
      const kb = cands[b]!.key;
      if (ka !== kb) return ka < kb ? -1 : 1;
      return a - b;
    }),
  finish: (cands: Candidate[], takes: bigint[], shortfall: bigint): AdlResult => {
    const total = takes.reduce((x, y) => x + y, 0n);
    const totalTaken = min(total, shortfall);
    return { allocations: cands.map((c, i) => ({ key: c.key, take: takes[i]! })), totalTaken, socialized: shortfall - totalTaken };
  },
  queue: (cands: Candidate[], shortfall: bigint): AdlResult => {
    const scores = cands.map(refAdl.queueScore);
    const takes = cands.map(() => 0n);
    let rem = shortfall;
    for (const i of refAdl.rankBy(cands, cands.map((_, i) => i), scores)) {
      if (rem === 0n) break;
      const t = min(cands[i]!.pnl, rem);
      takes[i] = t;
      rem -= t;
    }
    return refAdl.finish(cands, takes, shortfall);
  },
  /** Water-filling exactly as the adl.rs `allocate_pro_rata` doc (phase 1 risk weights, phase 2 pnl). */
  proRata: (cands: Candidate[], shortfall: bigint): AdlResult => {
    const n = cands.length;
    const sumPnl = cands.reduce((a, c) => a + c.pnl, 0n);
    if (sumPnl <= shortfall) return refAdl.finish(cands, cands.map((c) => c.pnl), shortfall);
    const takes = cands.map(() => 0n);
    const done = cands.map(() => false);
    const st = { s: shortfall };
    const fill = (w: bigint[], active: number[]) => {
      for (;;) {
        if (active.length === 0 || st.s === 0n) return;
        const sumW = active.reduce((a, i) => a + w[i]!, 0n);
        const shares = active.map((i) => (st.s * w[i]!) / sumW);
        const keep: number[] = [];
        const keepShares: bigint[] = [];
        let capped = false;
        active.forEach((i, k) => {
          if (shares[k]! >= cands[i]!.pnl) {
            capped = true;
            takes[i] = cands[i]!.pnl;
            done[i] = true;
            st.s -= cands[i]!.pnl;
          } else {
            keep.push(i);
            keepShares.push(shares[k]!);
          }
        });
        if (capped) {
          active = keep;
          continue;
        }
        let assigned = 0n;
        active.forEach((i, k) => {
          takes[i] = keepShares[k]!;
          assigned += keepShares[k]!;
        });
        let dust = st.s - assigned;
        const order = refAdl.rankBy(cands, active, w);
        while (dust > 0n) {
          let progressed = false;
          for (const i of order) {
            if (dust === 0n) break;
            if (takes[i]! < cands[i]!.pnl) {
              takes[i] = takes[i]! + 1n;
              dust -= 1n;
              progressed = true;
            }
          }
          if (!progressed) break;
        }
        for (const i of active) done[i] = true;
        st.s = 0n;
        return;
      }
    };
    const w1 = cands.map(refAdl.weight);
    fill(w1, [...Array(n).keys()].filter((i) => w1[i]! > 0n));
    if (st.s > 0n) {
      const w2 = cands.map((c) => c.pnl);
      fill(w2, [...Array(n).keys()].filter((i) => !done[i] && cands[i]!.pnl > 0n));
    }
    return refAdl.finish(cands, takes, shortfall);
  },
};

/** Conservation invariants (adl.rs module doc). Returns an error string or null. */
function adlInvariants(cands: Candidate[], shortfall: bigint, r: AdlResult): string | null {
  if (r.allocations.length !== cands.length) return "allocation count != candidate count";
  let sum = 0n;
  for (let i = 0; i < cands.length; i++) {
    const a = r.allocations[i]!;
    if (a.key !== cands[i]!.key) return `allocation ${i} key out of input order`;
    if (a.take < 0n || a.take > cands[i]!.pnl) return `take ${i} outside [0, pnl]`;
    sum += a.take;
  }
  const sumPnl = cands.reduce((x, c) => x + c.pnl, 0n);
  if (sum !== r.totalTaken) return "sum(take) != totalTaken";
  if (r.totalTaken !== min(shortfall, sumPnl)) return "totalTaken != min(shortfall, sum(pnl))";
  if (r.totalTaken + r.socialized !== shortfall) return "totalTaken + socialized != shortfall";
  return null;
}

interface Scenario {
  name: string;
  note?: string;
  shortfall: bigint;
  candidates: Candidate[];
}

function cand(k: string, pnl: bigint, margin: bigint, equity: bigint, notional: bigint): Candidate {
  return { key: k, pnl, margin, equity, notional };
}

/** A typical 10x-ish winner: margin m, pnl p, equity m+p, notional `lev` x margin. */
function winner(k: string, pnl: bigint, margin: bigint, levX: bigint): Candidate {
  return cand(k, pnl, margin, margin + pnl, margin * levX);
}

function handScenarios(): Scenario[] {
  const M = E6;
  const basic = [
    winner(key(0x11), 300n * M, 100n * M, 20n),
    winner(key(0x22), 100n * M, 100n * M, 10n),
    winner(key(0x33), 50n * M, 200n * M, 2n),
  ];
  const ties4 = [key(0xd0), key(0xa0), key(0xc0), key(0xb0)].map((k) => winner(k, 50n * M, 100n * M, 5n));
  const s: Scenario[] = [
    { name: "basic-three-partial", shortfall: 350n * M, candidates: basic },
    { name: "exact-cover-top", shortfall: 300n * M, candidates: basic },
    { name: "cover-all-exact", note: "shortfall == sum(pnl): everyone fully taken, nothing socialised", shortfall: 450n * M, candidates: basic },
    { name: "insufficient-profit", note: "sum(pnl) < shortfall: take all, socialise the rest", shortfall: 1_000n * M, candidates: basic },
    { name: "zero-shortfall", shortfall: 0n, candidates: basic },
    { name: "empty-candidates", shortfall: 5n * M, candidates: [] },
    { name: "empty-candidates-zero-shortfall", shortfall: 0n, candidates: [] },
    { name: "single-partial", shortfall: 1n * M, candidates: [winner(key(0x42), 7n * M, 3n * M, 4n)] },
    { name: "single-insufficient", shortfall: 8n * M, candidates: [winner(key(0x42), 7n * M, 3n * M, 4n)] },
    { name: "ties-identical-dust", note: "4 identical candidates, input order != key order; shortfall 10 raw -> dust by key asc", shortfall: 10n, candidates: ties4 },
    { name: "ties-identical-large", shortfall: 130n * M + 3n, candidates: ties4 },
    {
      name: "ties-first-vs-last-byte",
      note: "keys equal except byte 0 vs byte 31",
      shortfall: 3n,
      candidates: [winner(key(0x01, 0x00), 10n, 10n, 3n), winner(key(0x00, 0xff), 10n, 10n, 3n), winner(key(0x01, 0x01), 10n, 10n, 3n), winner(key(0x00, 0x00), 10n, 10n, 3n)],
    },
    {
      name: "duplicate-key-index-tiebreak",
      note: "same key twice: tie broken by input index",
      shortfall: 5n,
      candidates: [winner(key(0x77), 4n, 4n, 2n), winner(key(0x77), 4n, 4n, 2n)],
    },
    {
      name: "pro-rata-cap-one-round",
      note: "high-weight small-pnl candidate capped, remainder to the others",
      shortfall: 500n * M,
      candidates: [cand(key(0x0a), 10n * M, 1n * M, 1n * M, 1_000n * M), cand(key(0x0b), 1_000n * M, 1_000n * M, 1_000n * M, 1_000n * M), cand(key(0x0c), 600n * M, 600n * M, 1_200n * M, 1_200n * M)],
    },
    {
      name: "pro-rata-cascade-caps",
      note: "caps over several rounds",
      shortfall: 900n * M,
      candidates: [
        cand(key(0x01), 20n * M, 2n * M, 22n * M, 2_000n * M),
        cand(key(0x02), 80n * M, 20n * M, 100n * M, 3_000n * M),
        cand(key(0x03), 200n * M, 100n * M, 300n * M, 4_000n * M),
        cand(key(0x04), 2_000n * M, 2_000n * M, 4_000n * M, 4_000n * M),
        cand(key(0x05), 1_000n * M, 1_000n * M, 2_000n * M, 1_000n * M),
      ],
    },
    {
      name: "zero-weight-untouched",
      note: "notional 0 -> weight 0: excluded while risk-weighted candidates can cover",
      shortfall: 50n * M,
      candidates: [winner(key(0x31), 100n * M, 50n * M, 5n), cand(key(0x30), 100n * M, 50n * M, 150n * M, 0n), winner(key(0x32), 80n * M, 80n * M, 3n)],
    },
    {
      name: "zero-weight-phase2-refill",
      note: "risk-weighted candidates all capped; remainder from zero-weight ones with w = pnl",
      shortfall: 25n * M,
      candidates: [winner(key(0x41), 10n * M, 10n * M, 5n), cand(key(0x40), 10n * M, 10n * M, 20n * M, 0n), cand(key(0x43), 30n * M, 10n * M, 40n * M, 0n)],
    },
    {
      name: "all-zero-weight",
      note: "every weight 0 -> pnl weights",
      shortfall: 17n,
      candidates: [cand(key(0x51), 10n, 5n, 15n, 0n), cand(key(0x52), 20n, 5n, 25n, 0n), cand(key(0x53), 7n, 5n, 12n, 0n)],
    },
    {
      name: "zero-equity-and-zero-margin",
      note: "equity 0 and margin 0 use max(.,1)",
      shortfall: 40n * M,
      candidates: [cand(key(0x61), 25n * M, 0n, 0n, 500n * M), cand(key(0x62), 30n * M, 10n * M, 0n, 300n * M), cand(key(0x63), 35n * M, 0n, 35n * M, 70n * M)],
    },
    {
      name: "dust-coprime-seven",
      shortfall: 1_000_003n,
      candidates: [3n, 5n, 7n, 11n, 13n, 17n, 19n].map((x, i) => cand(key(0x70 + i), x * 100_000n, 1_000_000n, 1_000_000n + x * 100_000n, x * 1_300_000n)),
    },
    {
      name: "tiny-pnl-one-raw",
      shortfall: 2n,
      candidates: [cand(key(0x83), 1n, 1n, 2n, 10n), cand(key(0x81), 1n, 1n, 2n, 10n), cand(key(0x82), 1n, 1n, 2n, 10n)],
    },
    {
      name: "batch-of-eight",
      shortfall: 4_321n * M,
      candidates: [...Array(8).keys()].map((i) => winner(key(0x90 + i), BigInt(200 + 137 * i) * M, BigInt(150 + 61 * ((i * 5) % 8)) * M, BigInt(2 + ((i * 3) % 9)))),
    },
    {
      name: "large-values",
      note: "pnl near 2^62, big leverage; exact 256-bit share math",
      shortfall: (1n << 62n) + 12_345n,
      candidates: [cand(key(0xe1), 1n << 61n, 1n << 40n, (1n << 61n) + (1n << 40n), U64_MAX), cand(key(0xe2), (1n << 62n) - 1n, 1n << 50n, 1n << 62n, 1n << 63n), cand(key(0xe3), 1n << 60n, 1n << 58n, 1n << 61n, 1n << 62n)],
    },
    {
      name: "score-saturation",
      note: "queue score / weight exceed u128 and saturate at u128::MAX (exact floor first, then min)",
      shortfall: 1n << 62n,
      candidates: [cand(key(0xf2), U64_MAX >> 1n, 0n, 0n, U64_MAX), cand(key(0xf1), U64_MAX >> 1n, 0n, 0n, U64_MAX), cand(key(0xf0), 1_000n, 1n, 1n, 1_000n)],
    },
  ];
  return s;
}

function randomScenarios(): Scenario[] {
  const rng = new Rng(0xad1_2026n);
  const out: Scenario[] = [];
  for (let n = 0; n < 40; n++) {
    const count = n < 30 ? rng.int(1, 8) : rng.int(9, 16);
    const mag = [1_000n, 1_000_000n, 1_000_000_000n, 1_000_000_000_000n][rng.int(0, 3)]!;
    const cands: Candidate[] = [];
    for (let i = 0; i < count; i++) {
      const pnl = rng.range(1n, mag * 1_000n);
      const margin = rng.int(0, 9) === 0 ? 0n : rng.range(1n, mag * 500n);
      const funding = rng.range(0n, mag);
      const eqRaw = margin + pnl - funding;
      const equity = eqRaw < 0n ? 0n : eqRaw;
      const notional = rng.int(0, 11) === 0 ? 0n : rng.range(1n, mag * 20_000n);
      cands.push(cand(rng.key(), pnl, margin, equity, notional));
      if (rng.int(0, 5) === 0 && i + 1 < count) {
        cands.push(cand(rng.key(), pnl, margin, equity, notional)); // exact tie, different key
        i++;
      }
    }
    const sum = cands.reduce((a, c) => a + c.pnl, 0n);
    const mode = rng.int(0, 9);
    const shortfall = mode === 0 ? sum + rng.range(0n, sum) : mode === 1 ? sum : rng.range(1n, sum);
    out.push({ name: `random-${String(n).padStart(2, "0")}`, shortfall, candidates: cands });
  }
  return out;
}

function genAdl(): GoldenFile {
  const g = new GoldenFile(
    "adl.json",
    "ADL ranking and allocation (math::adl / packages/core/src/adl.ts), PLAN 4.2-4.5. `cases` follow AdlGoldenCase (types.ts) plus `derived` per-candidate values in input order and `queueOrder` (rank_queue indices).",
    {
      cases: "math::adl::allocate(rule, &[Candidate], shortfall) -> AdlResult; derived.* = leverage_1e6 / queue_score / pro_rata_weight per candidate; derived.queueOrder = rank_queue",
      candidateLeverage1e6: "math::adl::leverage_1e6(&Candidate) -> u128",
      queueScore: "math::adl::queue_score(&Candidate) -> u128",
      proRataWeight: "math::adl::pro_rata_weight(&Candidate) -> u128",
      sizeReductionForTake: "math::adl::size_reduction_for_take(size, pnl, take) -> u64",
      compareKeys: "math::adl::cmp_keys(&a, &b) -> Ordering as -1/0/1",
    },
  );
  const rules: AdlRule[] = ["QUEUE", "PRO_RATA_RISK"];
  const all = [...handScenarios(), ...randomScenarios()];

  for (const sc of all) {
    for (const rule of rules) {
      const name = `${rule === "QUEUE" ? "queue" : "pro-rata"}/${sc.name}`;
      let error: string | null = null;
      let value: Record<string, unknown> | null = null;
      try {
        const res = core.allocate(rule, sc.candidates, sc.shortfall);
        const ref = rule === "QUEUE" ? refAdl.queue(sc.candidates, sc.shortfall) : refAdl.proRata(sc.candidates, sc.shortfall);
        const derived = {
          leverage1e6: sc.candidates.map((c) => core.candidateLeverage1e6(c)),
          queueScore: sc.candidates.map((c) => core.queueScore(c)),
          proRataWeight: sc.candidates.map((c) => core.proRataWeight(c)),
          queueOrder: core.rankQueue(sc.candidates),
        };
        const refScores = refAdl.queueScore;
        const refDerived = {
          leverage1e6: sc.candidates.map(refAdl.leverage),
          queueScore: sc.candidates.map(refScores),
          proRataWeight: sc.candidates.map(refAdl.weight),
          queueOrder: refAdl.rankBy(sc.candidates, sc.candidates.map((_, i) => i), sc.candidates.map(refScores)),
        };
        error = adlInvariants(sc.candidates, sc.shortfall, res);
        if (error === null && !same(derived, refDerived)) error = `derived mismatch core=${JSON.stringify(enc(derived))} ref=${JSON.stringify(enc(refDerived))}`;
        if (error === null && !same(res, ref)) error = `allocation mismatch core=${JSON.stringify(enc(res))} ref=${JSON.stringify(enc(ref))}`;
        value = { name, rule, note: sc.note, shortfall: sc.shortfall, candidates: sc.candidates, expected: res, derived };
      } catch (e) {
        error = `threw ${(e as Error).message}`;
      }
      g.item("cases", name, value, error);
    }
  }

  // Per-candidate score vectors (a compact cross-section of the scenarios, plus edge inputs).
  const scoreInputs: Candidate[] = [
    cand(key(0x01), 100n * E6, 10n * E6, 110n * E6, 1_000n * E6),
    cand(key(0x02), 1n, 0n, 0n, 1n),
    cand(key(0x03), 1n, 1n, 1n, 0n),
    cand(key(0x04), 999_999n, 1_000_000n, 1_999_999n, 3n),
    cand(key(0x05), U64_MAX, 1n, 1n, U64_MAX),
    cand(key(0x06), U64_MAX, U64_MAX, U64_MAX, U64_MAX),
    cand(key(0x07), 12_345_678n, 0n, 7n, 98_765_432_100n),
  ];
  for (const c of scoreInputs) {
    g.vec("candidateLeverage1e6", { candidate: c }, () => core.candidateLeverage1e6(c), { ref: () => refAdl.leverage(c) });
    g.vec("queueScore", { candidate: c }, () => core.queueScore(c), { ref: () => refAdl.queueScore(c) });
    g.vec("proRataWeight", { candidate: c }, () => core.proRataWeight(c), { ref: () => refAdl.weight(c) });
  }

  const srCases: [bigint, bigint, bigint, string?][] = [
    [1_000_000n, 3n, 1n, "ceil(333333.3)"],
    [1_000_000n, 3n, 3n, "take == pnl -> full size"],
    [1_000_000n, 3n, 4n, "take > pnl -> capped at size"],
    [1_000_000n, 3n, 0n, "take 0 -> 0"],
    [0n, 3n, 1n, "size 0 -> 0"],
    [5_000_000n, 0n, 1n, "pnl 0 -> full size"],
    [2_000_000n, 150_000_000n, 37_500_001n],
    [U64_MAX, U64_MAX - 1n, U64_MAX - 2n, "large"],
    [7n, 1_000_000n, 1n, "rounds up to 1"],
  ];
  for (const [size, pnl, take, note] of srCases) {
    g.vec("sizeReductionForTake", { size, pnl, take }, () => core.sizeReductionForTake(size, pnl, take), {
      ref: () => (take === 0n || size === 0n ? 0n : pnl === 0n ? size : min(size, ceilDiv(size * take, pnl))),
    }, note);
  }

  const keyPairs: [string, string][] = [
    [key(0x00), key(0x00)],
    [key(0x00, 0x00), key(0x00, 0x01)],
    [key(0x01, 0x00), key(0x00, 0xff)],
    [key(0xff), key(0x7f)],
  ];
  for (const [a, b] of keyPairs) {
    g.vec("compareKeys", { a, b }, () => BigInt(core.compareKeys(a, b)), { ref: () => (a < b ? -1n : a > b ? 1n : 0n) });
  }
  return g;
}

// =============================================================================================
// risk.json
// =============================================================================================

/** 1/sqrt(2*pi) at 1e30. */
const INV_SQRT_2PI_E30 = 398_942_280_401_432_677_939_946_059_934n;
const PHI_R = 10n ** 40n;

/** Exact-ish Phi(num/den) * 1e6, rounded to nearest, via the Maclaurin series at 1e40 precision. */
function refPhi1e6(num: bigint, den: bigint): bigint {
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const x = (num * PHI_R) / den;
  const ax = x < 0n ? -x : x;
  if (ax >= 8n * PHI_R) return x > 0n ? E6 : 0n;
  const x2 = (x * x) / PHI_R;
  let t = x;
  let sum = 0n;
  for (let n = 0n; n < 2_000n; n++) {
    if (n > 0n) t = -((t * x2) / PHI_R) / (2n * n);
    sum += t / (2n * n + 1n);
    if (t === 0n) break;
  }
  const phiR = PHI_R / 2n + (sum * INV_SQRT_2PI_E30) / 10n ** 30n;
  return (phiR * E6 + PHI_R / 2n) / PHI_R;
}

const refRisk = {
  twap: (samples: TwapSample[], now: bigint, windowSecs: bigint): bigint => {
    const start = now - windowSecs;
    const valid = samples.filter((s) => s.ts <= now);
    if (valid.length === 0) none();
    let weighted = 0n;
    let covered = 0n;
    valid.forEach((s, i) => {
      const end = i + 1 < valid.length ? valid[i + 1]!.ts : now;
      const st = max(s.ts, start);
      if (end > st) {
        weighted = u128(weighted + u128(s.prob * (end - st)));
        covered = u128(covered + (end - st));
      }
    });
    if (covered === 0n) {
      const atNow = valid.filter((s) => s.ts === now);
      return atNow.length === 1 ? atNow[0]!.prob : none();
    }
    return u64(weighted / covered);
  },
  covers: (samples: TwapSample[], now: bigint, windowSecs: bigint): boolean => samples.filter((s) => s.ts <= now).some((s) => s.ts <= now - windowSecs),
  addonTwap: (samples: TwapSample[], now: bigint, windowSecs: bigint): bigint => (refRisk.covers(samples, now, windowSecs) ? refRisk.twap(samples, now, windowSecs) : none()),
  ramp: (p: bigint, p0: bigint, span: bigint) => {
    if (p0 >= E6 || p <= p0) return 0n;
    return min((span * (min(p, E6) - p0)) / (E6 - p0), span);
  },
  targetAddon: (p: bigint, p0: bigint, maxBps: bigint) => refRisk.ramp(p, p0, maxBps),
  step: (cur: bigint, target: bigint, maxStep: bigint) => (target > cur ? cur + min(target - cur, maxStep) : cur - min(cur - target, maxStep)),
  canStep: (last: bigint, now: bigint, stepSecs: bigint) => now - last >= stepSecs,
  feeShare: (p: bigint, p0: bigint, base: bigint, maxBps: bigint) => {
    const span = maxBps > base ? maxBps - base : 0n;
    return min(min(base + refRisk.ramp(p, p0, span), U64_MAX), maxBps);
  },
  i80f48: (raw: bigint) => (raw > ONE_I80F48 ? none() : (raw * E6) / ONE_I80F48),
};

const NORM_TOL = 3n; // |core - exact| in 1e6 units; target 2e-6 (+ rounding)

function checkNorm(z: bigint, out: bigint | null): string | null {
  if (out === null) return "null";
  if (out < 0n || out > E6) return `out of [0, 1e6]: ${out}`;
  const exact = refPhi1e6(z, E6);
  const d = out > exact ? out - exact : exact - out;
  return d <= NORM_TOL ? null : `core=${out} exact~${exact} (|diff| ${d} > ${NORM_TOL})`;
}

function genRisk(): GoldenFile {
  const g = new GoldenFile(
    "risk.json",
    "Risk engine and pm-AMM implied probability (math::risk / packages/core/src/risk.ts), PLAN 4.6. normCdf1e6 / pmYesProbability1e6 are bit-exact core outputs; they were additionally checked to be within 3e-6 of the exact normal CDF.",
    {
      twap: "math::risk::twap(&[TwapSample], now: i64, window_secs: i64) -> Option<u64>; samples = [{ts, prob}] chronological",
      twapCoversWindow: "math::risk::twap_covers_window(&[TwapSample], now: i64, window_secs: i64) -> bool",
      addonTwap: "math::risk::addon_twap(&[TwapSample], now: i64, window_secs: i64) -> Option<u64> (twap only if the window is fully covered)",
      targetAddonBps: "math::risk::target_addon_bps(p_twap, p0, addon_max_bps) -> u64",
      stepAddon: "math::risk::step_addon(current_bps, target_bps, max_step_bps) -> u64",
      canStep: "math::risk::can_step(last_update_ts: i64, now: i64, step_secs: i64) -> bool",
      insuranceFeeShareBps: "math::risk::insurance_fee_share_bps(p_twap, p0, fee_base_bps, fee_max_bps) -> u64",
      normCdf1e6: "math::risk::norm_cdf_1e6(z_1e6: i64) -> u64",
      pmYesProbability1e6: "math::risk::pm_yes_probability_1e6(l_zero: u128, reserve_yes: u128, reserve_no: u128, end_ts: i64, last_accrual_ts: i64) -> Option<u64>",
      i80f48ToProb1e6: "math::risk::i80f48_to_prob_1e6(raw: u128) -> Option<u64>",
      addonSchedules: "composite (update_risk_addon semantics, see `addonScheduleRules`)",
    },
  );

  // ---- twap
  const S = (ts: bigint, prob: bigint): TwapSample => ({ ts, prob });
  const ring: TwapSample[] = [...Array(32).keys()].map((i) => S(10_000n + 60n * BigInt(i), 20_000n + 15_000n * BigInt(i)));
  const twapCases: [TwapSample[], bigint, bigint, string?][] = [
    [[], 1_000n, 1_800n, "no samples -> None"],
    [[S(1_000n, 400_000n)], 1_000n, 1_800n, "single sample at now -> its prob"],
    [[S(1_000n, 400_000n), S(1_000n, 500_000n)], 1_000n, 1_800n, "two samples at now, zero coverage -> None"],
    [[S(900n, 400_000n)], 1_000n, 1_800n, "single sample before now"],
    [[S(2_000n, 400_000n)], 1_000n, 1_800n, "only future samples -> None"],
    [[S(0n, 100_000n), S(600n, 300_000n), S(1_200n, 600_000n)], 1_800n, 1_800n, "three equal segments"],
    [[S(0n, 100_000n), S(600n, 300_000n), S(1_200n, 600_000n)], 1_800n, 900n, "window clips the first segment"],
    [[S(-5_000n, 10_000n), S(1_000n, 900_000n)], 1_500n, 1_800n, "old sample clipped to window start"],
    [[S(0n, 100_000n), S(500n, 200_000n), S(2_000n, 999_999n)], 1_000n, 1_800n, "future sample ignored"],
    [[S(0n, 1n), S(1n, 2n), S(2n, 2n)], 3n, 1_800n, "floor((1+2+2)/3)=1"],
    [[S(0n, 333_333n), S(1n, 333_334n)], 3n, 10n, "floor"],
    [[S(0n, 500_000n)], 100n, 0n, "zero window -> no coverage -> None"],
    [[S(100n, 500_000n)], 100n, 0n, "zero window, sample at now -> prob"],
    [ring, 10_000n + 60n * 31n + 30n, 1_800n, "full 32-sample ring"],
    [ring, 10_000n + 60n * 40n, 600n, "ring, short window, stale tail"],
    [[S(0n, 1_000_000n), S(1_800n, 0n)], 1_800n, 1_800n, "last sample at now has zero duration"],
  ];
  for (const [samples, now, windowSecs, note] of twapCases) {
    g.vec("twap", { samples, now, windowSecs }, () => core.twap(samples, now, windowSecs), { ref: () => refRisk.twap(samples, now, windowSecs) }, note);
  }
  const coverCases: [TwapSample[], bigint, bigint, string?][] = [
    ...twapCases,
    [[S(1_000n, 900_000n)], 2_799n, 1_800n, "one sample, 1 s short of a full window"],
    [[S(1_000n, 900_000n)], 2_800n, 1_800n, "one sample exactly a full window old"],
    [[S(1_000n, 30_000n), S(2_700n, 990_000n)], 2_800n, 1_800n, "covered: old sample + fresh spike"],
    [[S(1_100n, 30_000n), S(2_700n, 990_000n)], 2_800n, 1_800n, "fresh window: spike would be most of the TWAP"],
    [[S(1_000n, 30_000n), S(5_000n, 990_000n)], 2_800n, 1_800n, "future sample ignored"],
  ];
  for (const [samples, now, windowSecs, note] of coverCases) {
    g.vec("twapCoversWindow", { samples, now, windowSecs }, () => core.twapCoversWindow(samples, now, windowSecs), { ref: () => refRisk.covers(samples, now, windowSecs) }, note);
    g.vec("addonTwap", { samples, now, windowSecs }, () => core.addonTwap(samples, now, windowSecs), { ref: () => refRisk.addonTwap(samples, now, windowSecs) }, note);
  }

  // ---- target add-on / fee share
  const pList = [0n, 1n, 19_999n, 20_000n, 20_001n, 23_267n, 50_000n, 100_000n, 260_000n, 510_000n, 750_000n, 999_999n, 1_000_000n, 1_500_000n];
  const addonParams: [bigint, bigint, string?][] = [
    [20_000n, 300n, "defaults P0 2%, max 300"],
    [0n, 300n, "p0 0"],
    [500_000n, 1_000n],
    [1_000_000n, 300n, "p0 >= 1e6 -> 0"],
    [20_000n, 0n, "max 0"],
  ];
  for (const [p0, addonMaxBps, note] of addonParams) {
    for (const pTwap of pList) {
      g.vec("targetAddonBps", { pTwap, p0, addonMaxBps }, () => core.targetAddonBps(pTwap, p0, addonMaxBps), { ref: () => refRisk.targetAddon(pTwap, p0, addonMaxBps) }, note);
    }
  }
  g.vec("targetAddonBps", { pTwap: U64_MAX, p0: 20_000n, addonMaxBps: U64_MAX }, () => core.targetAddonBps(U64_MAX, 20_000n, U64_MAX), { ref: () => refRisk.targetAddon(U64_MAX, 20_000n, U64_MAX) }, "u64 extremes");
  const feeParams: [bigint, bigint, bigint, string?][] = [
    [20_000n, 2_000n, 5_000n, "defaults"],
    [0n, 0n, 10_000n],
    [20_000n, 5_000n, 5_000n, "base == max"],
    [20_000n, 6_000n, 5_000n, "misconfigured base > max -> max"],
  ];
  for (const [p0, feeBaseBps, feeMaxBps, note] of feeParams) {
    for (const pTwap of pList) {
      g.vec("insuranceFeeShareBps", { pTwap, p0, feeBaseBps, feeMaxBps }, () => core.insuranceFeeShareBps(pTwap, p0, feeBaseBps, feeMaxBps), { ref: () => refRisk.feeShare(pTwap, p0, feeBaseBps, feeMaxBps) }, note);
    }
  }

  // ---- step / canStep
  const stepCases: [bigint, bigint, bigint, string?][] = [
    [0n, 300n, 25n, "up by max step"],
    [290n, 300n, 25n, "up, clipped at target"],
    [300n, 0n, 25n, "down by max step"],
    [10n, 0n, 25n, "down, clipped at target"],
    [100n, 100n, 25n, "at target"],
    [0n, 300n, 0n, "step 0"],
    [0n, U64_MAX, U64_MAX, "u64 extremes"],
    [U64_MAX, 0n, 1n],
  ];
  for (const [currentBps, targetBps, maxStepBps, note] of stepCases) {
    g.vec("stepAddon", { currentBps, targetBps, maxStepBps }, () => core.stepAddon(currentBps, targetBps, maxStepBps), { ref: () => refRisk.step(currentBps, targetBps, maxStepBps) }, note);
  }
  const canCases: [bigint, bigint, bigint, string?][] = [
    [0n, 300n, 300n, "exactly step"],
    [0n, 299n, 300n],
    [1_000n, 1_000n, 0n, "step 0 always allowed"],
    [-600n, -300n, 300n, "negative ts"],
    [500n, 100n, 300n, "clock behind last update"],
    [I64_MIN, I64_MAX, 300n, "i64 extremes (i128 difference)"],
    [I64_MAX, I64_MIN, I64_MIN, "negative step"],
  ];
  for (const [lastUpdateTs, now, stepSecs, note] of canCases) {
    g.vec("canStep", { lastUpdateTs, now, stepSecs }, () => core.canStep(lastUpdateTs, now, stepSecs), { ref: () => refRisk.canStep(lastUpdateTs, now, stepSecs) }, note);
  }

  // ---- normal CDF
  const zs = new Set<bigint>([0n, 1n, -1n, 100_000n, 500_000n, 674_490n, 1_000_000n, 1_281_552n, 1_644_854n, 1_959_964n, 2_000_000n, 2_326_348n, 2_575_829n, 3_000_000n, 3_090_232n, 4_000_000n, 5_000_000n, 6_000_000n, 7_999_999n, 8_000_000n, 10_000_000n]);
  for (const z of [...zs]) zs.add(-z);
  for (let z = -6_000_000n; z <= 6_000_000n; z += 250_000n) zs.add(z);
  const zrng = new Rng(0xcdf_0001n);
  for (let i = 0; i < 24; i++) zs.add(zrng.range(0n, 9_000_000n) - 4_500_000n);
  for (const z of [...zs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    g.vec("normCdf1e6", { z1e6: z }, () => core.normCdf1e6(z), { check: (o) => checkNorm(z, o) });
  }
  for (const z of [I64_MAX, I64_MIN]) {
    g.vec("normCdf1e6", { z1e6: z }, () => core.normCdf1e6(z), { ref: () => (z > 0n ? E6 : 0n) }, "i64 extreme saturates");
  }

  // ---- pm-AMM implied probability
  const Q = ONE_I80F48;
  const pmCases: [bigint, bigint, bigint, bigint, bigint, string?][] = [
    [100n * Q, 1_000n * Q, 1_000n * Q, 86_400n, 0n, "balanced reserves -> 0.5"],
    [100n * Q, 1_000n * Q, 1_000n * Q + 6_000n * Q, 3_600n, 0n, "z = 1 (dt perfect square)"],
    [100n * Q, 7_000n * Q, 1_000n * Q, 3_600n, 0n, "z = -1"],
    [Q, 0n, 30n * Q, 3_600n, 0n, "z = 0.5"],
    [Q / 2n, 10n * Q, 0n, 1_000_100n, 100n, "uses last_accrual_ts, not now"],
    [12_345n * Q + 6789n, 3n * Q + 1n, 987n * Q + 55n, 1_800_000_123n, 1_799_913_723n, "non-square dt, odd raw bits"],
    [Q, 0n, 1_000_000n * Q, 100n, 0n, "z > 8 -> clamp 999900"],
    [Q, 1_000_000n * Q, 0n, 100n, 0n, "z < -8 -> clamp 100"],
    [Q, 0n, 37_190n * Q / 10_000n, 1n, 0n, "z ~ 3.719 -> ~0.9999 clamp boundary"],
    [0n, Q, Q, 100n, 0n, "l_zero 0 -> None"],
    [Q, Q, Q, 100n, 100n, "end_ts == last_accrual_ts -> None"],
    [Q, Q, Q, 100n, 200n, "end_ts < last_accrual_ts -> None"],
    [1n << 120n, Q, 2n * Q, 1_000_000n, 0n, "l_zero * sqrt overflows u128 -> None"],
    [1n, 0n, U128_MAX, 1n, 0n, "huge ratio saturates"],
    [Q, 5n * Q, 5n * Q + 1n, I64_MAX, I64_MIN, "i64 extremes in dt"],
  ];
  for (const [lZero, reserveYes, reserveNo, endTs, lastAccrualTs, note] of pmCases) {
    const args = { lZero, reserveYes, reserveNo, endTs, lastAccrualTs };
    g.vec("pmYesProbability1e6", args, () => core.pmYesProbability1e6(lZero, reserveYes, reserveNo, endTs, lastAccrualTs), {
      check: (out) => {
        let expectNone = lZero === 0n || endTs <= lastAccrualTs;
        let s = 0n;
        if (!expectNone) {
          const dt = endTs - lastAccrualTs;
          s = runRef(() => u128(dt * 10n ** 12n)) === null ? 0n : (() => {
            let lo = 0n, hi = 1n << 64n;
            const x = dt * 10n ** 12n;
            while (lo < hi) {
              const mid = (lo + hi + 1n) >> 1n;
              if (mid * mid <= x) lo = mid;
              else hi = mid - 1n;
            }
            return lo;
          })();
          if (s === 0n || lZero * s > U128_MAX) expectNone = true;
        }
        if (expectNone) return out === null ? null : `expected None, core=${out}`;
        if (out === null) return "core returned null";
        const exact = refPhi1e6((reserveNo - reserveYes) * E6, lZero * s);
        const want = exact < 100n ? 100n : exact > 999_900n ? 999_900n : exact;
        const d = out > want ? out - want : want - out;
        return d <= NORM_TOL ? null : `core=${out} exact~${want}`;
      },
    }, note);
  }

  // ---- I80F48 -> probability
  for (const raw of [0n, 1n, Q / 2n, Q / 3n, (Q * 3n) / 10n, Q - 1n, Q, Q + 1n, U128_MAX]) {
    g.vec("i80f48ToProb1e6", { raw }, () => core.i80f48ToProb1e6(raw), { ref: () => refRisk.i80f48(raw) });
  }

  // ---- add-on schedules (update_risk_addon semantics)
  interface Params { p0: bigint; addonMaxBps: bigint; maxStepBps: bigint; stepSecs: bigint; mmBaseBps: bigint; feeBaseBps: bigint; feeMaxBps: bigint; twapWindowSecs: bigint }
  const D: Params = { p0: 20_000n, addonMaxBps: 300n, maxStepBps: 25n, stepSecs: 300n, mmBaseBps: 500n, feeBaseBps: 2_000n, feeMaxBps: 5_000n, twapWindowSecs: 1_800n };
  interface Tick { ts: bigint; pTwap?: bigint }
  type Fns = { twap: typeof core.addonTwap; target: typeof core.targetAddonBps; step: typeof core.stepAddon; can: typeof core.canStep; fee: typeof core.insuranceFeeShareBps };
  const coreFns: Fns = { twap: core.addonTwap, target: core.targetAddonBps, step: core.stepAddon, can: core.canStep, fee: core.insuranceFeeShareBps };
  const refFns: Fns = {
    twap: (s, n, w) => runRef(() => refRisk.addonTwap(s, n, w)),
    target: refRisk.targetAddon,
    step: refRisk.step,
    can: refRisk.canStep,
    fee: refRisk.feeShare,
  };
  const simulate = (f: Fns, p: Params, init: { addonBps: bigint; lastUpdateTs: bigint; feeShareBps: bigint }, ticks: Tick[], samples?: TwapSample[]) => {
    let addon = init.addonBps;
    let last = init.lastUpdateTs;
    let fee = init.feeShareBps;
    let target = 0n;
    return ticks.map((t) => {
      const pTwap = t.pTwap !== undefined ? t.pTwap : f.twap(samples ?? [], t.ts, p.twapWindowSecs);
      const stepped = pTwap !== null && f.can(last, t.ts, p.stepSecs);
      if (stepped) {
        target = f.target(pTwap, p.p0, p.addonMaxBps);
        addon = f.step(addon, target, p.maxStepBps);
        fee = f.fee(pTwap, p.p0, p.feeBaseBps, p.feeMaxBps);
        last = t.ts;
      }
      return { ts: t.ts, pTwap, stepped, targetBps: target, addonBps: addon, mmBps: p.mmBaseBps + addon, feeShareBps: fee, lastUpdateTs: last };
    });
  };
  const every = (n: number, dt: bigint, p: (i: number) => bigint, t0 = 1_000n): Tick[] => [...Array(n).keys()].map((i) => ({ ts: t0 + dt * BigInt(i), pTwap: p(i) }));
  const spikeSamples: TwapSample[] = [...Array(32).keys()].map((i) => S(BigInt(i) * 120n, i < 8 ? 15_000n : i < 20 ? 600_000n : 30_000n));
  const schedules: { name: string; note: string; params: Params; ticks: Tick[]; samples?: TwapSample[] }[] = [
    { name: "ramp-up-to-target", note: "p jumps to 51% (target 150); one +25 step per 300 s", params: D, ticks: every(9, 300n, () => 510_000n) },
    { name: "rate-limited", note: "ticks every 100 s: only every third tick may step", params: D, ticks: every(12, 100n, () => 999_999n) },
    { name: "spike-then-calm", note: "up to the max, then decays by 25 per step", params: D, ticks: every(20, 300n, (i) => (i < 12 ? 1_000_000n : 10_000n)) },
    { name: "below-p0", note: "p <= P0: target 0, fee share base", params: D, ticks: every(4, 300n, (i) => [0n, 10_000n, 19_999n, 20_000n][i]!) },
    { name: "oscillating-target", note: "target moves both ways faster than the step", params: D, ticks: every(10, 300n, (i) => (i % 2 === 0 ? 800_000n : 120_000n)) },
    { name: "custom-params", note: "non-default params: max 1000, step 100 / 60 s", params: { ...D, p0: 50_000n, addonMaxBps: 1_000n, maxStepBps: 100n, stepSecs: 60n, mmBaseBps: 300n }, ticks: every(14, 45n, (i) => 100_000n + 70_000n * BigInt(i)) },
    {
      name: "twap-driven-ring",
      note: "pTwap = addonTwap(samples, ts, twapWindowSecs) (twap only once the window is fully covered); null pTwap -> no step",
      params: D,
      samples: spikeSamples,
      ticks: [-100n, 0n, 600n, 1_200n, 1_800n, 2_400n, 3_000n, 3_600n, 4_200n, 4_800n].map((ts) => ({ ts })),
    },
  ];
  const init = { addonBps: 0n, lastUpdateTs: 0n, feeShareBps: D.feeBaseBps };
  for (const sc of schedules) {
    const ini = { ...init, feeShareBps: sc.params.feeBaseBps };
    let error: string | null = null;
    let value: Record<string, unknown> | null = null;
    try {
      const out = simulate(coreFns, sc.params, ini, sc.ticks, sc.samples);
      const ref = simulate(refFns, sc.params, ini, sc.ticks, sc.samples);
      if (!same(out, ref)) error = `core=${JSON.stringify(enc(out))} ref=${JSON.stringify(enc(ref))}`;
      value = { name: sc.name, note: sc.note, params: sc.params, initial: ini, samples: sc.samples, ticks: sc.ticks, expected: out };
    } catch (e) {
      error = `threw ${(e as Error).message}`;
    }
    g.item("addonSchedules", sc.name, value, error);
  }
  g.extra.addonScheduleRules = [
    "State starts at `initial` {addonBps, lastUpdateTs, feeShareBps}; `targetBps` reported before the first step is 0.",
    "Per tick: pTwap = tick.pTwap if present, else addonTwap(samples, tick.ts, params.twapWindowSecs) (null unless some sample has ts <= tick.ts - twapWindowSecs).",
    "stepped = pTwap != null && canStep(lastUpdateTs, tick.ts, params.stepSecs).",
    "If stepped: targetBps = targetAddonBps(pTwap, p0, addonMaxBps); addonBps = stepAddon(addonBps, targetBps, maxStepBps); feeShareBps = insuranceFeeShareBps(pTwap, p0, feeBaseBps, feeMaxBps); lastUpdateTs = tick.ts.",
    "mmBps = mmBaseBps + addonBps. expected[i] is the state after tick i.",
  ];
  return g;
}

// =============================================================================================
// main
// =============================================================================================

function main(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { check: { type: "boolean", default: false }, out: { type: "string" } },
    allowPositionals: false,
  });
  const outDir = resolve(values.out ?? resolve(REPO_ROOT, "fixtures/golden"));
  const files = [genFixed(), genPosition(), genAdl(), genRisk()];
  let pendingTotal = 0;
  let diffs = 0;
  if (!values.check) mkdirSync(outDir, { recursive: true });
  for (const f of files) {
    const text = f.render();
    const path = resolve(outDir, f.file);
    const count = Object.values(f.vectors).reduce((a, v) => a + v.length, 0) + Object.entries(f.extra).filter(([k]) => k !== "addonScheduleRules").reduce((a, [, v]) => a + v.length, 0);
    pendingTotal += f.pending.length;
    for (const m of f.messages) console.error(`PENDING ${m}`);
    if (values.check) {
      const current = existsSync(path) ? readFileSync(path, "utf8") : null;
      const ok = current === text;
      if (!ok) diffs++;
      console.log(`${ok ? "ok     " : "DIFFERS"} ${f.file}: ${count} vectors, ${f.pending.length} pending`);
    } else {
      writeFileSync(path, text);
      console.log(`wrote ${path}: ${count} vectors, ${f.pending.length} pending parity`);
    }
  }
  if (pendingTotal > 0) {
    console.error(`\n${pendingTotal} vector(s) withheld: packages/core disagrees with the reference (see PENDING lines). Fix core and re-run.`);
  }
  if (pendingTotal > 0 || diffs > 0) process.exitCode = 1;
}

main();
