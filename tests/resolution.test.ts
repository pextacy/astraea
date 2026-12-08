// Risk-window resolution (CLAUDE.md rule 6, PLAN 3 / 6): YES iff the market's adl_count increased
// inside [start_ts, end_ts) (an ADL event was triggered by `liquidate` in the window), no early
// resolve, no admin outcome power, refunds / claims model.
// Offline only: a state-machine model transcribed from the Rust handlers (liquidate.rs,
// open_risk_window.rs, resolve_risk_window.rs), checked against an INDEPENDENT oracle computed
// from the event log, plus read-only guards on the Rust sources and the keeper's pure helpers.
// No RPC, no keypair, no .env.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { RISK_WINDOW_SECS } from "@astraea/core";
import { windowAction } from "../apps/keeper/src/windows.js";

const ROOT = resolve(import.meta.dirname, "..");
const readSrc = (p: string): string => readFileSync(resolve(ROOT, p), "utf8");
const norm = (s: string) => s.replace(/\s+/g, " ");

function prng(seed: bigint) {
  let s = seed;
  return (mod: bigint): bigint => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return mod <= 0n ? 0n : (s >> 11n) % mod;
  };
}

// ---------------------------------------------------------------------------------------------
// Model of the on-chain state (fields named as in state.rs).
// ---------------------------------------------------------------------------------------------

/** resolve_risk_window.rs `adl_triggered_in_window`. */
function adlTriggeredInWindow(firstAdlTs: bigint, startTs: bigint, endTs: bigint): boolean {
  return firstAdlTs !== 0n && firstAdlTs >= startTs && firstAdlTs < endTs;
}

interface Window {
  windowId: bigint;
  startTs: bigint;
  endTs: bigint;
  adlCountAtStart: bigint;
  resolved: boolean;
  outcomeYes: boolean;
  resolvedTs: bigint;
  adlEventTs: bigint;
}

type Err = "RiskWindowNotEnded" | "RiskWindowResolved" | "RiskWindowStillOpen" | "RiskWindowMismatch" | "AdlInProgress";

class Chain {
  adlCount = 0n;
  windowFirstAdlTs = 0n;
  currentWindowId = 0n;
  adlInProgress = false;
  windows = new Map<bigint, Window>();
  /** Lamports held by the pm_authority PDA (rent payer of every pm-AMM account). */
  pmAuthorityLamports = 1_000_000_000n;
  callerLamports = 10_000_000_000n;

  current(): Window | null {
    return this.windows.get(this.currentWindowId) ?? null;
  }

  /** liquidate.rs: a bankruptcy the insurance fund cannot cover opens an ADL event. */
  liquidate(now: bigint, shortfall: bigint): "ok" | Err {
    if (this.adlInProgress) return "AdlInProgress";
    if (shortfall > 0n) {
      this.adlInProgress = true;
      this.adlCount += 1n;
      if (this.windowFirstAdlTs === 0n) this.windowFirstAdlTs = now;
    }
    return "ok";
  }

  /** adl_step.rs finishing the event (does not touch adl_count / trigger time). */
  finishAdl(): void {
    this.adlInProgress = false;
  }

  /** open_risk_window.rs (previous-window checks, rent reimbursement, state). */
  open(now: bigint, rentSpent: bigint): "ok" | Err {
    if (this.currentWindowId !== 0n) {
      const prev = this.current();
      if (!prev) return "RiskWindowMismatch";
      if (now < prev.endTs) return "RiskWindowStillOpen";
      if (!prev.resolved) return "RiskWindowStillOpen";
    }
    const before = this.pmAuthorityLamports;
    this.pmAuthorityLamports -= rentSpent; // CPIs paid by the PDA
    const spent = before > this.pmAuthorityLamports ? before - this.pmAuthorityLamports : 0n; // saturating_sub
    if (spent > 0n) {
      this.callerLamports -= spent;
      this.pmAuthorityLamports += spent;
    }
    const id = this.currentWindowId + 1n;
    this.windows.set(id, {
      windowId: id,
      startTs: now,
      endTs: now + RISK_WINDOW_SECS,
      adlCountAtStart: this.adlCount,
      resolved: false,
      outcomeYes: false,
      resolvedTs: 0n,
      adlEventTs: 0n,
    });
    this.currentWindowId = id;
    this.windowFirstAdlTs = 0n;
    return "ok";
  }

