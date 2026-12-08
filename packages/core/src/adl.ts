/**
 * ADL ranking and allocation (mirror of programs/astraea/src/math/adl.rs, PLAN 4.2-4.5).
 * bigint only, no floats. Ties: pubkey bytes ascending (keys may be given as 64-char hex or base58;
 * both are normalised to lowercase hex, whose string order == byte order).
 * Conservation: totalTaken + socialized == shortfall; totalTaken == shortfall whenever
 * sum(pnl) >= shortfall. Golden vectors: fixtures/golden/adl.json.
 *
 * Weights / scores saturate at u128::MAX (Rust uses saturating_mul there) so that both sides agree
 * on pathological inputs; all other intermediates are exact.
 */
import { FixedPointError } from "./fixed.js";
import type { AdlResult, AdlRule, Allocation, Candidate, KeyHex } from "./types.js";

const SCALE_1E6 = 1_000_000n;
const U64_MAX_ = (1n << 64n) - 1n;
const U128_MAX_ = (1n << 128n) - 1n;

// ---------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP: Record<string, number> = (() => {
  const m: Record<string, number> = {};
  for (let i = 0; i < B58_ALPHABET.length; i++) m[B58_ALPHABET[i]!] = i;
  return m;
})();
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const keyCache = new Map<string, KeyHex>();

/** Decode a base58 string to bytes (Bitcoin alphabet, leading '1' == 0x00). */
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const v = B58_MAP[ch];
    if (v === undefined) throw new FixedPointError(`invalid base58 character '${ch}'`);
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.push(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const out = new Uint8Array(zeros + body.length);
  for (let i = 0; i < body.length; i++) out[zeros + i] = body[body.length - 1 - i]!;
  return out;
}

