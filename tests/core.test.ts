// Offline invariant + golden-vector tests for @astraea/core (no RPC, no keypair, no .env).
// Rust parity for the same golden files: `cargo test -p astraea --test golden`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADL_BATCH,
  REPLAY_RULES,
  allocate,
  allocateProRataSequential,
  normCdf1e6,
  parseFixture,
  replay,
  replayWithTrace,
  sizeReductionForTake,
  type AdlRule,
  type Candidate,
} from "@astraea/core";

const ROOT = resolve(import.meta.dirname, "..");
const readJson = (p: string): any => JSON.parse(readFileSync(resolve(ROOT, p), "utf8"));

// Deterministic PRNG (no Math.random in tests).
function prng(seed: bigint) {
  let s = seed;
  return (mod: bigint): bigint => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return (s >> 11n) % mod;
  };
}

function randomCands(rnd: (m: bigint) => bigint, n: number): Candidate[] {
  return Array.from({ length: n }, (_, i) => ({
    key: (i * 7 + 3).toString(16).padStart(2, "0").repeat(32),
    pnl: 1n + rnd(1_000_000_000n),
    margin: 1n + rnd(200_000_000n),
    equity: rnd(2_000_000_000n),
    notional: 1n + rnd(20_000_000_000n),
  }));
}

describe("golden vectors", () => {
  for (const f of ["fixed", "position", "adl", "risk"]) {
    it(`${f}.json has no pending parity`, () => {
      expect(readJson(`fixtures/golden/${f}.json`).pendingParity).toEqual([]);
    });
  }

  it("adl.json cases reproduce", () => {
    const doc = readJson("fixtures/golden/adl.json");
    for (const c of doc.cases) {
      const cands: Candidate[] = c.candidates.map((x: any) => ({
        key: x.key,
        pnl: BigInt(x.pnl),
        margin: BigInt(x.margin),
        equity: BigInt(x.equity),
        notional: BigInt(x.notional),
      }));
      const r = allocate(c.rule as AdlRule, cands, BigInt(c.shortfall));
      expect(r.totalTaken.toString(), c.name).toBe(c.expected.totalTaken);
      expect(r.socialized.toString(), c.name).toBe(c.expected.socialized);
      expect(r.allocations.map((a) => a.take.toString()), c.name).toEqual(c.expected.allocations.map((a: any) => a.take));
    }
  });

  it("normCdf1e6 stays within 2e-6 of the golden values and is monotone", () => {
    const doc = readJson("fixtures/golden/risk.json");
    for (const v of doc.vectors.normCdf1e6) expect(normCdf1e6(BigInt(v.z1e6)).toString()).toBe(v.expected);
    let prev = -1n;
    for (let z = -8_000_000n; z <= 8_000_000n; z += 10_007n) {
      const p = normCdf1e6(z);
      expect(p >= prev).toBe(true);
      prev = p;
    }
  });
});

describe("ADL allocation invariants", () => {
  const rules: AdlRule[] = ["QUEUE", "PRO_RATA_RISK"];
  it("conservation: totalTaken = min(shortfall, sum pnl), take_i <= pnl_i", () => {
    const rnd = prng(42n);
    for (let iter = 0; iter < 300; iter++) {
      const cands = randomCands(rnd, 1 + Number(rnd(14n)));
      const sum = cands.reduce((a, c) => a + c.pnl, 0n);
      const shortfall = rnd(sum * 2n + 1n);
      const results = [
        ...rules.map((r) => allocate(r, cands, shortfall)),
        allocateProRataSequential(cands, shortfall),
      ];
      for (const r of results) {
        const expected = shortfall < sum ? shortfall : sum;
        expect(r.totalTaken).toBe(expected);
        expect(r.totalTaken + r.socialized).toBe(shortfall);
        expect(r.allocations.reduce((a, x) => a + x.take, 0n)).toBe(r.totalTaken);
        r.allocations.forEach((a, i) => {
          expect(a.take >= 0n && a.take <= cands[i]!.pnl).toBe(true);
          expect(a.key).toBe(cands[i]!.key);
        });
      }
    }
  });

  it("input order does not change per-key allocations", () => {
    const rnd = prng(7n);
    for (let iter = 0; iter < 50; iter++) {
      const cands = randomCands(rnd, 2 + Number(rnd(BigInt(ADL_BATCH * 2 - 1))));
      const sum = cands.reduce((a, c) => a + c.pnl, 0n);
      const shortfall = rnd(sum + 1n);
      const reversed = [...cands].reverse();
      for (const rule of rules) {
        const a = new Map(allocate(rule, cands, shortfall).allocations.map((x) => [x.key, x.take]));
        const b = new Map(allocate(rule, reversed, shortfall).allocations.map((x) => [x.key, x.take]));
        expect(b).toEqual(a);
      }
    }
  });

  it("sizeReductionForTake realises at least the take", () => {
    const rnd = prng(99n);
    for (let iter = 0; iter < 500; iter++) {
      const size = 1n + rnd(10_000_000_000n);
      const pnl = 1n + rnd(1_000_000_000n);
      const take = rnd(pnl + 1n);
      const r = sizeReductionForTake(size, pnl, take);
      expect(r <= size).toBe(true);
      // Realised pnl on r (pro rata, floored) >= take.
      expect((r * pnl) / size >= take || r === size).toBe(true);
    }
  });
});

describe("replay fixtures", () => {
  for (const name of ["gap-crash", "short-squeeze", "thin-winners"]) {
    it(`cascade-${name}: per-rule identities hold`, () => {
      const fx = parseFixture(readJson(`fixtures/cascade-${name}.json`));
      const res = replay(fx);
      const traced = replayWithTrace(fx);
      for (const rule of REPLAY_RULES) {
        const r = res.perRule[rule];
        expect(r.totalTaken).toBe(r.shortfall - r.socialized + r.overshoot);
        if (rule !== "QUEUE_FULL_CLOSE") expect(r.overshoot).toBe(0n);
        expect(traced.perRule[rule].result).toEqual(r);
        expect(traced.perRule[rule].steps.length).toBe(fx.steps.length);
      }
      // Deterministic: a second run is identical.
      expect(replay(fx)).toEqual(res);
    });
  }
});