  /** resolve_risk_window.rs. Takes no outcome argument (none exists on-chain either). */
  resolve(now: bigint, windowId: bigint): "ok" | Err {
    const w = this.windows.get(windowId);
    if (!w) return "RiskWindowMismatch";
    if (w.resolved) return "RiskWindowResolved";
    if (now < w.endTs) return "RiskWindowNotEnded";
    const yes = adlTriggeredInWindow(this.windowFirstAdlTs, w.startTs, w.endTs);
    w.resolved = true;
    w.outcomeYes = yes;
    w.resolvedTs = now;
    w.adlEventTs = yes ? this.windowFirstAdlTs : 0n;
    return "ok";
  }
}

// ---------------------------------------------------------------------------------------------
// Independent oracle: from the ordered log only.
// ---------------------------------------------------------------------------------------------

type LogEntry = { kind: "adl"; ts: bigint } | { kind: "open"; ts: bigint; id: bigint };

/** YES iff some ADL trigger logged AFTER the window's open has ts < end_ts (ts >= start always). */
function oracle(log: LogEntry[], w: Window): { yes: boolean; firstTs: bigint; countInWindow: bigint } {
  const openIdx = log.findIndex((e) => e.kind === "open" && e.id === w.windowId);
  let count = 0n;
  let firstTs = 0n;
  for (let i = openIdx + 1; i < log.length; i++) {
    const e = log[i]!;
    if (e.kind === "adl" && e.ts >= w.startTs && e.ts < w.endTs) {
      if (count === 0n) firstTs = e.ts;
      count += 1n;
    }
  }
  return { yes: count > 0n, firstTs, countInWindow: count };
}

// ---------------------------------------------------------------------------------------------

describe("outcome predicate (parity with resolve_risk_window.rs)", () => {
  const src = readSrc("programs/astraea/src/instructions/resolve_risk_window.rs");

  it("matches every assertion of the Rust unit test outcome_from_trigger_time", () => {
    const re = /assert!\((!?)adl_triggered_in_window\((-?\d+),\s*(-?\d+),\s*(-?\d+)\)\)/g;
    let n = 0;
    for (const m of src.matchAll(re)) {
      const expected = m[1] !== "!";
      expect(adlTriggeredInWindow(BigInt(m[2]!), BigInt(m[3]!), BigInt(m[4]!)), m[0]).toBe(expected);
      n += 1;
    }
    expect(n).toBeGreaterThanOrEqual(6);
  });

  it("the Rust predicate is the half-open interval with 0 = none", () => {
    expect(norm(src)).toContain("first_adl_ts != 0 && first_adl_ts >= start_ts && first_adl_ts < end_ts");
  });

  it("boundaries: start is inclusive, end is exclusive, 0 means no ADL", () => {
    expect(adlTriggeredInWindow(1_000n, 1_000n, 2_000n)).toBe(true);
    expect(adlTriggeredInWindow(1_999n, 1_000n, 2_000n)).toBe(true);
    expect(adlTriggeredInWindow(2_000n, 1_000n, 2_000n)).toBe(false);
    expect(adlTriggeredInWindow(999n, 1_000n, 2_000n)).toBe(false);
    expect(adlTriggeredInWindow(0n, 0n, 2_000n)).toBe(false);
  });
});

