// Golden vectors: every vector in fixtures/golden/*.json must equal what packages/core computes
// today, bit for bit (Rust side: `cargo test -p astraea --test golden` over the same files).
// Also checks that regenerating the files (scripts/gen-golden.ts --check) produces no diff.
// Offline only: no RPC, no keypair, no .env.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as core from "@astraea/core";
import { FixedPointError, type Candidate, type Side, type TwapSample } from "@astraea/core";

const ROOT = resolve(import.meta.dirname, "..");
const load = (name: string): any => JSON.parse(readFileSync(resolve(ROOT, "fixtures/golden", `${name}.json`), "utf8"));

const B = (x: string): bigint => BigInt(x);
/** Core result as the golden encoding: bigint -> string, boolean as is, FixedPointError / null -> null. */
function enc(f: () => bigint | boolean | number | null): string | boolean | null {
  try {
    const v = f();
    if (v === null) return null;
    if (typeof v === "boolean") return v;
    return v.toString();
  } catch (e) {
    if (e instanceof FixedPointError) return null;
    throw e;
  }
}
const cand = (c: any): Candidate => ({ key: c.key, pnl: B(c.pnl), margin: B(c.margin), equity: B(c.equity), notional: B(c.notional) });
const samples = (v: any): TwapSample[] => v.samples.map((s: any) => ({ ts: B(s.ts), prob: B(s.prob) }));

type Runner = (v: any) => string | boolean | null;

/** Runs every vector of every group; fails if the fixture has a group without a runner (or vice versa). */
function checkDoc(name: string, runners: Record<string, Runner>) {
  const doc = load(name);
  describe(`${name}.json`, () => {
    it("has schemaVersion 1 and no pending parity", () => {
      expect(doc.schemaVersion).toBe(1);
      expect(doc.pendingParity).toEqual([]);
    });
    it("every vector group is covered by this test, and vice versa", () => {
      expect(Object.keys(doc.vectors).sort()).toEqual(Object.keys(runners).sort());
      for (const g of Object.keys(doc.vectors)) expect(doc.vectors[g].length, g).toBeGreaterThan(0);
    });
    for (const [group, run] of Object.entries(runners)) {
      it(`vectors.${group}`, () => {
        const arr: any[] = doc.vectors[group] ?? [];
        arr.forEach((v, i) => {
          const exp = v.expected;
          if (group !== "lifecycle" && group !== "fundingAccrual") {
            expect(exp === null || typeof exp === "string" || typeof exp === "boolean", `${group}#${i} expected type`).toBe(true);
          }
          expect(run(v), `${group}#${i} ${JSON.stringify(v)}`).toEqual(exp);
        });
      });
    }
  });
  return doc;
}

checkDoc("fixed", {
  mulDivFloor: (v) => enc(() => core.mulDivFloor(B(v.a), B(v.b), B(v.d))),
  mulDivCeil: (v) => enc(() => core.mulDivCeil(B(v.a), B(v.b), B(v.d))),
  divFloorSigned: (v) => enc(() => core.divFloorSigned(B(v.n), B(v.d))),
  divCeilSigned: (v) => enc(() => core.divCeilSigned(B(v.n), B(v.d))),
  mulDivFloorSigned: (v) => enc(() => core.mulDivFloorSigned(B(v.a), B(v.b), B(v.d))),
  mulDivCeilSigned: (v) => enc(() => core.mulDivCeilSigned(B(v.a), B(v.b), B(v.d))),
  bpsOfFloor: (v) => enc(() => core.bpsOfFloor(B(v.amount), B(v.bps))),
  bpsOfCeil: (v) => enc(() => core.bpsOfCeil(B(v.amount), B(v.bps))),
  isqrt: (v) => enc(() => core.isqrt(B(v.x))),
  clamp: (v) => enc(() => core.clamp(B(v.x), B(v.lo), B(v.hi))),
  toU64: (v) => enc(() => core.assertU64(B(v.x))),
  toI64: (v) => enc(() => core.assertI64(B(v.x))),
});

