// Risk engine (PLAN 4.6, DOCS section 5): monotonic, capped, rate-limited, stale-sample rejection.
// Offline only: pure TS against @astraea/core plus read-only checks of the Rust sources so the
// instruction-level models below cannot silently drift from programs/astraea.
// No RPC, no keypair, no .env.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADDON_STEP_SECS,
  FEE_INS_BASE_BPS,
  FEE_INS_MAX_BPS,
  MAX_ADDON_STEP_BPS,
  MIN_SAMPLE_INTERVAL_SECS,
  MM_ADDON_MAX_BPS,
  MM_BASE_BPS,
  P0,
  PM_PROB_MAX,
  PM_PROB_MIN,
  PROB_SCALE,
  TWAP_SAMPLES,
  TWAP_WINDOW,
  addonTwap,
  canStep,
  insuranceFeeShareBps,
  normCdf1e6,
  pmYesProbability1e6,
  stepAddon,
  targetAddonBps,
  twap,
  twapCoversWindow,
  type TwapSample,
} from "@astraea/core";

const ROOT = resolve(import.meta.dirname, "..");
const readSrc = (p: string): string => readFileSync(resolve(ROOT, p), "utf8");

// Deterministic PRNG (no Math.random in tests).
function prng(seed: bigint) {
  let s = seed;
  return (mod: bigint): bigint => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return mod <= 0n ? 0n : (s >> 11n) % mod;
  };
}

const absB = (x: bigint): bigint => (x < 0n ? -x : x);

// ---------------------------------------------------------------------------------------------
// Instruction-level models (mirror sample_twap.rs / update_risk_addon.rs handlers, which compose
// the core math). The "source guards" describe block asserts the Rust handlers still contain
// the same checks.
// ---------------------------------------------------------------------------------------------

/** RiskWindow ring buffer + sample_twap rate limit (SampleTooSoon). */
class WindowModel {
  samples: TwapSample[] = [];
  sampleCount = 0;
  lastSampleTs = 0n;
  /** Returns "ok" or the Anchor error name sample_twap would raise. */
  sample(now: bigint, prob: bigint): "ok" | "SampleTooSoon" {
    if (this.sampleCount > 0 && now - this.lastSampleTs < MIN_SAMPLE_INTERVAL_SECS) return "SampleTooSoon";
    this.samples.push({ ts: now, prob });
    if (this.samples.length > TWAP_SAMPLES) this.samples.shift();
    this.sampleCount = Math.min(this.sampleCount + 1, TWAP_SAMPLES);
    this.lastSampleTs = now;
    return "ok";
  }
}

interface MarketRisk {
  mmAddonBps: bigint;
  mmAddonTargetBps: bigint;
  feeInsBps: bigint;
  lastAddonUpdateTs: bigint;
}

type AddonResult = "ok" | "AddonRateLimited" | "InsufficientTwapData";

/** update_risk_addon handler (never reads spot; only the window's samples). */
function updateRiskAddon(m: MarketRisk, w: WindowModel, now: bigint): AddonResult {
  if (!canStep(m.lastAddonUpdateTs, now, ADDON_STEP_SECS)) return "AddonRateLimited";
  if (w.sampleCount === 0) return "InsufficientTwapData";
  const age = now - w.lastSampleTs;
  if (!(age >= 0n && age <= TWAP_WINDOW)) return "InsufficientTwapData";
  const pTwap = addonTwap(w.samples, now, TWAP_WINDOW);
  if (pTwap === null) return "InsufficientTwapData";
  const target = targetAddonBps(pTwap, P0, MM_ADDON_MAX_BPS);
  m.mmAddonTargetBps = target;
  m.mmAddonBps = stepAddon(m.mmAddonBps, target, MAX_ADDON_STEP_BPS);
  m.feeInsBps = insuranceFeeShareBps(pTwap, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS);
  m.lastAddonUpdateTs = now;
  return "ok";
}