describe("YES iff adl_count increased inside the window", () => {
  it("no ADL -> NO; adl_count unchanged", () => {
    const c = new Chain();
    expect(c.open(1_000n, 5_000_000n)).toBe("ok");
    expect(c.resolve(1_000n + RISK_WINDOW_SECS, 1n)).toBe("ok");
    const w = c.current()!;
    expect(w.outcomeYes).toBe(false);
    expect(w.adlEventTs).toBe(0n);
    expect(c.adlCount).toBe(w.adlCountAtStart);
  });

  it("liquidation fully covered by insurance (shortfall 0) is not an ADL -> NO", () => {
    const c = new Chain();
    c.open(1_000n, 0n);
    c.liquidate(5_000n, 0n);
    c.resolve(1_000n + RISK_WINDOW_SECS, 1n);
    expect(c.adlCount).toBe(0n);
    expect(c.current()!.outcomeYes).toBe(false);
  });

  it("ADL at start_ts -> YES; ADL at end_ts -> NO; ADL at end_ts - 1 -> YES", () => {
    for (const [offset, yes] of [
      [0n, true],
      [RISK_WINDOW_SECS - 1n, true],
      [RISK_WINDOW_SECS, false],
      [RISK_WINDOW_SECS + 500n, false],
    ] as const) {
      const c = new Chain();
      c.open(10_000n, 0n);
      c.liquidate(10_000n + offset, 1n);
      c.resolve(10_000n + RISK_WINDOW_SECS + 1_000n, 1n);
      expect(c.current()!.outcomeYes, `offset ${offset}`).toBe(yes);
      expect(c.current()!.adlEventTs).toBe(yes ? 10_000n + offset : 0n);
    }
  });

  it("an ADL before the window opened (previous window) never counts for the new one", () => {
    const c = new Chain();
    c.open(1_000n, 0n);
    const end1 = 1_000n + RISK_WINDOW_SECS;
    c.liquidate(end1 + 10n, 1n); // after window 1 ended, before resolve
    c.finishAdl();
    expect(c.resolve(end1 + 20n, 1n)).toBe("ok");
    expect(c.windows.get(1n)!.outcomeYes).toBe(false);
    c.liquidate(end1 + 30n, 1n); // between resolve and the next open
    c.finishAdl();
    expect(c.open(end1 + 40n, 0n)).toBe("ok");
    expect(c.windowFirstAdlTs).toBe(0n);
    const w2 = c.current()!;
    expect(w2.adlCountAtStart).toBe(2n);
    expect(c.resolve(w2.endTs, 2n)).toBe("ok");
    expect(w2.outcomeYes).toBe(false);
  });

  it("an event triggered in the window but stepped (adl_step) only after end_ts still counts", () => {
    const c = new Chain();
    c.open(1_000n, 0n);
    c.liquidate(1_000n + RISK_WINDOW_SECS - 5n, 7n);
    // adl_step has not run; resolve right at end_ts.
    expect(c.adlInProgress).toBe(true);
    c.resolve(1_000n + RISK_WINDOW_SECS, 1n);
    expect(c.current()!.outcomeYes).toBe(true);
  });

  it("the outcome does not depend on when resolve is called", () => {
    const rnd = prng(3n);
    for (let iter = 0; iter < 200; iter++) {
      const start = 1_000_000n + rnd(1_000_000n);
      const mk = () => {
        const c = new Chain();
        c.open(start, 0n);
        return c;
      };
      const a = mk();
      const b = mk();
      const adlTimes = Array.from({ length: Number(rnd(4n)) }, () => start + rnd(2n * RISK_WINDOW_SECS)).sort((x, y) =>
        x < y ? -1 : x > y ? 1 : 0,
      );
      const end = start + RISK_WINDOW_SECS;
      // a: resolves exactly at end_ts with only the in-window ADLs applied.
      for (const t of adlTimes) if (t < end) a.liquidate(t, 1n), a.finishAdl();
      a.resolve(end, 1n);
      // b: every ADL applied (incl. after end), resolved much later.
      for (const t of adlTimes) b.liquidate(t, 1n), b.finishAdl();
      b.resolve(end + 3n * RISK_WINDOW_SECS, 1n);
      expect(b.current()!.outcomeYes).toBe(a.current()!.outcomeYes);
      expect(b.current()!.adlEventTs).toBe(a.current()!.adlEventTs);
    }
  });

  it("random multi-window histories: outcome == (adl_count increased within [start, end)) from the log", () => {
    const rnd = prng(20251010n);
    let yesSeen = 0;
    let noSeen = 0;
    for (let iter = 0; iter < 300; iter++) {
      const c = new Chain();
      const log: LogEntry[] = [];
      let now = 1_700_000_000n + rnd(1_000_000n);
      for (let k = 0; k < 60; k++) {
        now += rnd(RISK_WINDOW_SECS / 3n);
        const op = rnd(10n);
        if (op < 3n) {
          // liquidation with or without shortfall
          const sf = rnd(2n) === 0n ? 0n : 1n + rnd(1_000_000n);
          const before = c.adlCount;
          if (c.liquidate(now, sf) === "ok" && c.adlCount > before) log.push({ kind: "adl", ts: now });
        } else if (op < 5n) {
          c.finishAdl();
        } else if (op < 8n) {
          const w = c.current();
          if (w && !w.resolved) {
            const r = c.resolve(now, w.windowId);
            if (now < w.endTs) expect(r).toBe("RiskWindowNotEnded");
            else {
              expect(r).toBe("ok");
              const o = oracle(log, w);
              expect(w.outcomeYes).toBe(o.yes);
              expect(w.adlEventTs).toBe(o.firstTs);
              // adl_count rose by at least the number of in-window triggers.
              expect(c.adlCount - w.adlCountAtStart >= o.countInWindow).toBe(true);
              if (o.yes) yesSeen++;
              else noSeen++;
            }
          }
        } else {
          const id = c.currentWindowId + 1n;
          const prev = c.current();
          const r = c.open(now, rnd(30_000_000n));
          if (r === "ok") log.push({ kind: "open", ts: now, id });
          else expect(prev && (!prev.resolved || now < prev.endTs)).toBe(true);
        }
      }
    }
    // The generator exercised both outcomes.
    expect(yesSeen).toBeGreaterThan(20);
    expect(noSeen).toBeGreaterThan(20);
  });
});