const positionDoc = checkDoc("position", {
  notional: (v) => enc(() => core.notional(B(v.size), B(v.price))),
  unrealizedPnl: (v) => enc(() => core.unrealizedPnl(v.side as Side, B(v.size), B(v.entryPrice), B(v.markPrice))),
  realizedPnlOnReduce: (v) => enc(() => core.realizedPnlOnReduce(v.side as Side, B(v.reduceSize), B(v.entryPrice), B(v.price))),
  fundingOwed: (v) => enc(() => core.fundingOwed(v.side as Side, B(v.size), B(v.lastFundingIndex), B(v.currentFundingIndex))),
  equity: (v) => enc(() => core.equity(B(v.margin), B(v.pnl), B(v.fundingOwed))),
  maintenanceMargin: (v) => enc(() => core.maintenanceMargin(B(v.size), B(v.markPrice), B(v.mmBps))),
  initialMargin: (v) => enc(() => core.initialMargin(B(v.size), B(v.price), B(v.imBps))),
  isLiquidatable: (v) => enc(() => core.isLiquidatable(B(v.equity), B(v.maintenance))),
  bankruptcyPrice: (v) =>
    enc(() => core.bankruptcyPrice(v.side as Side, B(v.size), B(v.entryPrice), B(v.margin), B(v.fundingOwed))),
  leverage1e6: (v) => enc(() => core.leverage1e6(B(v.notional), B(v.equity))),
  newEntryPrice: (v) => enc(() => core.newEntryPrice(v.side as Side, B(v.oldSize), B(v.oldEntry), B(v.addSize), B(v.price))),
  // Composite; per-step fields checked below. Returning `expected` keeps the group accounted for.
  lifecycle: (v) => v.expected,
  oiSkewPpm: (v) => enc(() => core.oiSkewPpm(B(v.oiLong), B(v.oiShort))),
  fundingIndexDelta: (v) => enc(() => core.fundingIndexDelta(B(v.price), B(v.oiLong), B(v.oiShort), B(v.dt))),
  // Composite; replayed below with core.projectFundingIndex.
  fundingAccrual: (v) => v.expected,
});

describe("position.json fundingAccrual (composite, Market::accrue_funding)", () => {
  it("accrueFunding reproduces the index and clock after every event", () => {
    const cases: any[] = positionDoc.vectors.fundingAccrual;
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      let index = B(c.startIndex);
      let lastTs = B(c.startTs);
      let oiLong = 0n;
      let oiShort = 0n;
      c.events.forEach((e: any, k: number) => {
        const ts = B(e.ts);
        ({ fundingIndex: index, lastFundingTs: lastTs } = core.accrueFunding(
          { fundingIndex: index, lastFundingTs: lastTs, openInterestLong: oiLong, openInterestShort: oiShort },
          B(e.price),
          ts,
        ));
        oiLong = B(e.oiLong);
        oiShort = B(e.oiShort);
        expect(index.toString(), `event ${k} index`).toBe(c.expected[k].fundingIndex);
        expect(lastTs.toString(), `event ${k} lastTs`).toBe(c.expected[k].lastFundingTs);
      });
    }
  });
});