const freshMarket = (): MarketRisk => ({ mmAddonBps: 0n, mmAddonTargetBps: 0n, feeInsBps: FEE_INS_BASE_BPS, lastAddonUpdateTs: 0n });

// ---------------------------------------------------------------------------------------------

describe("constants: TS mirror equals programs/astraea/src/constants.rs", () => {
  const src = readSrc("programs/astraea/src/constants.rs");
  const rustConst = (name: string): bigint => {
    const m = new RegExp(`pub const ${name}: [a-z0-9]+ = ([0-9_]+);`).exec(src);
    if (!m) throw new Error(`constant ${name} not found in constants.rs`);
    return BigInt(m[1]!.replace(/_/g, ""));
  };
  const pairs: [string, bigint][] = [
    ["MM_BASE_BPS", MM_BASE_BPS],
    ["MM_ADDON_MAX_BPS", MM_ADDON_MAX_BPS],
    ["MAX_ADDON_STEP_BPS", MAX_ADDON_STEP_BPS],
    ["ADDON_STEP_SECS", ADDON_STEP_SECS],
    ["P0", P0],
    ["FEE_INS_BASE_BPS", FEE_INS_BASE_BPS],
    ["FEE_INS_MAX_BPS", FEE_INS_MAX_BPS],
    ["TWAP_WINDOW", TWAP_WINDOW],
    ["TWAP_SAMPLES", BigInt(TWAP_SAMPLES)],
    ["MIN_SAMPLE_INTERVAL_SECS", MIN_SAMPLE_INTERVAL_SECS],
    ["PROB_SCALE", PROB_SCALE],
  ];
  for (const [name, ts] of pairs) {
    it(name, () => expect(rustConst(name)).toBe(ts));
  }

  it("the ring buffer can cover a full TWAP window at the fastest sampling rate", () => {
    // Otherwise addonTwap would never see a sample at or before now - TWAP_WINDOW and the add-on
    // could never move.
    expect(BigInt(TWAP_SAMPLES - 1) * MIN_SAMPLE_INTERVAL_SECS >= TWAP_WINDOW).toBe(true);
  });

  it("a full ramp to the cap is spread over at least an hour", () => {
    const steps = (MM_ADDON_MAX_BPS + MAX_ADDON_STEP_BPS - 1n) / MAX_ADDON_STEP_BPS;
    expect(steps).toBe(12n);
    expect((steps - 1n) * ADDON_STEP_SECS >= 3_000n).toBe(true);
  });
});

