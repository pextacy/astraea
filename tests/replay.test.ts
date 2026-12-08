// Crash replay tests (PHASES Phase 4): determinism, per-rule accounting identities, and
// "pro-rata overshoot <= Queue overshoot" on the shipped fixtures and on seeded synthetic cascades.
// Pure TS, offline: no RPC, no keypair, no .env.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RISK_PARAMS,
  REPLAY_RULES,
  allocate,
  parseFixture,
  replay,
  replayRule,
  replayWithTrace,
  unrealizedPnl,
  validateFixture,
  type ReplayFixture,
  type ReplayRule,
  type ReplayRuleTrace,
} from "@astraea/core";

const ROOT = resolve(import.meta.dirname, "..");
const readJson = (p: string): any => JSON.parse(readFileSync(resolve(ROOT, p), "utf8"));
const FIXTURES = ["gap-crash", "short-squeeze", "thin-winners"] as const;
const loadFixture = (name: string): ReplayFixture => parseFixture(readJson(`fixtures/cascade-${name}.json`));
const U64_MAX = (1n << 64n) - 1n;

function prng(seed: bigint) {
  let s = seed & U64_MAX;
  return (mod: bigint): bigint => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & U64_MAX;
    return mod <= 0n ? 0n : (s >> 11n) % mod;
  };
}
type Rnd = ReturnType<typeof prng>;

const ser = (x: unknown): string => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? `${v}n` : v));

/** Seeded synthetic cascade: levered longs and shorts, a random-walk path with a gap, a prob path. */
function syntheticFixture(rnd: Rnd, id: number): ReplayFixture {
  const n = 4 + Number(rnd(14n));
  const p0 = 50_000_000n + rnd(150_000_000n); // 50..200 USD
  const positions = Array.from({ length: n }, (_, i) => {
    const side = rnd(2n) === 0n ? ("LONG" as const) : ("SHORT" as const);
    const size = 100_000n + rnd(10_000_000_000n);
    const entryPrice = p0 - p0 / 20n + rnd(p0 / 10n + 1n);
    const notional = (size * entryPrice) / 1_000_000n;
    const lev = 2n + rnd(40n); // 2x..41x
    const margin = notional / lev + 1n;
    return { key: (id * 1000 + i + 1).toString(16).padStart(64, "0"), side, size, entryPrice, margin, lastFundingIndex: 0n };
  });
  const steps = [];
  let price = p0;
  let t = 0n;
  const m = 3 + Number(rnd(20n));
  const down = rnd(2n) === 0n;
  for (let k = 0; k < m; k++) {
    const gap = rnd(6n) === 0n;
    const mag = gap ? price / 8n + rnd(price / 8n + 1n) : rnd(price / 40n + 1n);
    const dir = rnd(4n) === 0n ? !down : down;
    price = dir ? price - mag : price + mag;
    if (price < 1_000_000n) price = 1_000_000n;
    t += 60n + rnd(900n);
    const step: { t: bigint; price: bigint; prob?: bigint } = { t, price };
    if (rnd(3n) !== 0n) step.prob = rnd(1_000_001n);
    steps.push(step);
  }
  const fx: ReplayFixture = {
    name: `synthetic-${id}`,
    description: "seeded synthetic cascade",
    symbol: "TEST-PERP",
    insuranceBalance: rnd(3n) === 0n ? 0n : rnd(20_000_000_000n),
    mmBaseBps: 300n + rnd(400n),
    positions,
    steps,
  };
  if (rnd(2n) === 0n) fx.riskParams = { addonStepSecs: 60n, maxAddonStepBps: 100n, twapWindowSecs: 600n };
  validateFixture(fx);
  return fx;
}

