// ADL allocation tests (PHASES Phase 4): QUEUE vs PRO_RATA_RISK, conservation, determinism, ties,
// insufficient profit / socialized loss, edge cases. Pure TS, offline: no RPC, no keypair, no .env.
// Rust parity for the shared golden vectors: `cargo test -p astraea --test golden`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADL_BATCH,
  allocate,
  allocateProRata,
  allocateProRataSequential,
  allocateQueue,
  candidateLeverage1e6,
  compareKeys,
  keyToHex,
  proRataWeight,
  queueScore,
  rankQueue,
  sizeReductionForTake,
  type AdlResult,
  type AdlRule,
  type Candidate,
} from "@astraea/core";

const ROOT = resolve(import.meta.dirname, "..");
const readJson = (p: string): any => JSON.parse(readFileSync(resolve(ROOT, p), "utf8"));
const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const RULES: AdlRule[] = ["QUEUE", "PRO_RATA_RISK"];

// ------------------------------------------------------------------------------------------------
// Deterministic helpers (no Math.random anywhere)
// ------------------------------------------------------------------------------------------------

/** 64-bit LCG; returns a uniform-ish value in [0, mod). */
function prng(seed: bigint) {
  let s = seed & U64_MAX;
  return (mod: bigint): bigint => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & U64_MAX;
    return mod <= 0n ? 0n : (s >> 11n) % mod;
  };
}
type Rnd = ReturnType<typeof prng>;

const keyOf = (i: number): string => i.toString(16).padStart(4, "0").repeat(16);

/** Random candidate sets in several "shapes" so ties, zero weights and huge values all occur. */
function randomCands(rnd: Rnd, n: number): Candidate[] {
  const shape = rnd(5n);
  return Array.from({ length: n }, (_, i) => {
    const key = keyOf(Number(rnd(shape === 1n ? 4n : 60_000n))); // shape 1: duplicate keys likely
    let pnl = 1n + rnd(1_000_000_000n);
    let margin = 1n + rnd(200_000_000n);
    let equity = rnd(2_000_000_000n);
    let notional = 1n + rnd(20_000_000_000n);
    if (shape === 2n) {
      // Identical economics -> score / weight ties everywhere.
      pnl = 777_777n;
      margin = 100n;
      equity = 1_000n;
      notional = 5_000n;
    } else if (shape === 3n) {
      // Zero weights (notional 0) mixed with normal ones.
      if (rnd(2n) === 0n) notional = 0n;
      if (rnd(4n) === 0n) margin = 0n;
      if (rnd(4n) === 0n) equity = 0n;
    } else if (shape === 4n) {
      // Large values near the u64 range.
      pnl = 1n + rnd(U64_MAX / 64n);
      margin = rnd(3n) === 0n ? 1n : rnd(U64_MAX);
      equity = rnd(3n) === 0n ? 0n : rnd(U64_MAX);
      notional = rnd(U64_MAX);
    }
    return { key, pnl, margin, equity, notional };
  });
}

const sumPnl = (cs: Candidate[]): bigint => cs.reduce((a, c) => a + c.pnl, 0n);
const takes = (r: AdlResult): bigint[] => r.allocations.map((a) => a.take);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