describe("no early resolve, no double resolve, no admin outcome power", () => {
  it("resolve before end_ts fails with RiskWindowNotEnded (one second early included)", () => {
    const c = new Chain();
    c.open(500n, 0n);
    c.liquidate(600n, 1n);
    expect(c.resolve(500n, 1n)).toBe("RiskWindowNotEnded");
    expect(c.resolve(500n + RISK_WINDOW_SECS - 1n, 1n)).toBe("RiskWindowNotEnded");
    expect(c.current()!.resolved).toBe(false);
    expect(c.resolve(500n + RISK_WINDOW_SECS, 1n)).toBe("ok");
  });

  it("a resolved window cannot be resolved again (outcome is final)", () => {
    const c = new Chain();
    c.open(500n, 0n);
    c.resolve(500n + RISK_WINDOW_SECS, 1n);
    const snapshot = { ...c.current()! };
    c.liquidate(500n + RISK_WINDOW_SECS + 1n, 1n);
    expect(c.resolve(500n + RISK_WINDOW_SECS + 2n, 1n)).toBe("RiskWindowResolved");
    expect(c.current()).toEqual(snapshot);
  });

  it("the next window cannot open while the current one is unended or unresolved", () => {
    const c = new Chain();
    c.open(500n, 0n);
    const end = 500n + RISK_WINDOW_SECS;
    expect(c.open(end - 1n, 0n)).toBe("RiskWindowStillOpen");
    expect(c.open(end, 0n)).toBe("RiskWindowStillOpen"); // ended but unresolved
    c.resolve(end, 1n);
    expect(c.open(end, 0n)).toBe("ok");
    expect(c.currentWindowId).toBe(2n);
  });

  it("Rust sources: resolve takes no outcome argument and has the guards modelled here", () => {
    const lib = norm(readSrc("programs/astraea/src/lib.rs"));
    expect(lib).toContain("pub fn resolve_risk_window(ctx: Context<ResolveRiskWindow>) -> Result<()>");
    const r = norm(readSrc("programs/astraea/src/instructions/resolve_risk_window.rs"));
    expect(r).toContain("pub fn handler(ctx: Context<ResolveRiskWindow>) -> Result<()>");
    expect(r).toContain("require!(!w.resolved, AstraeaError::RiskWindowResolved)");
    expect(r).toContain("require!(now >= w.end_ts, AstraeaError::RiskWindowNotEnded)");
    expect(r).toContain("adl_triggered_in_window(first_adl_ts, w.start_ts, w.end_ts)");
    expect(r).toContain("let winning_side = if outcome_yes { PmSide::Yes } else { PmSide::No }");
    // The pm-AMM resolution is signed only by the program PDA.
    expect(r).toContain("seeds = [PM_AUTHORITY_SEED], bump");
  });

  it("Rust sources: liquidate records the first trigger time, open_risk_window resets it", () => {
    const l = norm(readSrc("programs/astraea/src/instructions/liquidate.rs"));
    expect(l).toMatch(/market\.adl_count = market\.adl_count\.checked_add\(1\)[^;]*;\s*if market\.window_first_adl_ts == 0 \{ market\.window_first_adl_ts = now; \}/);
    const o = norm(readSrc("programs/astraea/src/instructions/open_risk_window.rs"));
    expect(o).toContain("m.window_first_adl_ts = 0;");
    expect(o).toContain("let adl_count_at_start = market.adl_count;");
    expect(o).toContain("require!(now >= prev.end_ts, AstraeaError::RiskWindowStillOpen)");
    expect(o).toContain("require!(prev.resolved, AstraeaError::RiskWindowStillOpen)");
    expect(o).toContain("let end_ts = now.checked_add(RISK_WINDOW_SECS)");
  });
});

describe("keeper rollover never resolves early", () => {
  const market = (id: bigint) => ({ currentWindowId: id }) as any;
  const win = (endTs: bigint, resolved: boolean) => ({ endTs, resolved }) as any;
  it("windowAction", () => {
    expect(windowAction(market(0n), null, 10n)).toBe("open");
    expect(windowAction(market(1n), null, 10n)).toBe("wait");
    expect(windowAction(market(1n), win(100n, false), 99n)).toBe("wait");
    expect(windowAction(market(1n), win(100n, false), 100n)).toBe("resolve_then_open");
    expect(windowAction(market(1n), win(100n, true), 100n)).toBe("open_after_resolved");
    const rnd = prng(9n);
    for (let i = 0; i < 1_000; i++) {
      const end = rnd(1_000_000n);
      const now = rnd(1_000_000n);
      const a = windowAction(market(1n + rnd(5n)), win(end, rnd(2n) === 0n), now);
      if (now < end) expect(a).toBe("wait");
      else expect(a).not.toBe("wait");
    }
  });

  it("the keeper's logged expectation uses the same predicate as the program", () => {
    const k = norm(readSrc("apps/keeper/src/windows.ts"));
    expect(k).toContain("t !== 0n && t >= window.account.startTs && t < window.account.endTs");
  });
});