/** Accounting identities every rule trace must satisfy. */
function checkTrace(fx: ReplayFixture, rule: ReplayRule, tr: ReplayRuleTrace, label: string): void {
  const r = tr.result;
  expect(r.rule, label).toBe(rule);
  expect(tr.steps.length, label).toBe(fx.steps.length);
  expect(r.takenByPosition.map((x) => x.key), label).toEqual(fx.positions.map((p) => p.key));

  let insurance = fx.insuranceBalance;
  let shortfall = 0n;
  let socialized = 0n;
  let overshoot = 0n;
  let events = 0;
  const takenSum = fx.positions.map(() => 0n);
  const liquidated: string[] = [];
  const sideOf = new Map(fx.positions.map((p) => [p.key, p.side]));

  tr.steps.forEach((st, k) => {
    expect(st.t, label).toBe(fx.steps[k]!.t);
    expect(st.price, label).toBe(fx.steps[k]!.price);
    expect(st.mmBps, label).toBe(fx.mmBaseBps + st.addonBps);
    expect(st.addonBps >= 0n, label).toBe(true);
    if (rule !== "ASTRAEA") expect(st.addonBps, label).toBe(0n);
    for (const lq of st.liquidations) {
      liquidated.push(lq.key);
      if (lq.equity >= 0n) {
        expect(lq.toInsurance, label).toBe(lq.equity);
        expect(lq.insuranceCover + lq.shortfall, label).toBe(0n);
        insurance += lq.equity;
      } else {
        expect(lq.toInsurance, label).toBe(0n);
        expect(lq.insuranceCover <= insurance, label).toBe(true);
        expect(lq.insuranceCover + lq.shortfall, label).toBe(-lq.equity);
        // Insurance is used up before anything reaches ADL.
        if (lq.shortfall > 0n) expect(lq.insuranceCover, label).toBe(insurance);
        insurance -= lq.insuranceCover;
      }
      if (lq.shortfall > 0n) {
        events++;
        const eventTaken = lq.takes.reduce((a, x) => a + x.take, 0n);
        // Per-event identity: taken == shortfall - socialized + overshoot.
        expect(eventTaken, label).toBe(lq.shortfall - lq.socialized + lq.overshoot);
        expect(lq.socialized >= 0n && lq.overshoot >= 0n, label).toBe(true);
        expect(lq.socialized === 0n || lq.overshoot === 0n, label).toBe(true);
        if (rule !== "QUEUE_FULL_CLOSE") expect(lq.overshoot, label).toBe(0n);
        // Only the opposite side is ever deleveraged.
        const liqSide = sideOf.get(lq.key)!;
        for (const tk of lq.takes) if (tk.take > 0n) expect(sideOf.get(tk.key), label).not.toBe(liqSide);
        lq.takes.forEach((tk, j) => (takenSum[j] = takenSum[j]! + tk.take));
      } else {
        expect(lq.takes, label).toEqual([]);
        expect(lq.overshoot + lq.socialized, label).toBe(0n);
      }
      shortfall += lq.shortfall;
      socialized += lq.socialized;
      overshoot += lq.overshoot;
    }
    expect(st.insurance, label).toBe(insurance);
    expect(st.insurance >= 0n, label).toBe(true);
  });

  expect(tr.finalInsurance, label).toBe(insurance);
  expect(r.shortfall, label).toBe(shortfall);
  expect(r.socialized, label).toBe(socialized);
  expect(r.overshoot, label).toBe(overshoot);
  expect(r.adlEvents, label).toBe(events);
  expect(r.liquidated, label).toEqual(liquidated);
  expect(new Set(liquidated).size, label).toBe(liquidated.length); // a position is liquidated once
  expect(r.takenByPosition.map((x) => x.take), label).toEqual(takenSum);
  expect(r.totalTaken, label).toBe(takenSum.reduce((a, b) => a + b, 0n));
  expect(r.totalTaken, label).toBe(r.shortfall - r.socialized + r.overshoot);
  expect(r.positionsHit, label).toBe(takenSum.filter((x) => x > 0n).length);
  if (rule !== "QUEUE_FULL_CLOSE") expect(r.overshoot, label).toBe(0n);
  for (const p of tr.finalPositions) expect(p.size >= 0n && p.margin >= 0n, label).toBe(true);
  for (const k of liquidated) expect(tr.finalPositions.find((p) => p.key === k)!.size, label).toBe(0n);
}