describe("position.json lifecycle (composite)", () => {
  it("equity / maintenance / liquidation along each price path", () => {
    const cases: any[] = positionDoc.vectors.lifecycle;
    expect(cases.length).toBeGreaterThan(0);
    for (const [i, v] of cases.entries()) {
      const side = v.side as Side;
      const size = B(v.size);
      const entry = B(v.entryPrice);
      const margin = B(v.margin);
      const fo = core.fundingOwed(side, size, B(v.lastFundingIndex), B(v.currentFundingIndex));
      expect(core.bankruptcyPrice(side, size, entry, margin, fo).toString(), `lifecycle#${i} bankruptcy`).toBe(v.bankruptcyPrice);
      expect(v.expected.length).toBeGreaterThan(0);
      for (const [k, e] of (v.expected as any[]).entries()) {
        const mark = B(e.markPrice);
        const pnl = core.unrealizedPnl(side, size, entry, mark);
        const eq = core.equity(margin, pnl, fo);
        const mm = core.maintenanceMargin(size, mark, B(v.mmBaseBps) + B(e.mmAddonBps));
        const lev = core.leverage1e6(core.notional(size, mark), eq);
        const tag = `lifecycle#${i} step ${k}`;
        expect(pnl.toString(), `${tag} pnl`).toBe(e.pnl);
        expect(fo.toString(), `${tag} fundingOwed`).toBe(e.fundingOwed);
        expect(eq.toString(), `${tag} equity`).toBe(e.equity);
        expect(mm.toString(), `${tag} maintenance`).toBe(e.maintenance);
        expect(core.isLiquidatable(eq, mm), `${tag} liquidatable`).toBe(e.liquidatable);
        expect(lev.toString(), `${tag} leverage`).toBe(e.leverage1e6);
      }
    }
  });
});

const adlDoc = checkDoc("adl", {
  candidateLeverage1e6: (v) => enc(() => core.candidateLeverage1e6(cand(v.candidate))),
  queueScore: (v) => enc(() => core.queueScore(cand(v.candidate))),
  proRataWeight: (v) => enc(() => core.proRataWeight(cand(v.candidate))),
  sizeReductionForTake: (v) => enc(() => core.sizeReductionForTake(B(v.size), B(v.pnl), B(v.take))),
  compareKeys: (v) => enc(() => BigInt(Math.sign(core.compareKeys(v.a, v.b)))),
});

describe("adl.json cases (allocation)", () => {
  it("allocate(rule, candidates, shortfall) reproduces every case, including derived rankings", () => {
    const cases: any[] = adlDoc.cases;
    expect(cases.length).toBeGreaterThan(0);
    const names = new Set<string>();
    for (const c of cases) {
      expect(names.has(c.name), `duplicate case name ${c.name}`).toBe(false);
      names.add(c.name);
      const cands = (c.candidates as any[]).map(cand);
      const r = core.allocate(c.rule, cands, B(c.shortfall));
      expect(r.totalTaken.toString(), `${c.name} totalTaken`).toBe(c.expected.totalTaken);
      expect(r.socialized.toString(), `${c.name} socialized`).toBe(c.expected.socialized);
      expect(
        r.allocations.map((a) => [a.key, a.take.toString()]),
        `${c.name} allocations`,
      ).toEqual((c.expected.allocations as any[]).map((a) => [a.key, a.take]));
      if (c.derived) {
        expect(cands.map((x) => core.candidateLeverage1e6(x).toString()), `${c.name} leverage`).toEqual(c.derived.leverage1e6);
        expect(cands.map((x) => core.queueScore(x).toString()), `${c.name} queueScore`).toEqual(c.derived.queueScore);
        expect(cands.map((x) => core.proRataWeight(x).toString()), `${c.name} proRataWeight`).toEqual(c.derived.proRataWeight);
        expect(core.rankQueue(cands), `${c.name} queueOrder`).toEqual(c.derived.queueOrder);
      }
    }
  });
});