describe("monotonic", () => {
  it("targetAddonBps is non-decreasing in pTwap (defaults, full sweep)", () => {
    let prev = -1n;
    for (let p = 0n; p <= 1_200_000n; p += 997n) {
      const t = targetAddonBps(p, P0, MM_ADDON_MAX_BPS);
      expect(t >= prev, `p=${p}`).toBe(true);
      prev = t;
    }
  });

  it("insuranceFeeShareBps is non-decreasing in pTwap (defaults, full sweep)", () => {
    let prev = -1n;
    for (let p = 0n; p <= 1_200_000n; p += 997n) {
      const f = insuranceFeeShareBps(p, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS);
      expect(f >= prev, `p=${p}`).toBe(true);
      prev = f;
    }
  });

  it("both curves are monotone for random parameters", () => {
    const rnd = prng(2024n);
    for (let iter = 0; iter < 200; iter++) {
      const p0 = rnd(PROB_SCALE);
      const addonMax = rnd(2_000n);
      const base = rnd(10_000n);
      const max = base + rnd(10_000n - base + 1n);
      const ps = Array.from({ length: 40 }, () => rnd(1_100_000n)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (let i = 1; i < ps.length; i++) {
        expect(targetAddonBps(ps[i]!, p0, addonMax) >= targetAddonBps(ps[i - 1]!, p0, addonMax)).toBe(true);
        expect(insuranceFeeShareBps(ps[i]!, p0, base, max) >= insuranceFeeShareBps(ps[i - 1]!, p0, base, max)).toBe(true);
      }
    }
  });

  it("a higher TWAP never lowers maintenance after the same update schedule", () => {
    // Two markets fed the same schedule, one with uniformly higher probabilities.
    const rnd = prng(77n);
    for (let iter = 0; iter < 40; iter++) {
      const wLo = new WindowModel();
      const wHi = new WindowModel();
      const mLo = freshMarket();
      const mHi = freshMarket();
      let t = 10_000n;
      for (let k = 0; k < 120; k++) {
        t += 60n + rnd(240n);
        const p = rnd(900_000n);
        wLo.sample(t, p);
        wHi.sample(t, p + rnd(100_000n));
        const a = updateRiskAddon(mLo, wLo, t);
        const b = updateRiskAddon(mHi, wHi, t);
        expect(a).toBe(b); // same timing -> same gate decisions
        expect(mHi.mmAddonBps >= mLo.mmAddonBps).toBe(true);
        expect(mHi.feeInsBps >= mLo.feeInsBps).toBe(true);
      }
    }
  });

  it("pm-AMM implied YES probability is monotone in reserveNo - reserveYes and Phi is monotone", () => {
    const one = 1n << 48n;
    const lZero = 100n * one;
    const yes = 1_000n * one;
    let prev = 0n;
    for (let d = -400n; d <= 400n; d += 3n) {
      const p = pmYesProbability1e6(lZero, yes, yes + d * one, 86_400n, 0n);
      expect(p).not.toBeNull();
      expect(p! >= prev, `d=${d}`).toBe(true);
      prev = p!;
    }
    let prevPhi = -1n;
    for (let z = -9_000_000n; z <= 9_000_000n; z += 4_999n) {
      const v = normCdf1e6(z);
      expect(v >= prevPhi).toBe(true);
      expect(v >= 0n && v <= PROB_SCALE).toBe(true);
      prevPhi = v;
    }
  });
});

describe("capped", () => {
  it("target add-on: 0 at or below p0, exactly the cap at p >= 100%, never above the cap", () => {
    expect(targetAddonBps(0n, P0, MM_ADDON_MAX_BPS)).toBe(0n);
    expect(targetAddonBps(P0, P0, MM_ADDON_MAX_BPS)).toBe(0n);
    expect(targetAddonBps(P0 + 1n, P0, MM_ADDON_MAX_BPS)).toBe(0n); // floor
    expect(targetAddonBps(PROB_SCALE, P0, MM_ADDON_MAX_BPS)).toBe(MM_ADDON_MAX_BPS);
    expect(targetAddonBps(10n * PROB_SCALE, P0, MM_ADDON_MAX_BPS)).toBe(MM_ADDON_MAX_BPS);
    // Degenerate p0 >= 100% disables the add-on instead of dividing by zero.
    expect(targetAddonBps(PROB_SCALE, PROB_SCALE, MM_ADDON_MAX_BPS)).toBe(0n);
    expect(targetAddonBps(PROB_SCALE * 2n, PROB_SCALE + 1n, MM_ADDON_MAX_BPS)).toBe(0n);
    const rnd = prng(5n);
    for (let i = 0; i < 2_000; i++) {
      const p = rnd(3n * PROB_SCALE);
      const p0 = rnd(PROB_SCALE + 10n);
      const cap = rnd(5_000n);
      const t = targetAddonBps(p, p0, cap);
      expect(t >= 0n && t <= cap).toBe(true);
    }
  });

  it("insurance fee share stays within [base, max]; max applies even when base > max", () => {
    expect(insuranceFeeShareBps(0n, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS)).toBe(FEE_INS_BASE_BPS);
    expect(insuranceFeeShareBps(PROB_SCALE, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS)).toBe(FEE_INS_MAX_BPS);
    expect(insuranceFeeShareBps(5n * PROB_SCALE, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS)).toBe(FEE_INS_MAX_BPS);
    expect(insuranceFeeShareBps(PROB_SCALE, P0, 6_000n, 5_000n)).toBe(5_000n);
    expect(insuranceFeeShareBps(0n, P0, 6_000n, 5_000n)).toBe(5_000n);
    const rnd = prng(6n);
    for (let i = 0; i < 2_000; i++) {
      const base = rnd(10_001n);
      const max = rnd(10_001n);
      const f = insuranceFeeShareBps(rnd(2n * PROB_SCALE), rnd(PROB_SCALE), base, max);
      expect(f <= max).toBe(true);
      if (base <= max) expect(f >= base).toBe(true);
    }
  });

  it("stepAddon moves toward the target by at most maxStep and never overshoots or goes negative", () => {
    const rnd = prng(8n);
    for (let i = 0; i < 5_000; i++) {
      const cur = rnd(1_000n);
      const tgt = rnd(1_000n);
      const step = rnd(60n);
      const n = stepAddon(cur, tgt, step);
      expect(absB(n - cur) <= step).toBe(true);
      expect(n >= 0n).toBe(true);
      expect(absB(tgt - n) <= absB(tgt - cur)).toBe(true);
      if (tgt >= cur) expect(n >= cur && n <= tgt).toBe(true);
      else expect(n <= cur && n >= tgt).toBe(true);
      if (step > 0n && cur !== tgt) expect(n).not.toBe(cur);
    }
    expect(stepAddon(10n, 0n, 25n)).toBe(0n);
    expect(stepAddon(300n, 300n, 25n)).toBe(300n);
  });

  it("market add-on stays in [0, MM_ADDON_MAX_BPS] and maintenance in [base, base + cap] under any TWAP path", () => {
    const rnd = prng(11n);
    for (let iter = 0; iter < 30; iter++) {
      const w = new WindowModel();
      const m = freshMarket();
      let t = 1_000_000n;
      for (let k = 0; k < 300; k++) {
        t += 60n + rnd(400n);
        // Adversarial: extremes, out-of-range probabilities clamp in the curves anyway.
        const p = rnd(3n) === 0n ? PROB_SCALE : rnd(PROB_SCALE + 1n);
        w.sample(t, p);
        updateRiskAddon(m, w, t);
        expect(m.mmAddonBps >= 0n && m.mmAddonBps <= MM_ADDON_MAX_BPS).toBe(true);
        expect(m.mmAddonTargetBps <= MM_ADDON_MAX_BPS).toBe(true);
        const mm = MM_BASE_BPS + m.mmAddonBps;
        expect(mm >= MM_BASE_BPS && mm <= MM_BASE_BPS + MM_ADDON_MAX_BPS).toBe(true);
        expect(m.feeInsBps >= FEE_INS_BASE_BPS && m.feeInsBps <= FEE_INS_MAX_BPS).toBe(true);
      }
    }
  });

  it("TWAP lies between the min and max of the samples that contribute", () => {
    const rnd = prng(12n);
    for (let iter = 0; iter < 500; iter++) {
      const n = 1 + Number(rnd(BigInt(TWAP_SAMPLES)));
      let ts = rnd(10_000n);
      const s: TwapSample[] = [];
      for (let i = 0; i < n; i++) {
        ts += rnd(400n);
        s.push({ ts, prob: rnd(PROB_SCALE + 1n) });
      }
      const now = ts + rnd(500n);
      const v = twap(s, now, TWAP_WINDOW);
      expect(v).not.toBeNull();
      const valid = s.filter((x) => x.ts <= now);
      const lo = valid.reduce((a, x) => (x.prob < a ? x.prob : a), PROB_SCALE);
      const hi = valid.reduce((a, x) => (x.prob > a ? x.prob : a), 0n);
      expect(v! >= lo && v! <= hi).toBe(true);
    }
  });

  it("pm-AMM probability is clamped to [PM_PROB_MIN, PM_PROB_MAX]", () => {
    const one = 1n << 48n;
    expect(pmYesProbability1e6(one, 10_000n * one, 0n, 86_400n, 0n)).toBe(PM_PROB_MIN);
    expect(pmYesProbability1e6(one, 0n, 10_000n * one, 86_400n, 0n)).toBe(PM_PROB_MAX);
    expect(pmYesProbability1e6(one, one, one, 86_400n, 0n)).toBe(500_000n);
    // Expired / degenerate pool -> no price (sample_twap rejects).
    expect(pmYesProbability1e6(one, one, one, 100n, 100n)).toBeNull();
    expect(pmYesProbability1e6(0n, one, one, 200n, 100n)).toBeNull();
  });
});

describe("rate-limited", () => {
  it("canStep: exactly ADDON_STEP_SECS passes, one second less fails, a clock going backwards fails", () => {
    expect(canStep(1_000n, 1_000n + ADDON_STEP_SECS, ADDON_STEP_SECS)).toBe(true);
    expect(canStep(1_000n, 1_000n + ADDON_STEP_SECS - 1n, ADDON_STEP_SECS)).toBe(false);
    expect(canStep(1_000n, 999n, ADDON_STEP_SECS)).toBe(false);
    expect(canStep(0n, ADDON_STEP_SECS, ADDON_STEP_SECS)).toBe(true);
  });

  it("sample_twap: one sample per MIN_SAMPLE_INTERVAL_SECS, the first sample is always allowed", () => {
    const w = new WindowModel();
    expect(w.sample(5n, 10_000n)).toBe("ok");
    expect(w.sample(5n, 900_000n)).toBe("SampleTooSoon");
    expect(w.sample(5n + MIN_SAMPLE_INTERVAL_SECS - 1n, 900_000n)).toBe("SampleTooSoon");
    expect(w.sample(5n + MIN_SAMPLE_INTERVAL_SECS, 900_000n)).toBe("ok");
    expect(w.samples.length).toBe(2);
  });

  it("ring buffer keeps the newest TWAP_SAMPLES samples, chronological", () => {
    const w = new WindowModel();
    for (let i = 0n; i < 100n; i++) expect(w.sample(1_000n + i * 60n, i)).toBe("ok");
    expect(w.samples.length).toBe(TWAP_SAMPLES);
    expect(w.sampleCount).toBe(TWAP_SAMPLES);
    expect(w.samples[0]!.prob).toBe(BigInt(100 - TWAP_SAMPLES));
    for (let i = 1; i < w.samples.length; i++) expect(w.samples[i]!.ts > w.samples[i - 1]!.ts).toBe(true);
  });

  it("update_risk_addon: at most one change per ADDON_STEP_SECS, each by at most MAX_ADDON_STEP_BPS", () => {
    const rnd = prng(31n);
    for (let iter = 0; iter < 25; iter++) {
      const w = new WindowModel();
      const m = freshMarket();
      // A full window of honest history so updates are allowed.
      let t = 100_000n;
      for (let i = 0; i < TWAP_SAMPLES; i++) {
        w.sample(t, 10_000n);
        t += 60n;
      }
      const history: { ts: bigint; bps: bigint }[] = [{ ts: t, bps: m.mmAddonBps }];
      let lastOk: bigint | null = null;
      for (let k = 0; k < 400; k++) {
        t += 1n + rnd(200n);
        w.sample(t, rnd(2n) === 0n ? PROB_SCALE : rnd(PROB_SCALE)); // may be SampleTooSoon
        const before = m.mmAddonBps;
        const r = updateRiskAddon(m, w, t);
        if (r === "ok") {
          if (lastOk !== null) expect(t - lastOk >= ADDON_STEP_SECS).toBe(true);
          lastOk = t;
          expect(absB(m.mmAddonBps - before) <= MAX_ADDON_STEP_BPS).toBe(true);
        } else {
          expect(m.mmAddonBps).toBe(before);
          if (lastOk !== null && t - lastOk < ADDON_STEP_SECS) expect(r).toBe("AddonRateLimited");
        }
        history.push({ ts: t, bps: m.mmAddonBps });
      }
      // Over any interval of length L the add-on moves by at most step * (floor(L / stepSecs) + 1).
      for (let a = 0; a < history.length; a += 7) {
        for (let b = a + 1; b < history.length; b += 13) {
          const L = history[b]!.ts - history[a]!.ts;
          const bound = MAX_ADDON_STEP_BPS * (L / ADDON_STEP_SECS + 1n);
          expect(absB(history[b]!.bps - history[a]!.bps) <= bound).toBe(true);
        }
      }
    }
  });

  it("a probability spike to 100% needs 12 rate-limited updates (>= 55 minutes) to reach the cap", () => {
    const w = new WindowModel();
    const m = freshMarket();
    let t = 50_000n;
    for (let i = 0; i < TWAP_SAMPLES; i++) {
      w.sample(t, PROB_SCALE);
      t += 60n;
    }
    t -= 60n;
    const first = t;
    let updates = 0;
    while (m.mmAddonBps < MM_ADDON_MAX_BPS) {
      // Keeper hammers every second; only rate-limit-respecting calls succeed.
      for (let k = 0n; k < ADDON_STEP_SECS; k++) {
        if (k % 60n === 0n) w.sample(t, PROB_SCALE);
        if (updateRiskAddon(m, w, t) === "ok") updates += 1;
        t += 1n;
      }
    }
    expect(updates).toBe(12);
    expect(m.lastAddonUpdateTs - first >= 11n * ADDON_STEP_SECS).toBe(true);
    expect(m.feeInsBps).toBe(FEE_INS_MAX_BPS);
  });
});

describe("stale-sample rejection", () => {
  it("samples from the future (ts > now) are ignored by the TWAP", () => {
    const s: TwapSample[] = [
      { ts: 1_000n, prob: 10_000n },
      { ts: 5_000n, prob: 999_999n },
    ];
    expect(twap(s, 3_000n, TWAP_WINDOW)).toBe(10_000n);
    expect(twap([{ ts: 5_000n, prob: 1n }], 3_000n, TWAP_WINDOW)).toBeNull();
    expect(twapCoversWindow([{ ts: 5_000n, prob: 1n }], 3_000n, TWAP_WINDOW)).toBe(false);
  });

  it("addonTwap is null until the samples cover the whole TWAP window", () => {
    const now = 10_000n;
    // One sample, or a burst of samples all inside the window, cannot set p_twap.
    expect(addonTwap([{ ts: now, prob: PROB_SCALE }], now, TWAP_WINDOW)).toBeNull();
    const burst: TwapSample[] = [];
    for (let i = 0n; i < 29n; i++) burst.push({ ts: now - TWAP_WINDOW + 1n + i * 60n, prob: PROB_SCALE });
    expect(addonTwap(burst, now, TWAP_WINDOW)).toBeNull();
    expect(twap(burst, now, TWAP_WINDOW)).toBe(PROB_SCALE); // raw twap would accept it
    // With one sample at exactly now - TWAP_WINDOW the window is covered.
    const covered = [{ ts: now - TWAP_WINDOW, prob: 10_000n }, ...burst];
    expect(addonTwap(covered, now, TWAP_WINDOW)).not.toBeNull();
  });

  it("update_risk_addon rejects when the newest sample is older than TWAP_WINDOW (stale), and when there are no samples", () => {
    const w = new WindowModel();
    const m = freshMarket();
    expect(updateRiskAddon(m, w, 10_000n)).toBe("InsufficientTwapData");
    let t = 10_000n;
    for (let i = 0; i < TWAP_SAMPLES; i++) {
      w.sample(t, 900_000n);
      t += 60n;
    }
    const last = w.lastSampleTs;
    // Fresh: allowed.
    const m2 = freshMarket();
    expect(updateRiskAddon(m2, w, last + TWAP_WINDOW)).toBe("ok");
    // Stale by one second: rejected, even though core twap / addonTwap would still return a value
    // (the last sample "holds" until now), so the freshness gate is load-bearing.
    const stale = last + TWAP_WINDOW + 1n;
    expect(addonTwap(w.samples, stale, TWAP_WINDOW)).not.toBeNull();
    const m3 = freshMarket();
    expect(updateRiskAddon(m3, w, stale)).toBe("InsufficientTwapData");
    expect(m3).toEqual(freshMarket());
    // A newest sample in the future relative to the clock is also rejected (age < 0).
    expect(updateRiskAddon(freshMarket(), w, last - 1n)).toBe("InsufficientTwapData");
  });

  it("a rejected update consumes no rate-limit budget", () => {
    const w = new WindowModel();
    const m = freshMarket();
    let t = 20_000n;
    w.sample(t, 500_000n);
    t += 400n;
    expect(updateRiskAddon(m, w, t)).toBe("InsufficientTwapData"); // not covered yet
    expect(m.lastAddonUpdateTs).toBe(0n);
    for (let i = 0; i < TWAP_SAMPLES; i++) {
      t += 60n;
      w.sample(t, 500_000n);
    }
    expect(updateRiskAddon(m, w, t)).toBe("ok");
  });

  it("a single manipulated sample moves the TWAP by at most its time share of the window", () => {
    const now = 100_000n;
    const s: TwapSample[] = [];
    for (let i = 0n; i < 31n; i++) s.push({ ts: now - 1_860n + i * 60n, prob: 10_000n });
    const honest = addonTwap(s, now, TWAP_WINDOW)!;
    expect(honest).toBe(10_000n);
    // Attacker gets one sample at 100% (the latest one, held for 60 s until now).
    const attacked = [...s.slice(0, -1), { ts: now - 60n, prob: PROB_SCALE }];
    const p = addonTwap(attacked, now, TWAP_WINDOW)!;
    const bound = honest + ((PROB_SCALE - honest) * 60n) / TWAP_WINDOW + 1n;
    expect(p > honest && p <= bound).toBe(true);
    // ... which keeps the target add-on small.
    expect(targetAddonBps(p, P0, MM_ADDON_MAX_BPS) <= 10n).toBe(true);
  });
});

describe("source guards: the Rust handlers contain the modelled checks", () => {
  const addon = readSrc("programs/astraea/src/instructions/update_risk_addon.rs");
  const sample = readSrc("programs/astraea/src/instructions/sample_twap.rs");
  const norm = (s: string) => s.replace(/\s+/g, " ");
  it("update_risk_addon: rate limit, freshness, full-window TWAP, capped step", () => {
    const a = norm(addon);
    expect(a).toContain("can_step(market.last_addon_update_ts, now, ADDON_STEP_SECS)");
    expect(a).toContain("AstraeaError::AddonRateLimited");
    expect(a).toContain("require!(window.sample_count > 0, AstraeaError::InsufficientTwapData)");
    expect(a).toContain("require!(age >= 0 && age <= TWAP_WINDOW as i128, AstraeaError::InsufficientTwapData)");
    expect(a).toContain("addon_twap(&samples, now, TWAP_WINDOW)");
    expect(a).toContain("step_addon(old_bps as u64, target, MAX_ADDON_STEP_BPS as u64)");
    expect(a).toContain("target_addon_bps(p_twap, P0, MM_ADDON_MAX_BPS as u64)");
    expect(a).toContain("market.last_addon_update_ts = now");
  });
  it("sample_twap: rate limit, resolved-window rejection, same-second pm-AMM touch rejection", () => {
    const s = norm(sample);
    expect(s).toContain("require!(elapsed >= MIN_SAMPLE_INTERVAL_SECS as i128, AstraeaError::SampleTooSoon)");
    expect(s).toContain("if window.sample_count > 0");
    expect(s).toContain("require!(!window.resolved, AstraeaError::RiskWindowResolved)");
    expect(s).toContain("require!(pm.last_accrual_ts < now, AstraeaError::TwapSampleManipulable)");
  });
});