describe("replay fixtures (fixtures/cascade-*.json)", () => {
  for (const name of FIXTURES) {
    describe(name, () => {
      const fx = loadFixture(name);
      const res = replay(fx);
      const traced = replayWithTrace(fx);

      it("is deterministic: repeated runs, fresh parses and single-rule runs agree exactly", () => {
        expect(ser(replay(fx))).toBe(ser(res));
        expect(ser(replay(loadFixture(name)))).toBe(ser(res));
        expect(ser(replayWithTrace(fx))).toBe(ser(traced));
        for (const rule of REPLAY_RULES) {
          expect(ser(replayRule(fx, rule).result)).toBe(ser(res.perRule[rule]));
          expect(ser(traced.perRule[rule].result)).toBe(ser(res.perRule[rule]));
        }
        expect(res.fixture).toBe(fx.name);
      });

      it("does not mutate the fixture", () => {
        const before = ser(fx);
        replay(fx);
        replayWithTrace(fx);
        expect(ser(fx)).toBe(before);
      });

      it("per-rule accounting identities hold on the full trace", () => {
        for (const rule of REPLAY_RULES) checkTrace(fx, rule, traced.perRule[rule], `${name}/${rule}`);
      });

      it("pro-rata overshoot <= Queue overshoot (and the partial rules never overshoot)", () => {
        const q = res.perRule.QUEUE_FULL_CLOSE.overshoot;
        for (const rule of ["QUEUE", "PRO_RATA_RISK", "ASTRAEA"] as const) {
          expect(res.perRule[rule].overshoot).toBe(0n);
          expect(res.perRule[rule].overshoot <= q).toBe(true);
        }
      });

      it("the fixture really is a cascade: ADL fires and the full-close baseline overshoots", () => {
        const q = res.perRule.QUEUE_FULL_CLOSE;
        expect(q.adlEvents).toBeGreaterThan(0);
        expect(q.shortfall).toBeGreaterThan(0n);
        expect(q.overshoot).toBeGreaterThan(0n);
        expect(res.perRule.QUEUE.adlEvents).toBeGreaterThan(0);
        expect(res.perRule.PRO_RATA_RISK.adlEvents).toBeGreaterThan(0);
      });

      it("the first ADL event is identical in shortfall across rules without a surcharge", () => {
        const first = (rule: ReplayRule) =>
          traced.perRule[rule].steps.flatMap((s) => s.liquidations).find((l) => l.shortfall > 0n)!;
        const base = first("QUEUE_FULL_CLOSE");
        for (const rule of ["QUEUE", "PRO_RATA_RISK"] as const) {
          expect(first(rule).key).toBe(base.key);
          expect(first(rule).shortfall).toBe(base.shortfall);
          expect(first(rule).insuranceCover).toBe(base.insuranceCover);
        }
        // QUEUE charges exactly the needed part of each full close: same per-event charge total.
        expect(first("QUEUE").takes.reduce((a, x) => a + x.take, 0n)).toBe(base.shortfall - base.socialized);
      });

      it("pro-rata spreads the loss over at least as many winners as QUEUE in the first event", () => {
        const first = (rule: ReplayRule) =>
          traced.perRule[rule].steps.flatMap((s) => s.liquidations).find((l) => l.shortfall > 0n)!;
        const hits = (rule: ReplayRule) => first(rule).takes.filter((x) => x.take > 0n).length;
        expect(hits("PRO_RATA_RISK") >= hits("QUEUE")).toBe(true);
        const maxTake = (rule: ReplayRule) => first(rule).takes.reduce((a, x) => (x.take > a ? x.take : a), 0n);
        expect(maxTake("PRO_RATA_RISK") <= maxTake("QUEUE_FULL_CLOSE")).toBe(true);
      });

      it("ASTRAEA's surcharge never increases the shortfall vs plain PRO_RATA_RISK on the fixture", () => {
        expect(res.perRule.ASTRAEA.shortfall <= res.perRule.PRO_RATA_RISK.shortfall).toBe(true);
        expect(res.perRule.ASTRAEA.totalTaken <= res.perRule.PRO_RATA_RISK.totalTaken).toBe(true);
        const steps = traced.perRule.ASTRAEA.steps;
        const rp = { ...DEFAULT_RISK_PARAMS, ...(fx.riskParams ?? {}) };
        let prev = 0n;
        for (const s of steps) {
          // Add-on is rate limited and capped.
          const d = s.addonBps > prev ? s.addonBps - prev : prev - s.addonBps;
          expect(d <= rp.maxAddonStepBps).toBe(true);
          expect(s.addonBps <= rp.mmAddonMaxBps).toBe(true);
          prev = s.addonBps;
        }
        expect(steps.some((s) => s.addonBps > 0n)).toBe(true);
      });
    });
  }

  it("event takes reproduce allocate() for the first event of the partial rules", () => {
    for (const name of FIXTURES) {
      const fx = loadFixture(name);
      for (const rule of ["QUEUE", "PRO_RATA_RISK"] as const) {
        const tr = replayRule(fx, rule);
        // Find the first event and rebuild its candidate set from the pre-event state. Before the
        // first ADL nobody has been deleveraged, so the opposite side is the untouched fixture minus
        // positions already liquidated earlier.
        let gone = new Set<string>();
        let found = false;
        for (const st of tr.steps) {
          for (const lq of st.liquidations) {
            if (lq.shortfall === 0n) {
              gone.add(lq.key);
              continue;
            }
            const liqSide = fx.positions.find((p) => p.key === lq.key)!.side;
            const cands = fx.positions
              .filter((p) => p.side !== liqSide && !gone.has(p.key) && p.size > 0n)
              .map((p) => ({ p, pnl: unrealizedPnl(p.side, p.size, p.entryPrice, st.price) }))
              .filter((x) => x.pnl > 0n)
              .map(({ p, pnl }) => {
                const eq = p.margin + pnl;
                return { key: p.key, pnl, margin: p.margin, equity: eq > 0n ? eq : 0n, notional: (p.size * st.price) / 1_000_000n };
              });
            const want = new Map(allocate(rule, cands, lq.shortfall).allocations.map((a) => [a.key, a.take]));
            for (const tk of lq.takes) expect(tk.take, `${name}/${rule}`).toBe(want.get(tk.key) ?? 0n);
            found = true;
            break;
          }
          if (found) break;
        }
        expect(found).toBe(true);
        gone = new Set();
      }
    }
  });
});