describe("refunds and claims model", () => {
  // pm-AMM (third party, DOCS 3): mint_pair locks 1 collateral unit per YES+NO pair, claim_winnings
  // burns BOTH sides and pays the winning side 1:1, redeem_pair returns 1 per pair at any time.
  // Raw units on both sides (pm-AMM outcome tokens use the collateral's decimals).
  interface Holder {
    yes: bigint;
    no: bigint;
  }
  const claim = (h: Holder, outcomeYes: boolean): bigint => (outcomeYes ? h.yes : h.no);
  const redeemPair = (h: Holder): bigint => (h.yes < h.no ? h.yes : h.no);

  it("a fully hedged holder is refunded exactly the stake whatever the outcome", () => {
    for (const outcomeYes of [true, false]) {
      expect(claim({ yes: 123_456n, no: 123_456n }, outcomeYes)).toBe(123_456n);
      expect(redeemPair({ yes: 123_456n, no: 123_456n })).toBe(123_456n);
    }
  });

  it("YES holders (ADL insurance) are paid only when an ADL was triggered in the window", () => {
    const c = new Chain();
    c.open(1_000n, 0n);
    c.liquidate(2_000n, 1n);
    c.resolve(1_000n + RISK_WINDOW_SECS, 1n);
    const yesOutcome = c.current()!.outcomeYes;
    expect(yesOutcome).toBe(true);
    expect(claim({ yes: 50_000_000n, no: 0n }, yesOutcome)).toBe(50_000_000n);
    expect(claim({ yes: 0n, no: 50_000_000n }, yesOutcome)).toBe(0n);
    const d = new Chain();
    d.open(1_000n, 0n);
    d.resolve(1_000n + RISK_WINDOW_SECS, 1n);
    expect(claim({ yes: 50_000_000n, no: 0n }, d.current()!.outcomeYes)).toBe(0n);
  });

  it("vault solvency: total claims never exceed collateral locked by mint_pair", () => {
    const rnd = prng(44n);
    for (let iter = 0; iter < 200; iter++) {
      const holders: Holder[] = Array.from({ length: 6 }, () => ({ yes: 0n, no: 0n }));
      let vault = 0n;
      for (let k = 0; k < 40; k++) {
        const i = Number(rnd(6n));
        const j = Number(rnd(6n));
        const op = rnd(3n);
        if (op === 0n) {
          const amt = rnd(10_000_000n);
          holders[i]!.yes += amt;
          holders[i]!.no += amt;
          vault += amt;
        } else if (op === 1n) {
          const amt = rnd(holders[i]!.yes + 1n);
          holders[i]!.yes -= amt;
          holders[j]!.yes += amt;
        } else {
          const amt = rnd(holders[i]!.no + 1n);
          holders[i]!.no -= amt;
          holders[j]!.no += amt;
        }
      }
      for (const outcomeYes of [true, false]) {
        const paid = holders.reduce((a, h) => a + claim(h, outcomeYes), 0n);
        expect(paid).toBe(vault); // exactly the winning supply == pairs minted
      }
    }
  });

  it("open_risk_window refunds pm_authority every lamport it spent (caller pays the rent)", () => {
    const rnd = prng(55n);
    const c = new Chain();
    let now = 1_000n;
    for (let k = 0; k < 20; k++) {
      const pdaBefore = c.pmAuthorityLamports;
      const callerBefore = c.callerLamports;
      const rent = rnd(40_000_000n);
      expect(c.open(now, rent)).toBe("ok");
      expect(c.pmAuthorityLamports).toBe(pdaBefore);
      expect(callerBefore - c.callerLamports).toBe(rent);
      now += RISK_WINDOW_SECS;
      c.resolve(now, c.currentWindowId);
    }
    const o = norm(readSrc("programs/astraea/src/instructions/open_risk_window.rs"));
    expect(o).toContain("let spent = pm_authority_lamports_before.saturating_sub(a.pm_authority.lamports());");
    expect(o).toMatch(/from: a\.caller\.to_account_info\(\), to: a\.pm_authority\.to_account_info\(\),/);
  });
});