/** Normalise a pubkey (64-char hex or base58) to 64 lowercase hex chars (byte order preserved). */
export function keyToHex(key: string): KeyHex {
  const cached = keyCache.get(key);
  if (cached !== undefined) return cached;
  let hex: string;
  if (HEX_KEY_RE.test(key)) {
    hex = key.toLowerCase();
  } else {
    const bytes = base58Decode(key);
    if (bytes.length !== 32) throw new FixedPointError(`pubkey must be 32 bytes, got ${bytes.length}`);
    hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  keyCache.set(key, hex);
  return hex;
}

/** -1 / 0 / 1 comparing keys byte-wise ascending (Rust `cmp_keys`). */
export function compareKeys(a: KeyHex, b: KeyHex): number {
  const ha = keyToHex(a);
  const hb = keyToHex(b);
  return ha < hb ? -1 : ha > hb ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------------------------

function u64(x: bigint, what: string): bigint {
  if (x < 0n || x > U64_MAX_) throw new FixedPointError(`${what} out of u64 range: ${x}`);
  return x;
}

function satU128(x: bigint): bigint {
  return x > U128_MAX_ ? U128_MAX_ : x;
}

function maxOne(x: bigint): bigint {
  return x > 1n ? x : 1n;
}

/** floor(notional * 1e6 / max(equity, 1n)). */
export function candidateLeverage1e6(c: Candidate): bigint {
  const notional = u64(c.notional, "notional");
  const equity = u64(c.equity, "equity");
  return (notional * SCALE_1E6) / maxOne(equity);
}

/**
 * ratio = floor(pnl*1e6 / max(margin,1)); score = min(floor(ratio * leverage1e6 / 1e6), u128::MAX).
 * The exact quotient is capped AFTER dividing (Rust mul_div_floor_sat, 256-bit intermediate).
 */
export function queueScore(c: Candidate): bigint {
  const pnl = u64(c.pnl, "pnl");
  const margin = u64(c.margin, "margin");
  const ratio = (pnl * SCALE_1E6) / maxOne(margin);
  return satU128((ratio * candidateLeverage1e6(c)) / SCALE_1E6);
}

/** w = min(floor(pnl * leverage1e6 / 1e6), u128::MAX) (cap after the exact division). */
export function proRataWeight(c: Candidate): bigint {
  const pnl = u64(c.pnl, "pnl");
  return satU128((pnl * candidateLeverage1e6(c)) / SCALE_1E6);
}

/** Indices sorted by `score` desc, then key bytes asc, then input index asc. */
function rankBy(cands: Candidate[], idx: number[], score: (i: number) => bigint): number[] {
  const s = new Map<number, bigint>();
  for (const i of idx) s.set(i, score(i));
  return [...idx].sort((a, b) => {
    const sa = s.get(a)!;
    const sb = s.get(b)!;
    if (sa !== sb) return sa > sb ? -1 : 1;
    const k = compareKeys(cands[a]!.key, cands[b]!.key);
    return k !== 0 ? k : a - b;
  });
}

/** Indices in QUEUE rank order: score desc, key asc. */
export function rankQueue(cands: Candidate[]): number[] {
  return rankBy(
    cands,
    cands.map((_, i) => i),
    (i) => queueScore(cands[i]!),
  );
}

function result(cands: Candidate[], takes: bigint[], shortfall: bigint): AdlResult {
  const allocations: Allocation[] = cands.map((c, i) => ({ key: c.key, take: takes[i]! }));
  const totalTaken = takes.reduce((a, b) => a + b, 0n);
  return { allocations, totalTaken, socialized: shortfall - totalTaken };
}

// ---------------------------------------------------------------------------------------------
// Allocation
// ---------------------------------------------------------------------------------------------

/**
 * Every Candidate field is a u64 in Rust; reject out-of-range values up front so every rule (and
 * every code path, including the sum(pnl) <= shortfall early return) validates the same way.
 */
function checkCandidates(cands: Candidate[]): void {
  for (const c of cands) {
    u64(c.pnl, "pnl");
    u64(c.margin, "margin");
    u64(c.equity, "equity");
    u64(c.notional, "notional");
  }
}

/** QUEUE: walk rank order, take min(pnl, remaining) until remaining == 0. */
export function allocateQueue(cands: Candidate[], shortfall: bigint): AdlResult {
  u64(shortfall, "shortfall");
  const takes = cands.map(() => 0n);
  let remaining = shortfall;
  for (const i of rankQueue(cands)) {
    if (remaining === 0n) break;
    const pnl = u64(cands[i]!.pnl, "pnl");
    const t = pnl < remaining ? pnl : remaining;
    takes[i] = t;
    remaining -= t;
  }
  return result(cands, takes, shortfall);
}

/**
 * PRO_RATA_RISK water-filling, a line-by-line port of adl.rs `allocate_pro_rata`:
 * 1. S = shortfall. If sum(pnl) <= S: take every pnl, socialise the rest (PLAN 4.5).
 * 2. Phase 1: active set A = candidates with w = proRataWeight > 0.
 * 3. Round: t_i = floor(S * w_i / sum_A w). Every i with t_i >= pnl_i is capped (take_i = pnl_i,
 *    removed from A, S -= pnl_i; all caps of a round applied together). Repeat while a round caps
 *    someone and A is non-empty and S > 0.
 * 4. When a round caps nobody: take_i = t_i for i in A; dust D = S - sum_A t_i is given +1 at a
 *    time in order w desc, key asc, index asc, cycling, skipping full candidates.
 * 5. Phase 2 (only if S > 0 is left): repeat 3-4 over candidates not yet taken from with pnl > 0,
 *    using w_i = pnl_i (dust order pnl desc, key asc, index asc).
 * The cap test is `t_i >= pnl_i` (adl.rs); PLAN.md writes `>`, the totals are identical.
 */
export function allocateProRata(cands: Candidate[], shortfall: bigint): AdlResult {
  u64(shortfall, "shortfall");
  checkCandidates(cands);
  const n = cands.length;
  const pnls = cands.map((c) => u64(c.pnl, "pnl"));
  const takes = cands.map(() => 0n);
  const sumPnl = pnls.reduce((a, b) => a + b, 0n);

  if (sumPnl <= shortfall) {
    for (let i = 0; i < n; i++) takes[i] = pnls[i]!;
    return result(cands, takes, shortfall);
  }

  const done = new Array<boolean>(n).fill(false);
  const state = { s: shortfall };

  const weights = cands.map((c) => proRataWeight(c));
  const active1: number[] = [];
  for (let i = 0; i < n; i++) if (weights[i]! > 0n) active1.push(i);
  waterFill(cands, pnls, weights, active1, state, takes, done);

  if (state.s > 0n) {
    const active2: number[] = [];
    for (let i = 0; i < n; i++) if (!done[i] && pnls[i]! > 0n) active2.push(i);
    waterFill(cands, pnls, pnls, active2, state, takes, done);
  }

  return result(cands, takes, shortfall);
}

/** adl.rs `water_fill`: one phase over `active`; updates state.s, takes and done. */
function waterFill(
  cands: Candidate[],
  pnls: bigint[],
  weights: bigint[],
  activeIn: number[],
  state: { s: bigint },
  takes: bigint[],
  done: boolean[],
): void {
  let active = activeIn;
  for (;;) {
    if (active.length === 0 || state.s === 0n) return;
    const sumW = active.reduce((a, i) => a + weights[i]!, 0n);
    const s = state.s;
    const shares = active.map((i) => {
      const q = (s * weights[i]!) / sumW;
      return q > s ? s : q;
    });
    let cappedAny = false;
    const keep: number[] = [];
    const keepShares: bigint[] = [];
    active.forEach((i, k) => {
      if (shares[k]! >= pnls[i]!) {
        cappedAny = true;
        takes[i] = pnls[i]!;
        done[i] = true;
        state.s -= pnls[i]!;
      } else {
        keep.push(i);
        keepShares.push(shares[k]!);
      }
    });
    if (cappedAny) {
      active = keep;
      continue;
    }
    let assigned = 0n;
    active.forEach((i, k) => {
      takes[i] = keepShares[k]!;
      assigned += keepShares[k]!;
    });
    let dust = state.s - assigned;
    const order = rankBy(cands, active, (i) => weights[i]!);
    while (dust > 0n) {
      let progressed = false;
      for (const i of order) {
        if (dust === 0n) break;
        if (takes[i]! < pnls[i]!) {
          takes[i] = takes[i]! + 1n;
          dust -= 1n;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
    for (const i of active) done[i] = true;
    state.s = dust;
    return;
  }
}

/**
 * Batched PRO_RATA_RISK (on-chain path when candidate_count > ADL_BATCH; adl_step.rs
 * `sequential_pro_rata_take`). Candidates are processed in key-ascending order. With S = remaining
 * shortfall and W / P = weight / pnl totals of the not-yet-processed candidates:
 * share = floor(S*w/W) (or floor(S*pnl/P) when W == 0); needed = max(0, S - (P - pnl));
 * take = min(pnl, max(share, needed), S); then S -= take, W -= w, P -= pnl. Stops once S == 0.
 * If S*w exceeds u128::MAX, w and W are shifted right by the smallest k that makes it fit.
 * `allocations` is in INPUT order, like `allocate`. With <= ADL_BATCH candidates the program uses
 * `allocate` instead.
 */
export function allocateProRataSequential(cands: Candidate[], shortfall: bigint): AdlResult {
  u64(shortfall, "shortfall");
  checkCandidates(cands);
  const pnls = cands.map((c) => u64(c.pnl, "pnl"));
  const weights = cands.map((c) => proRataWeight(c));
  const takes = cands.map(() => 0n);
  let w = weights.reduce((a, b) => a + b, 0n);
  let p = pnls.reduce((a, b) => a + b, 0n);
  let s = shortfall;
  const order = cands.map((_, i) => i).sort((a, b) => {
    const k = compareKeys(cands[a]!.key, cands[b]!.key);
    return k !== 0 ? k : a - b;
  });
  for (const i of order) {
    if (s === 0n) break;
    const pnl = pnls[i]!;
    const wi = weights[i]!;
    let share: bigint;
    if (w > 0n) share = propShareFloor(s, wi, w);
    else if (p > 0n) share = propShareFloor(s, pnl, p);
    else share = 0n;
    const rest = p - pnl;
    const needed = s > rest ? s - rest : 0n;
    let take = share > needed ? share : needed;
    if (take > pnl) take = pnl;
    if (take > s) take = s;
    takes[i] = take;
    s -= take;
    w -= wi;
    p -= pnl;
  }
  return result(cands, takes, shortfall);
}

/** adl_step.rs `prop_share_floor`: floor(s*w/total), shifting w and total right until s*w fits u128. */
function propShareFloor(s: bigint, w: bigint, total: bigint): bigint {
  if (total <= 0n || w > total) throw new FixedPointError("propShareFloor: invalid totals");
  for (let k = 0n; k < 128n; k++) {
    const wk = w >> k;
    const tk = total >> k;
    if (tk === 0n) throw new FixedPointError("propShareFloor: total shifted to 0");
    const prod = s * wk;
    if (prod <= U128_MAX_) {
      const q = prod / tk;
      return q < s ? q : s;
    }
  }
  throw new FixedPointError("propShareFloor: overflow");
}

export function allocate(rule: AdlRule, cands: Candidate[], shortfall: bigint): AdlResult {
  return rule === "QUEUE" ? allocateQueue(cands, shortfall) : allocateProRata(cands, shortfall);
}

/**
 * min(size, ceil(size * take / pnl)); 0n if take == 0n.
 * Precondition pnl > 0n; if pnl == 0n (and take > 0n) the whole size is returned.
 */
export function sizeReductionForTake(size: bigint, pnl: bigint, take: bigint): bigint {
  u64(size, "size");
  u64(pnl, "pnl");
  u64(take, "take");
  if (take === 0n || size === 0n) return 0n;
  if (pnl === 0n) return size;
  const r = (size * take + pnl - 1n) / pnl;
  return r < size ? r : size;
}