describe("replay on seeded synthetic cascades (property-style)", () => {
  it("determinism, identities and pro-rata overshoot <= Queue overshoot on 150 cascades", () => {
    const rnd = prng(101010n);
    let withAdl = 0;
    let withOvershoot = 0;
    for (let id = 0; id < 150; id++) {
      const fx = syntheticFixture(rnd, id);
      const tr = replayWithTrace(fx);
      expect(ser(replayWithTrace(fx)), fx.name).toBe(ser(tr));
      for (const rule of REPLAY_RULES) checkTrace(fx, rule, tr.perRule[rule], `${fx.name}/${rule}`);
      const q = tr.perRule.QUEUE_FULL_CLOSE.result.overshoot;
      for (const rule of ["QUEUE", "PRO_RATA_RISK", "ASTRAEA"] as const) {
        expect(tr.perRule[rule].result.overshoot <= q, fx.name).toBe(true);
      }
      if (tr.perRule.QUEUE.result.adlEvents > 0) withAdl++;
      if (q > 0n) withOvershoot++;
    }
    // The generator must actually exercise ADL, otherwise the property above is vacuous.
    expect(withAdl).toBeGreaterThan(20);
    expect(withOvershoot).toBeGreaterThan(10);
  });

  it("empty / trivial fixtures replay to zero", () => {
    const fx: ReplayFixture = {
      name: "empty",
      description: "",
      symbol: "X",
      insuranceBalance: 0n,
      mmBaseBps: 500n,
      positions: [],
      steps: [],
    };
    for (const rule of REPLAY_RULES) {
      const r = replayRule(fx, rule);
      expect(r.result.totalTaken + r.result.shortfall + r.result.overshoot + r.result.socialized).toBe(0n);
      expect(r.result.adlEvents).toBe(0);
      expect(r.steps).toEqual([]);
    }
    const flat = { ...fx, positions: [{ key: "aa".repeat(32), side: "LONG" as const, size: 0n, entryPrice: 1n, margin: 0n, lastFundingIndex: 0n }], steps: [{ t: 0n, price: 1n }] };
    expect(replay(flat).perRule.QUEUE.liquidated).toEqual([]);
  });

  it("bad debt with no opposite-side winners is fully socialized", () => {
    const fx: ReplayFixture = {
      name: "lonely",
      description: "",
      symbol: "X",
      insuranceBalance: 1_000_000n,
      mmBaseBps: 500n,
      positions: [
        { key: "01".repeat(32), side: "LONG", size: 1_000_000n, entryPrice: 100_000_000n, margin: 10_000_000n, lastFundingIndex: 0n },
        // A short that is underwater at the crash price is not a candidate.
        { key: "02".repeat(32), side: "SHORT", size: 1_000_000n, entryPrice: 50_000_000n, margin: 100_000_000n, lastFundingIndex: 0n },
      ],
      steps: [{ t: 0n, price: 60_000_000n }],
    };
    for (const rule of REPLAY_RULES) {
      const r = replay(fx).perRule[rule];
      // Long equity: 10 - 40 = -30 USD; insurance pays 1 USD; 29 USD shortfall, nobody to take from.
      expect(r.shortfall, rule).toBe(29_000_000n);
      expect(r.socialized, rule).toBe(29_000_000n);
      expect(r.totalTaken, rule).toBe(0n);
      expect(r.overshoot, rule).toBe(0n);
      expect(r.adlEvents, rule).toBe(1);
    }
  });

  it("hand-built cascade: QUEUE_FULL_CLOSE closes the top winner in full, partial rules take only the shortfall", () => {
    const fx: ReplayFixture = {
      name: "hand",
      description: "",
      symbol: "X",
      insuranceBalance: 0n,
      mmBaseBps: 500n,
      positions: [
        { key: "01".repeat(32), side: "LONG", size: 1_000_000n, entryPrice: 100_000_000n, margin: 10_000_000n, lastFundingIndex: 0n },
        { key: "02".repeat(32), side: "SHORT", size: 1_000_000n, entryPrice: 100_000_000n, margin: 50_000_000n, lastFundingIndex: 0n },
        { key: "03".repeat(32), side: "SHORT", size: 1_000_000n, entryPrice: 100_000_000n, margin: 500_000_000n, lastFundingIndex: 0n },
      ],
      steps: [{ t: 0n, price: 80_000_000n }],
    };
    // Long equity 10 - 20 = -10 USD -> shortfall 10 USD. Both shorts have +20 USD pnl; the smaller
    // margin short (02) ranks first in QUEUE.
    const r = replay(fx).perRule;
    expect(r.QUEUE_FULL_CLOSE.shortfall).toBe(10_000_000n);
    expect(r.QUEUE_FULL_CLOSE.takenByPosition.map((x) => x.take)).toEqual([0n, 20_000_000n, 0n]);
    expect(r.QUEUE_FULL_CLOSE.overshoot).toBe(10_000_000n);
    expect(r.QUEUE.takenByPosition.map((x) => x.take)).toEqual([0n, 10_000_000n, 0n]);
    expect(r.QUEUE.overshoot).toBe(0n);
    expect(r.PRO_RATA_RISK.totalTaken).toBe(10_000_000n);
    expect(r.PRO_RATA_RISK.overshoot).toBe(0n);
    // Pro-rata weights pnl*leverage: 02 (higher leverage) pays more, but 03 pays something too.
    const [, a, b] = r.PRO_RATA_RISK.takenByPosition.map((x) => x.take);
    expect(a! > b! && b! > 0n).toBe(true);
    // Full close returns the unneeded part to the winner's margin: 50 + 20 - 10 = 60 USD.
    const fc = replayRule(fx, "QUEUE_FULL_CLOSE").finalPositions[1]!;
    expect(fc.size).toBe(0n);
    expect(fc.margin).toBe(60_000_000n);
    const q = replayRule(fx, "QUEUE").finalPositions[1]!;
    expect(q.size).toBe(500_000n);
    expect(q.margin).toBe(50_000_000n); // realised 10, charged 10
  });
});