function shuffle<T>(rnd: Rnd, xs: T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Number(rnd(BigInt(i + 1)));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Multiset of (key, pnl, ..) -> take, robust to duplicate keys. */
function takeBag(cands: Candidate[], r: AdlResult): string[] {
  return cands
    .map((c, i) => `${c.key}|${c.pnl}|${c.margin}|${c.equity}|${c.notional}|${r.allocations[i]!.take}`)
    .sort();
}

/** The invariants every allocator must satisfy (PLAN 4.3-4.5). */
function checkConservation(cands: Candidate[], shortfall: bigint, r: AdlResult, label: string): void {
  const total = sumPnl(cands);
  expect(r.allocations.length, label).toBe(cands.length);
  r.allocations.forEach((a, i) => {
    expect(a.key, label).toBe(cands[i]!.key);
    expect(a.take >= 0n, label).toBe(true);
    expect(a.take <= cands[i]!.pnl, label).toBe(true);
  });
  expect(takes(r).reduce((a, b) => a + b, 0n), label).toBe(r.totalTaken);
  expect(r.totalTaken + r.socialized, label).toBe(shortfall);
  expect(r.totalTaken, label).toBe(min(shortfall, total));
  expect(r.socialized >= 0n, label).toBe(true);
  if (total >= shortfall) expect(r.socialized, label).toBe(0n);
  else {
    // Insufficient profit: every winner gives all of its pnl, the rest is socialised.
    expect(takes(r), label).toEqual(cands.map((c) => c.pnl));
    expect(r.socialized, label).toBe(shortfall - total);
  }
}

// ------------------------------------------------------------------------------------------------
// Independent reference implementations written straight from PLAN 4.3 / 4.4 (not from adl.ts)
// ------------------------------------------------------------------------------------------------

function refLeverage(c: Candidate): bigint {
  return (c.notional * 1_000_000n) / (c.equity > 1n ? c.equity : 1n);
}
function refScore(c: Candidate): bigint {
  const ratio = (c.pnl * 1_000_000n) / (c.margin > 1n ? c.margin : 1n);
  const s = (ratio * refLeverage(c)) / 1_000_000n;
  return s > U128_MAX ? U128_MAX : s;
}
function refWeight(c: Candidate): bigint {
  const w = (c.pnl * refLeverage(c)) / 1_000_000n;
  return w > U128_MAX ? U128_MAX : w;
}
function refOrder(cands: Candidate[], idx: number[], score: (i: number) => bigint): number[] {
  return [...idx].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa !== sb) return sa > sb ? -1 : 1;
    const ka = cands[a]!.key.toLowerCase();
    const kb = cands[b]!.key.toLowerCase();
    if (ka !== kb) return ka < kb ? -1 : 1;
    return a - b;
  });
}
function refQueue(cands: Candidate[], shortfall: bigint): bigint[] {
  const out = cands.map(() => 0n);
  let rem = shortfall;
  for (const i of refOrder(cands, cands.map((_, i) => i), (i) => refScore(cands[i]!))) {
    const t = min(cands[i]!.pnl, rem);
    out[i] = t;
    rem -= t;
  }
  return out;
}
function refProRata(cands: Candidate[], shortfall: bigint): bigint[] {
  const n = cands.length;
  const out = cands.map(() => 0n);
  if (sumPnl(cands) <= shortfall) return cands.map((c) => c.pnl);
  let s = shortfall;
  const done = new Array<boolean>(n).fill(false);
  const phase = (w: bigint[], start: number[]): void => {
    let a = start;
    while (a.length > 0 && s > 0n) {
      const W = a.reduce((acc, i) => acc + w[i]!, 0n);
      const share = new Map(a.map((i) => [i, min((s * w[i]!) / W, s)]));
      const capped = a.filter((i) => share.get(i)! >= cands[i]!.pnl);
      if (capped.length > 0) {
        for (const i of capped) {
          out[i] = cands[i]!.pnl;
          done[i] = true;
          s -= cands[i]!.pnl;
        }
        a = a.filter((i) => !capped.includes(i));
        continue;
      }
      let dust = s;
      for (const i of a) {
        out[i] = share.get(i)!;
        dust -= out[i]!;
      }
      const order = refOrder(cands, a, (i) => w[i]!);
      let progress = true;
      while (dust > 0n && progress) {
        progress = false;
        for (const i of order) {
          if (dust > 0n && out[i]! < cands[i]!.pnl) {
            out[i] = out[i]! + 1n;
            dust -= 1n;
            progress = true;
          }
        }
      }
      for (const i of a) done[i] = true;
      s = dust;
      return;
    }
  };
  const w1 = cands.map(refWeight);
  phase(w1, cands.map((_, i) => i).filter((i) => w1[i]! > 0n));
  if (s > 0n) {
    const w2 = cands.map((c) => c.pnl);
    phase(w2, cands.map((_, i) => i).filter((i) => !done[i] && cands[i]!.pnl > 0n));
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------------------------------------

describe("scores and weights (PLAN 4.2-4.4)", () => {
  it("hand-computed leverage, queue score and pro-rata weight", () => {
    // notional 10_000e6, equity 2_000e6 -> leverage 5x (5e6); pnl 500e6 / margin 1_500e6 -> 0.333333
    const c: Candidate = { key: keyOf(1), pnl: 500_000_000n, margin: 1_500_000_000n, equity: 2_000_000_000n, notional: 10_000_000_000n };
    expect(candidateLeverage1e6(c)).toBe(5_000_000n);
    expect(queueScore(c)).toBe((333_333n * 5_000_000n) / 1_000_000n); // 1_666_665
    expect(proRataWeight(c)).toBe((500_000_000n * 5_000_000n) / 1_000_000n);
  });

  it("zero equity / zero margin are clamped to 1 (no division by zero)", () => {
    const c: Candidate = { key: keyOf(2), pnl: 3n, margin: 0n, equity: 0n, notional: 7n };
    expect(candidateLeverage1e6(c)).toBe(7_000_000n);
    expect(queueScore(c)).toBe((3_000_000n * 7_000_000n) / 1_000_000n);
    expect(proRataWeight(c)).toBe(21n);
    expect(proRataWeight({ ...c, notional: 0n })).toBe(0n);
  });

  it("scores saturate at u128::MAX instead of overflowing", () => {
    const c: Candidate = { key: keyOf(3), pnl: U64_MAX, margin: 0n, equity: 0n, notional: U64_MAX };
    expect(queueScore(c)).toBe(U128_MAX);
    expect(proRataWeight(c) <= U128_MAX).toBe(true);
  });

  it("matches the reference formulas on random inputs", () => {
    const rnd = prng(0xad10n);
    for (let iter = 0; iter < 400; iter++) {
      for (const c of randomCands(rnd, 4)) {
        expect(queueScore(c)).toBe(refScore(c));
        expect(proRataWeight(c)).toBe(refWeight(c));
      }
    }
  });

  it("rejects out-of-range inputs (u64 domain, like the program)", () => {
    const ok: Candidate = { key: keyOf(4), pnl: 1n, margin: 1n, equity: 1n, notional: 1n };
    for (const bad of [{ pnl: -1n }, { pnl: U64_MAX + 1n }, { margin: -1n }, { equity: U64_MAX + 1n }, { notional: -5n }]) {
      for (const rule of RULES) expect(() => allocate(rule, [{ ...ok, ...bad }], 1n)).toThrow();
    }
    for (const rule of RULES) {
      expect(() => allocate(rule, [ok], -1n)).toThrow();
      expect(() => allocate(rule, [ok], U64_MAX + 1n)).toThrow();
    }
    expect(() => allocateProRataSequential([ok], -1n)).toThrow();
  });
});

describe("QUEUE vs PRO_RATA_RISK allocation", () => {
  // A: small, hugely levered winner. B: big, low-leverage winner. C: medium.
  const A: Candidate = { key: keyOf(0xa), pnl: 100_000_000n, margin: 10_000_000n, equity: 110_000_000n, notional: 2_200_000_000n };
  const B: Candidate = { key: keyOf(0xb), pnl: 900_000_000n, margin: 9_000_000_000n, equity: 9_900_000_000n, notional: 9_900_000_000n };
  const C: Candidate = { key: keyOf(0xc), pnl: 300_000_000n, margin: 300_000_000n, equity: 600_000_000n, notional: 3_000_000_000n };
  const cands = [A, B, C];

  it("QUEUE ranks by (pnl/margin)*leverage and takes from the top only", () => {
    // A: ratio 10, lev 20 -> 200; C: ratio 1, lev 5 -> 5; B: ratio 0.1, lev 1 -> 0.1
    expect(rankQueue(cands)).toEqual([0, 2, 1]);
    const r = allocateQueue(cands, 250_000_000n);
    expect(takes(r)).toEqual([100_000_000n, 0n, 150_000_000n]);
    expect(r.totalTaken).toBe(250_000_000n);
    expect(r.socialized).toBe(0n);
  });

  it("PRO_RATA_RISK spreads the same shortfall over every winner by pnl*leverage", () => {
    const S = 100_000_000n;
    const r = allocateProRata(cands, S);
    const w = cands.map(proRataWeight); // 2000e6, 900e6, 1500e6
    expect(w).toEqual([2_000_000_000n, 900_000_000n, 1_500_000_000n]);
    const W = w.reduce((a, b) => a + b, 0n);
    // No caps here (each share < pnl): take_i is floor(S*w_i/W) plus at most one unit of dust.
    r.allocations.forEach((a, i) => {
      const f = (S * w[i]!) / W;
      expect(a.take === f || a.take === f + 1n).toBe(true);
    });
    expect(r.totalTaken).toBe(S);
    expect(takes(r).every((t) => t > 0n)).toBe(true);
    // Every winner is hit, but nobody loses as much as QUEUE's top pick lost relative to pnl:
    // A gives up 100% of its pnl under QUEUE but well under half under PRO_RATA_RISK.
    expect(r.allocations[0]!.take * 2n < A.pnl).toBe(true);
  });

  it("PRO_RATA_RISK caps at pnl and re-spreads (water-filling)", () => {
    // Shortfall large enough that A's proportional share exceeds its pnl.
    const S = 1_000_000_000n;
    const r = allocateProRata(cands, S);
    expect(r.allocations[0]!.take).toBe(A.pnl);
    expect(r.totalTaken).toBe(S);
    // Round 1: A's share 1000*2000/4400 = 454.5e6 >= 100e6 -> A capped. Round 2: the remaining
    // 900e6 by weight 900:1500 gives C 562.5e6 >= 300e6 -> C capped. Round 3: B alone gets 600e6.
    expect(takes(r)).toEqual([100_000_000n, 600_000_000n, 300_000_000n]);
    // QUEUE on the same shortfall: A then C in full, B the rest -> identical totals, different path.
    expect(takes(allocateQueue(cands, S))).toEqual([100_000_000n, 600_000_000n, 300_000_000n]);
    // A smaller shortfall where only A caps: rest split 900:1500 between B and C.
    const S2 = 400_000_000n;
    const r2 = allocateProRata(cands, S2);
    expect(r2.allocations[0]!.take).toBe(A.pnl);
    const rest = S2 - A.pnl;
    const fb = (rest * 900n) / 2400n;
    const fc = (rest * 1500n) / 2400n;
    expect(r2.allocations[1]!.take - fb >= 0n && r2.allocations[1]!.take - fb <= 1n).toBe(true);
    expect(r2.allocations[2]!.take - fc >= 0n && r2.allocations[2]!.take - fc <= 1n).toBe(true);
    expect(r2.totalTaken).toBe(S2);
  });

  it("cascading caps across several rounds still conserve exactly", () => {
    const cs: Candidate[] = [
      { key: keyOf(1), pnl: 10n, margin: 1n, equity: 1n, notional: 1_000_000n },
      { key: keyOf(2), pnl: 20n, margin: 1n, equity: 1n, notional: 100_000n },
      { key: keyOf(3), pnl: 1_000n, margin: 1n, equity: 1n, notional: 1n },
    ];
    const r = allocateProRata(cs, 500n);
    expect(takes(r)).toEqual([10n, 20n, 470n]);
    expect(takes(r)).toEqual(refProRata(cs, 500n));
  });

  it("matches the independent reference implementations on many seeded cases", () => {
    const rnd = prng(20251010n);
    for (let iter = 0; iter < 1500; iter++) {
      const cands = randomCands(rnd, Number(rnd(12n)));
      const total = sumPnl(cands);
      const shortfall = min(rnd(total * 2n + 2n), U64_MAX);
      expect(takes(allocateQueue(cands, shortfall)), `queue iter ${iter}`).toEqual(refQueue(cands, shortfall));
      expect(takes(allocateProRata(cands, shortfall)), `pro-rata iter ${iter}`).toEqual(refProRata(cands, shortfall));
    }
  });

  it("QUEUE structure: rank-order prefix, at most one partial take", () => {
    const rnd = prng(31n);
    for (let iter = 0; iter < 600; iter++) {
      const cands = randomCands(rnd, 1 + Number(rnd(15n)));
      const shortfall = rnd(sumPnl(cands) + 1n);
      const r = allocateQueue(cands, shortfall);
      const order = rankQueue(cands);
      let partials = 0;
      let seenNotFull = false;
      for (const i of order) {
        const t = r.allocations[i]!.take;
        const full = t === cands[i]!.pnl;
        if (seenNotFull) expect(t, `iter ${iter}: take after a partial/zero`).toBe(0n);
        if (!full) {
          if (t > 0n) partials++;
          seenNotFull = true;
        }
      }
      expect(partials <= 1).toBe(true);
    }
  });

  it("PRO_RATA_RISK fairness: among uncapped phase-1 winners, more weight never means a smaller take", () => {
    const rnd = prng(77n);
    for (let iter = 0; iter < 600; iter++) {
      const cands = randomCands(rnd, 2 + Number(rnd(10n)));
      const shortfall = rnd(sumPnl(cands) + 1n);
      const r = allocateProRata(cands, shortfall);
      const w = cands.map(proRataWeight);
      const open = cands.map((c, i) => i).filter((i) => w[i]! > 0n && r.allocations[i]!.take < cands[i]!.pnl);
      for (const i of open)
        for (const j of open)
          if (w[i]! > w[j]!) expect(r.allocations[i]!.take >= r.allocations[j]!.take, `iter ${iter}`).toBe(true);
    }
  });

  it("PRO_RATA_RISK never leaves a positive-weight winner untouched while a zero-weight winner pays", () => {
    const rnd = prng(78n);
    for (let iter = 0; iter < 600; iter++) {
      const cands = randomCands(rnd, 2 + Number(rnd(10n)));
      const shortfall = rnd(sumPnl(cands) + 1n);
      const r = allocateProRata(cands, shortfall);
      const w = cands.map(proRataWeight);
      const zeroPays = cands.some((_, i) => w[i] === 0n && r.allocations[i]!.take > 0n);
      if (zeroPays) {
        // Phase 2 only runs after every positive-weight winner has been taken in full.
        cands.forEach((c, i) => {
          if (w[i]! > 0n) expect(r.allocations[i]!.take, `iter ${iter}`).toBe(c.pnl);
        });
      }
    }
  });
});

describe("conservation (property-style, seeded)", () => {
  it("totalTaken = min(shortfall, sum pnl), takes in [0, pnl], socialized = shortfall - taken", () => {
    const rnd = prng(0xc0115e7n);
    for (let iter = 0; iter < 2000; iter++) {
      const cands = randomCands(rnd, Number(rnd(17n)));
      const total = sumPnl(cands);
      // Bias the shortfall around the interesting boundary sum(pnl).
      const mode = rnd(4n);
      let shortfall =
        mode === 0n ? rnd(total + 1n) : mode === 1n ? total : mode === 2n ? total + rnd(1_000n) : rnd(total * 3n + 3n);
      shortfall = min(shortfall, U64_MAX);
      for (const rule of RULES) checkConservation(cands, shortfall, allocate(rule, cands, shortfall), `${rule} #${iter}`);
      checkConservation(cands, shortfall, allocateProRataSequential(cands, shortfall), `seq #${iter}`);
    }
  });

  it("shortfall exactly equal to sum(pnl) takes everything, socializes nothing", () => {
    const rnd = prng(5n);
    for (let iter = 0; iter < 200; iter++) {
      const cands = randomCands(rnd, 1 + Number(rnd(10n)));
      const total = sumPnl(cands);
      if (total > U64_MAX) continue;
      for (const r of [...RULES.map((x) => allocate(x, cands, total)), allocateProRataSequential(cands, total)]) {
        expect(takes(r)).toEqual(cands.map((c) => c.pnl));
        expect(r.socialized).toBe(0n);
      }
    }
  });

  it("monotone in shortfall: a bigger shortfall never takes less in total", () => {
    const rnd = prng(6n);
    for (let iter = 0; iter < 300; iter++) {
      const cands = randomCands(rnd, 1 + Number(rnd(10n)));
      const a = rnd(sumPnl(cands) + 1n);
      const b = a + rnd(sumPnl(cands) + 1n);
      if (b > U64_MAX) continue;
      for (const rule of RULES) expect(allocate(rule, cands, b).totalTaken >= allocate(rule, cands, a).totalTaken).toBe(true);
    }
  });

  it("golden vectors (shared with Rust) satisfy the invariants and match the reference", () => {
    const doc = readJson("fixtures/golden/adl.json");
    expect(doc.cases.length).toBeGreaterThan(0);
    for (const c of doc.cases) {
      const cands: Candidate[] = c.candidates.map((x: any) => ({
        key: x.key,
        pnl: BigInt(x.pnl),
        margin: BigInt(x.margin),
        equity: BigInt(x.equity),
        notional: BigInt(x.notional),
      }));
      const sf = BigInt(c.shortfall);
      const r = allocate(c.rule as AdlRule, cands, sf);
      checkConservation(cands, sf, r, c.name);
      const ref = c.rule === "QUEUE" ? refQueue(cands, sf) : refProRata(cands, sf);
      expect(takes(r), c.name).toEqual(ref);
      expect(r.totalTaken.toString(), c.name).toBe(c.expected.totalTaken);
      expect(r.socialized.toString(), c.name).toBe(c.expected.socialized);
    }
  });
});

describe("determinism", () => {
  it("same input -> identical output, and inputs are not mutated", () => {
    const rnd = prng(8n);
    for (let iter = 0; iter < 200; iter++) {
      const cands = randomCands(rnd, Number(rnd(12n)));
      const snapshot = JSON.stringify(cands, (_, v) => (typeof v === "bigint" ? v.toString() : v));
      const sf = rnd(sumPnl(cands) * 2n + 1n);
      for (const rule of RULES) expect(allocate(rule, cands, sf)).toEqual(allocate(rule, cands.map((c) => ({ ...c })), sf));
      expect(allocateProRataSequential(cands, sf)).toEqual(allocateProRataSequential(cands, sf));
      expect(JSON.stringify(cands, (_, v) => (typeof v === "bigint" ? v.toString() : v))).toBe(snapshot);
    }
  });

  it("any permutation of the input yields the same per-candidate takes (distinct keys)", () => {
    const rnd = prng(9n);
    for (let iter = 0; iter < 300; iter++) {
      const n = 2 + Number(rnd(BigInt(ADL_BATCH * 2)));
      // distinct keys: index-derived
      const cands = randomCands(rnd, n).map((c, i) => ({ ...c, key: keyOf(i * 131 + 7) }));
      const sf = rnd(sumPnl(cands) + 1n);
      const perm = shuffle(rnd, cands);
      for (const rule of RULES) {
        expect(takeBag(perm, allocate(rule, perm, sf))).toEqual(takeBag(cands, allocate(rule, cands, sf)));
      }
      expect(takeBag(perm, allocateProRataSequential(perm, sf))).toEqual(takeBag(cands, allocateProRataSequential(cands, sf)));
    }
  });

  it("hex case and base58 encodings of the same key rank identically", () => {
    const hex = "ff".repeat(31) + "01";
    expect(keyToHex(hex.toUpperCase())).toBe(hex);
    // 32 zero bytes in base58 is 32 '1's.
    expect(keyToHex("1".repeat(32))).toBe("00".repeat(32));
    expect(compareKeys("1".repeat(32), hex)).toBe(-1);
    expect(compareKeys(hex.toUpperCase(), hex)).toBe(0);
    expect(() => keyToHex("0OIl")).toThrow();
  });
});

describe("ties", () => {
  const base = { pnl: 1_000n, margin: 10n, equity: 100n, notional: 1_000n };

  it("QUEUE: equal scores are broken by pubkey bytes ascending, regardless of input order", () => {
    const lo = { ...base, key: "00".repeat(31) + "ff" };
    const mid = { ...base, key: "01" + "00".repeat(31) };
    const hi = { ...base, key: "ff".repeat(32) };
    for (const order of [[hi, lo, mid], [mid, hi, lo], [lo, mid, hi]]) {
      const r = allocateQueue(order, 1_500n);
      const byKey = new Map(r.allocations.map((a) => [a.key, a.take]));
      expect(byKey.get(lo.key)).toBe(1_000n);
      expect(byKey.get(mid.key)).toBe(500n);
      expect(byKey.get(hi.key)).toBe(0n);
    }
  });

  it("PRO_RATA_RISK: identical weights split evenly, dust goes to lowest key first", () => {
    const ks = ["0c", "0a", "0b"].map((b) => ({ ...base, key: b.repeat(32) }));
    const r = allocateProRata(ks, 1_001n); // 333 each, 2 dust units -> 0a, 0b
    const byKey = new Map(r.allocations.map((a) => [a.key, a.take]));
    expect(byKey.get("0a".repeat(32))).toBe(334n);
    expect(byKey.get("0b".repeat(32))).toBe(334n);
    expect(byKey.get("0c".repeat(32))).toBe(333n);
  });

  it("first-byte difference dominates last-byte difference", () => {
    const a = { ...base, key: "00" + "ff".repeat(31) };
    const b = { ...base, key: "01" + "00".repeat(31) };
    expect(takes(allocateQueue([b, a], 1_000n))).toEqual([0n, 1_000n]);
  });

  it("duplicate keys fall back to input index (stable, deterministic)", () => {
    const k = "ab".repeat(32);
    const r = allocateQueue([{ ...base, key: k }, { ...base, key: k }], 1_200n);
    expect(takes(r)).toEqual([1_000n, 200n]);
    const p = allocateProRata([{ ...base, key: k }, { ...base, key: k }], 1_001n);
    expect(takes(p)).toEqual([501n, 500n]);
  });

  it("dust never exceeds one unit per active candidate when nobody is capped", () => {
    const rnd = prng(10n);
    for (let iter = 0; iter < 400; iter++) {
      const n = 1 + Number(rnd(9n));
      const cands = Array.from({ length: n }, (_, i) => ({
        key: keyOf(i),
        pnl: 1_000_000_000n + rnd(1_000_000n),
        margin: 1n + rnd(1_000_000n),
        equity: 1n + rnd(1_000_000n),
        notional: 1n + rnd(1_000_000n),
      }));
      const w = cands.map(proRataWeight);
      if (w.some((x) => x === 0n)) continue;
      const W = w.reduce((a, b) => a + b, 0n);
      const S = rnd(1_000_000_000n); // < every pnl: no caps possible
      const r = allocateProRata(cands, S);
      r.allocations.forEach((a, i) => {
        const f = (S * w[i]!) / W;
        expect(a.take - f >= 0n && a.take - f <= 1n, `iter ${iter}`).toBe(true);
      });
    }
  });
});

describe("insufficient profit / socialized loss (PLAN 4.5)", () => {
  const cs: Candidate[] = [
    { key: keyOf(1), pnl: 40n, margin: 10n, equity: 50n, notional: 500n },
    { key: keyOf(2), pnl: 60n, margin: 10n, equity: 70n, notional: 100n },
  ];
  for (const rule of RULES) {
    it(`${rule}: takes every pnl and socializes the rest`, () => {
      const r = allocate(rule, cs, 250n);
      expect(takes(r)).toEqual([40n, 60n]);
      expect(r.totalTaken).toBe(100n);
      expect(r.socialized).toBe(150n);
    });
    it(`${rule}: no candidates -> whole shortfall socialized`, () => {
      const r = allocate(rule, [], 123n);
      expect(r).toEqual({ allocations: [], totalTaken: 0n, socialized: 123n });
    });
    it(`${rule}: zero shortfall -> nobody pays`, () => {
      const r = allocate(rule, cs, 0n);
      expect(takes(r)).toEqual([0n, 0n]);
      expect(r.socialized).toBe(0n);
    });
    it(`${rule}: one raw unit of shortfall`, () => {
      const r = allocate(rule, cs, 1n);
      expect(r.totalTaken).toBe(1n);
      expect(r.socialized).toBe(0n);
    });
  }
  it("sequential pro-rata socializes exactly like the batch rule", () => {
    const r = allocateProRataSequential(cs, 250n);
    expect(takes(r)).toEqual([40n, 60n]);
    expect(r.socialized).toBe(150n);
  });
});

describe("edge cases", () => {
  it("single candidate takes min(pnl, shortfall) under every rule", () => {
    const c: Candidate = { key: keyOf(1), pnl: 500n, margin: 1n, equity: 1n, notional: 1n };
    for (const sf of [0n, 1n, 499n, 500n, 501n, 10_000n]) {
      for (const r of [...RULES.map((x) => allocate(x, [c], sf)), allocateProRataSequential([c], sf)]) {
        expect(r.allocations[0]!.take).toBe(min(500n, sf));
        expect(r.socialized).toBe(sf - min(500n, sf));
      }
    }
  });

  it("all-zero weights: PRO_RATA_RISK falls back to pnl-weighted phase 2", () => {
    const cs: Candidate[] = [
      { key: keyOf(1), pnl: 300n, margin: 1n, equity: 1n, notional: 0n },
      { key: keyOf(2), pnl: 100n, margin: 1n, equity: 1n, notional: 0n },
    ];
    const r = allocateProRata(cs, 200n);
    expect(takes(r)).toEqual([150n, 50n]);
    const s = allocateProRataSequential(cs, 200n);
    expect(s.totalTaken).toBe(200n);
  });

  it("zero-pnl candidates are never charged", () => {
    const cs: Candidate[] = [
      { key: keyOf(1), pnl: 0n, margin: 1n, equity: 1n, notional: 1_000n },
      { key: keyOf(2), pnl: 10n, margin: 1n, equity: 1n, notional: 1_000n },
    ];
    for (const r of [...RULES.map((x) => allocate(x, cs, 5n)), allocateProRataSequential(cs, 5n)]) {
      expect(r.allocations[0]!.take).toBe(0n);
      expect(r.allocations[1]!.take).toBe(5n);
    }
  });

  it("near-u64 values conserve without overflow (saturating scores, exact sums)", () => {
    const big = U64_MAX / 4n;
    const cs: Candidate[] = Array.from({ length: 4 }, (_, i) => ({
      key: keyOf(i),
      pnl: big - BigInt(i),
      margin: 1n,
      equity: 0n,
      notional: U64_MAX - BigInt(i),
    }));
    for (const sf of [U64_MAX, big, big * 3n + 1n, 1n]) {
      for (const rule of RULES) checkConservation(cs, sf, allocate(rule, cs, sf), `${rule} ${sf}`);
      checkConservation(cs, sf, allocateProRataSequential(cs, sf), `seq ${sf}`);
    }
  });

  it("sequential (batched on-chain) pro-rata covers exactly the same total as batch pro-rata above ADL_BATCH", () => {
    const rnd = prng(11n);
    for (let iter = 0; iter < 300; iter++) {
      const n = ADL_BATCH + 1 + Number(rnd(BigInt(ADL_BATCH * 2)));
      const cands = randomCands(rnd, n).map((c, i) => ({ ...c, key: keyOf(i * 17 + 1) }));
      const sf = rnd(sumPnl(cands) + 1n);
      const s = allocateProRataSequential(cands, sf);
      expect(s.totalTaken).toBe(allocateProRata(cands, sf).totalTaken);
    }
  });

  it("sizeReductionForTake: realises >= take, never exceeds size, exact edges", () => {
    expect(sizeReductionForTake(1_000n, 100n, 0n)).toBe(0n);
    expect(sizeReductionForTake(0n, 100n, 10n)).toBe(0n);
    expect(sizeReductionForTake(1_000n, 0n, 10n)).toBe(1_000n);
    expect(sizeReductionForTake(1_000n, 100n, 100n)).toBe(1_000n);
    expect(sizeReductionForTake(1_000n, 100n, 1n)).toBe(10n);
    expect(sizeReductionForTake(1_000n, 300n, 1n)).toBe(4n); // ceil(1000/300)
    expect(() => sizeReductionForTake(-1n, 1n, 1n)).toThrow();
    const rnd = prng(12n);
    for (let iter = 0; iter < 1000; iter++) {
      const size = 1n + rnd(U64_MAX >> 1n);
      const pnl = 1n + rnd(U64_MAX >> 1n);
      const take = rnd(pnl + 1n);
      const r = sizeReductionForTake(size, pnl, take);
      expect(r >= 0n && r <= size).toBe(true);
      expect((r * pnl) / size >= take).toBe(true); // pro-rata realised pnl covers the take
      if (r > 0n) expect(((r - 1n) * pnl) / size < take || r === size).toBe(true); // minimal (ceil)
    }
  });
});