const riskDoc = checkDoc("risk", {
  twap: (v) => enc(() => core.twap(samples(v), B(v.now), B(v.windowSecs))),
  twapCoversWindow: (v) => enc(() => core.twapCoversWindow(samples(v), B(v.now), B(v.windowSecs))),
  addonTwap: (v) => enc(() => core.addonTwap(samples(v), B(v.now), B(v.windowSecs))),
  targetAddonBps: (v) => enc(() => core.targetAddonBps(B(v.pTwap), B(v.p0), B(v.addonMaxBps))),
  insuranceFeeShareBps: (v) => enc(() => core.insuranceFeeShareBps(B(v.pTwap), B(v.p0), B(v.feeBaseBps), B(v.feeMaxBps))),
  stepAddon: (v) => enc(() => core.stepAddon(B(v.currentBps), B(v.targetBps), B(v.maxStepBps))),
  canStep: (v) => enc(() => core.canStep(B(v.lastUpdateTs), B(v.now), B(v.stepSecs))),
  normCdf1e6: (v) => enc(() => core.normCdf1e6(B(v.z1e6))),
  pmYesProbability1e6: (v) =>
    enc(() => core.pmYesProbability1e6(B(v.lZero), B(v.reserveYes), B(v.reserveNo), B(v.endTs), B(v.lastAccrualTs))),
  i80f48ToProb1e6: (v) => enc(() => core.i80f48ToProb1e6(B(v.raw))),
});

describe("risk.json addonSchedules (update_risk_addon semantics)", () => {
  it("replaying each schedule with core reproduces every tick's state", () => {
    const schedules: any[] = riskDoc.addonSchedules;
    expect(schedules.length).toBeGreaterThan(0);
    for (const sch of schedules) {
      const p = sch.params;
      let addon = B(sch.initial.addonBps);
      let last = B(sch.initial.lastUpdateTs);
      let fee = B(sch.initial.feeShareBps);
      let target = 0n;
      expect(sch.ticks.length, sch.name).toBe(sch.expected.length);
      // Schedule-level sample ring (twap-driven schedules); ticks without pTwap derive it from it.
      const ringSamples: TwapSample[] = (sch.samples ?? []).map((s: any) => ({ ts: B(s.ts), prob: B(s.prob) }));
      for (const [i, tick] of (sch.ticks as any[]).entries()) {
        const ts = B(tick.ts);
        const pTwap: bigint | null =
          tick.pTwap !== undefined && tick.pTwap !== null ? B(tick.pTwap) : core.addonTwap(ringSamples, ts, B(p.twapWindowSecs));
        const stepped = pTwap !== null && core.canStep(last, ts, B(p.stepSecs));
        if (stepped) {
          target = core.targetAddonBps(pTwap!, B(p.p0), B(p.addonMaxBps));
          addon = core.stepAddon(addon, target, B(p.maxStepBps));
          fee = core.insuranceFeeShareBps(pTwap!, B(p.p0), B(p.feeBaseBps), B(p.feeMaxBps));
          last = ts;
        }
        const e = sch.expected[i];
        const tag = `${sch.name} tick ${i}`;
        expect(e.ts, tag).toBe(tick.ts);
        expect(pTwap === null ? null : pTwap.toString(), `${tag} pTwap`).toBe(e.pTwap);
        expect(stepped, `${tag} stepped`).toBe(e.stepped);
        expect(target.toString(), `${tag} targetBps`).toBe(e.targetBps);
        expect(addon.toString(), `${tag} addonBps`).toBe(e.addonBps);
        expect((B(p.mmBaseBps) + addon).toString(), `${tag} mmBps`).toBe(e.mmBps);
        expect(fee.toString(), `${tag} feeShareBps`).toBe(e.feeShareBps);
        expect(last.toString(), `${tag} lastUpdateTs`).toBe(e.lastUpdateTs);
      }
    }
  });
});

describe("golden files are up to date with packages/core", () => {
  it("scripts/gen-golden.ts --check reports no diff", () => {
    const tsx = resolve(ROOT, "node_modules/.bin/tsx");
    let out = "";
    try {
      out = execFileSync(tsx, [resolve(ROOT, "scripts/gen-golden.ts"), "--check"], { cwd: ROOT, encoding: "utf8", stdio: "pipe" });
    } catch (e: any) {
      throw new Error(`gen-golden --check failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    }
    const lines = out.trim().split("\n");
    expect(lines.length).toBe(4);
    for (const l of lines) expect(l, l).toMatch(/^ok\s+\S+\.json: \d+ vectors, 0 pending$/);
  }, 120_000);
});