describe("fixture validation", () => {
  const good = () => readJson("fixtures/cascade-thin-winners.json");

  it("parseFixture accepts the shipped fixtures and rejects malformed ones", () => {
    expect(() => parseFixture(good())).not.toThrow();
    const cases: Array<(j: any) => void> = [
      (j) => (j.positions[1].key = j.positions[0].key),
      (j) => (j.positions[0].side = "BOTH"),
      (j) => (j.positions[0].size = "1.5"),
      (j) => (j.positions[0].entryPrice = "0"),
      (j) => (j.steps[1].t = "-1"),
      (j) => (j.steps[0].price = "0"),
      (j) => (j.steps[0].prob = "1000001"),
      (j) => (j.insuranceBalance = "-1"),
      (j) => (j.riskParams = { nope: "1" }),
      (j) => (j.positions = {}),
      (j) => (j.positions[0].margin = 1e30),
    ];
    for (const mut of cases) {
      const j = good();
      mut(j);
      expect(() => parseFixture(j)).toThrow();
    }
  });
});

describe("ASTRAEA add-on follows update_risk_addon.rs gates", () => {
  // The program refuses to move the add-on (InsufficientTwapData) until the samples cover the whole
  // TWAP window and while the newest sample is older than one window; the replay must do the same.
  const win = DEFAULT_RISK_PARAMS.twapWindowSecs;
  it("stays at 0 until the samples cover a full TWAP window, then ramps", () => {
    const trace = replayWithTrace(loadFixture("gap-crash")).perRule.ASTRAEA.steps;
    const first = trace[0]!.t;
    for (const s of trace) {
      if (s.t - first < win) {
        expect(s.addonBps).toBe(0n);
        expect(s.twap).toBeNull();
      }
    }
    const covered = trace.find((s) => s.t - first >= win)!;
    expect(covered.twap).not.toBeNull();
    expect(covered.addonBps > 0n).toBe(true);
  });

  it("freezes the add-on when the newest sample is older than the TWAP window", () => {
    const fx = loadFixture("gap-crash");
    const cut = fx.steps[0]!.t + win;
    // Drop every probability after `cut`; later steps must keep the add-on unchanged once the
    // newest sample is stale, never step it back towards 0.
    const stale: ReplayFixture = { ...fx, steps: fx.steps.map((s) => (s.t > cut ? { t: s.t, price: s.price } : s)) };
    const steps = replayWithTrace(stale).perRule.ASTRAEA.steps;
    const lastSample = steps.filter((s) => s.prob !== null).at(-1)!.t;
    const atStale = steps.filter((s) => s.t - lastSample > win);
    expect(atStale.length).toBeGreaterThan(0);
    for (const s of atStale) {
      expect(s.twap).toBeNull();
      expect(s.addonBps).toBe(atStale[0]!.addonBps);
    }
    expect(atStale[0]!.addonBps > 0n).toBe(true);
  });
});
