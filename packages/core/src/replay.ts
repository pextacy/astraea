/**
 * Deterministic crash replay (PLAN 4.7). No clock, no RNG, bigint only.
 *
 * Model (identical for every rule unless stated):
 * - Each rule replays the fixture on its OWN copy of the positions and the insurance fund.
 * - Funding is frozen during a replay (fundingOwed = 0); equity = margin + unrealizedPnl.
 * - Steps are processed in order. At each step the mark is `step.price`, and
 *   mmBps = fixture.mmBaseBps (+ the risk add-on for ASTRAEA, see below).
 * - Liquidation sweep: positions are visited in fixture order; a position with size > 0 and
 *   equity < maintenanceMargin(size, mark, mmBps) is liquidated (closed in full at mark). Each
 *   liquidation, including its ADL, is processed completely before the next position is checked.
 *   Sweeps repeat until one liquidates nothing.
 * - Liquidation accounting: equity >= 0 -> the whole remaining equity goes to the insurance fund
 *   (PLAN 3). equity < 0 -> bad debt = -equity, paid from insurance; the rest is the event's
 *   shortfall, which triggers one ADL event (adlEvents += 1) against the opposite side.
 * - ADL candidates: opposite-side positions with size > 0 and unrealized pnl > 0 at mark, in
 *   fixture order: {pnl, margin, equity = max(margin + pnl, 0), notional = notional(size, mark)}.
 * - A take is applied by closing r = sizeReductionForTake(size, pnl, take) base units at mark: the
 *   closed slice's realised pnl minus the charged amount (== take, except QUEUE_FULL_CLOSE) is
 *   credited to margin (>= 0 by construction), the
 *   size shrinks by r, entry is unchanged. Reduced positions keep trading the rest of the path.
 * - Rules:
 *   QUEUE_FULL_CLOSE (industry baseline, the Gauntlet critique): walk QUEUE rank order and close
 *     each winner IN FULL until the event's shortfall is covered. The reported take is the whole
 *     pnl deleveraged from that winner; only the part still needed (min(pnl, remaining)) is charged
 *     to cover the shortfall and the rest is realised back into the winner's margin. The excess
 *     (sum of full pnl - shortfall) is the overshoot: profit forcibly closed that the event did not
 *     need. Because only the needed part is charged, the money flows (insurance, shortfall) match
 *     QUEUE exactly as long as the liquidation path is the same.
 *   QUEUE: `allocate("QUEUE")`, partial takes min(pnl, remaining).
 *   PRO_RATA_RISK: `allocate("PRO_RATA_RISK")`, risk-weighted water-filling.
 *   ASTRAEA: PRO_RATA_RISK allocation PLUS the risk-engine surcharge. Before the liquidation sweep
 *     of each step:
 *       1. if `step.prob` is set and (no sample yet or t - lastSampleT >= MIN_SAMPLE_INTERVAL_SECS),
 *          push {ts: t, prob} into a ring of the last TWAP_SAMPLES samples;
 *       2. if canStep(lastAddonT, t, addonStepSecs) (lastAddonT starts at steps[0].t - addonStepSecs),
 *          the newest sample is at most twapWindowSecs old and pTwap = addonTwap(samples, t,
 *          twapWindowSecs) is not null (samples cover the whole window), exactly the gates of
 *          update_risk_addon.rs: addon = stepAddon(addon, targetAddonBps(pTwap, p0, mmAddonMaxBps),
 *          maxAddonStepBps); lastAddonT = t. Otherwise nothing changes (InsufficientTwapData);
 *       3. mmBps = fixture.mmBaseBps + addon.
 *     A higher maintenance requirement liquidates weak positions earlier, at prices where they still
 *     have (more) equity, so bad debt, shortfall and ADL are smaller. Risk params = DEFAULT_RISK_PARAMS
 *     overridden by fixture.riskParams (its mmBaseBps field is ignored; fixture.mmBaseBps is the base).
 * - Totals (sums over ADL events): shortfall = sum of event shortfalls; totalTaken = sum of takes;
 *   overshoot = sum of per-event max(taken_e - shortfall_e, 0) (non-zero only for QUEUE_FULL_CLOSE);
 *   socialized = sum of per-event uncovered parts (when the opposite side's pnl is insufficient).
 *   Identity per event and in total: totalTaken == shortfall - socialized + overshoot.
 */
import { allocate, rankQueue, sizeReductionForTake } from "./adl.js";
import { equity, isLiquidatable, maintenanceMargin, notional, realizedPnlOnReduce, unrealizedPnl } from "./position.js";
import { DEFAULT_RISK_PARAMS, MIN_SAMPLE_INTERVAL_SECS, TWAP_SAMPLES, stepAddon, canStep, targetAddonBps, addonTwap } from "./risk.js";
import type {
  Allocation,
  Candidate,
  KeyHex,
  PositionState,
  ReplayFixture,
  ReplayResult,
  ReplayRule,
  ReplayRuleResult,
  ReplayStep,
  RiskParams,
  Side,
  TwapSample,
} from "./types.js";

export const REPLAY_RULES: readonly ReplayRule[] = ["QUEUE_FULL_CLOSE", "QUEUE", "PRO_RATA_RISK", "ASTRAEA"] as const;

/** One liquidation inside a replay (trace only). */
export interface ReplayLiquidation {
  key: KeyHex;
  /** Equity at the liquidation mark (may be negative). */
  equity: bigint;
  /** Positive equity sent to insurance. */
  toInsurance: bigint;
  /** Bad debt paid by insurance. */
  insuranceCover: bigint;
  /** Bad debt beyond insurance (0n if none). */
  shortfall: bigint;
  /** ADL takes for this event, fixture position order (empty if shortfall == 0n). */
  takes: Allocation[];
  /** QUEUE_FULL_CLOSE only: taken beyond this event's shortfall. */
  overshoot: bigint;
  socialized: bigint;
}

/** Per-step trace (for charts). */
export interface ReplayStepTrace {
  t: bigint;
  price: bigint;
  prob: bigint | null;
  /** TWAP used for the add-on at this step (ASTRAEA only, else null). */
  twap: bigint | null;
  addonBps: bigint;
  mmBps: bigint;
  /** Insurance balance after the step. */
  insurance: bigint;
  liquidations: ReplayLiquidation[];
}

export interface ReplayRuleTrace {
  result: ReplayRuleResult;
  steps: ReplayStepTrace[];
  finalInsurance: bigint;
  /** Positions at the end of the path (fixture order). */
  finalPositions: PositionState[];
}

export interface ReplayTraceResult {
  fixture: string;
  perRule: Record<ReplayRule, ReplayRuleTrace>;
}

const opposite = (s: Side): Side => (s === "LONG" ? "SHORT" : "LONG");

function resolvedRiskParams(fixture: ReplayFixture): RiskParams {
  return { ...DEFAULT_RISK_PARAMS, ...(fixture.riskParams ?? {}) };
}

/** Throws on structurally invalid fixtures (duplicate keys, non-monotonic steps, bad values). */
export function validateFixture(fixture: ReplayFixture): void {
  const seen = new Set<string>();
  for (const p of fixture.positions) {
    if (!/^[0-9a-f]{64}$/.test(p.key)) throw new Error(`fixture ${fixture.name}: bad key ${p.key}`);
    if (seen.has(p.key)) throw new Error(`fixture ${fixture.name}: duplicate key ${p.key}`);
    seen.add(p.key);
    if (p.side !== "LONG" && p.side !== "SHORT") throw new Error(`fixture ${fixture.name}: bad side for ${p.key}`);
    if (p.size < 0n || p.entryPrice <= 0n || p.margin < 0n) throw new Error(`fixture ${fixture.name}: bad position ${p.key}`);
  }
  if (fixture.insuranceBalance < 0n) throw new Error(`fixture ${fixture.name}: negative insurance`);
  if (fixture.mmBaseBps < 0n) throw new Error(`fixture ${fixture.name}: negative mmBaseBps`);
  let prevT: bigint | null = null;
  for (const s of fixture.steps) {
    if (prevT !== null && s.t < prevT) throw new Error(`fixture ${fixture.name}: steps not monotonic at t=${s.t}`);
    if (s.price <= 0n) throw new Error(`fixture ${fixture.name}: non-positive price at t=${s.t}`);
    if (s.prob !== undefined && (s.prob < 0n || s.prob > 1_000_000n)) throw new Error(`fixture ${fixture.name}: prob out of range at t=${s.t}`);
    prevT = s.t;
  }
}

/** Replay one rule with a full per-step trace. */
export function replayRule(fixture: ReplayFixture, rule: ReplayRule): ReplayRuleTrace {
  validateFixture(fixture);
  const rp = resolvedRiskParams(fixture);
  const pos: PositionState[] = fixture.positions.map((p) => ({ ...p, lastFundingIndex: p.lastFundingIndex ?? 0n }));
  const taken: bigint[] = pos.map(() => 0n);
  let insurance = fixture.insuranceBalance;
  let shortfallTotal = 0n;
  let socializedTotal = 0n;
  let overshootTotal = 0n;
  let adlEvents = 0;
  const liquidated: KeyHex[] = [];
  const stepsTrace: ReplayStepTrace[] = [];

  // ASTRAEA risk-engine state.
  const samples: TwapSample[] = [];
  let lastSampleT: bigint | null = null;
  let addon = 0n;
  let lastAddonT = fixture.steps.length > 0 ? fixture.steps[0]!.t - rp.addonStepSecs : 0n;

  const runAdl = (liqSide: Side, mark: bigint, sf: bigint): { takes: Allocation[]; overshoot: bigint; socialized: bigint } => {
    const candSide = opposite(liqSide);
    const idx: number[] = [];
    const cands: Candidate[] = [];
    pos.forEach((p, j) => {
      if (p.side !== candSide || p.size === 0n) return;
      const pnl = unrealizedPnl(p.side, p.size, p.entryPrice, mark);
      if (pnl <= 0n) return;
      const eq = equity(p.margin, pnl, 0n);
      idx.push(j);
      cands.push({ key: p.key, pnl, margin: p.margin, equity: eq > 0n ? eq : 0n, notional: notional(p.size, mark) });
    });
    const takesByCand: bigint[] = cands.map(() => 0n);
    const chargesByCand: bigint[] = cands.map(() => 0n);
    let socialized: bigint;
    let overshoot = 0n;
    if (rule === "QUEUE_FULL_CLOSE") {
      let covered = 0n;
      for (const i of rankQueue(cands)) {
        if (covered >= sf) break;
        const pnl = cands[i]!.pnl;
        const need = sf - covered;
        takesByCand[i] = pnl;
        chargesByCand[i] = pnl < need ? pnl : need;
        covered += pnl;
      }
      socialized = covered < sf ? sf - covered : 0n;
      overshoot = covered > sf ? covered - sf : 0n;
    } else {
      const res = allocate(rule === "QUEUE" ? "QUEUE" : "PRO_RATA_RISK", cands, sf);
      res.allocations.forEach((a, i) => {
        takesByCand[i] = a.take;
        chargesByCand[i] = a.take;
      });
      socialized = res.socialized;
    }
    const eventTakes: Allocation[] = pos.map((p) => ({ key: p.key, take: 0n }));
    takesByCand.forEach((take, i) => {
      if (take === 0n) return;
      const j = idx[i]!;
      const p = pos[j]!;
      const pnl = cands[i]!.pnl;
      const r = sizeReductionForTake(p.size, pnl, take);
      const realized = realizedPnlOnReduce(p.side, r, p.entryPrice, mark);
      const m = p.margin + realized - chargesByCand[i]!;
      p.margin = m > 0n ? m : 0n;
      p.size -= r;
      taken[j] = taken[j]! + take;
      eventTakes[j]!.take = take;
    });
    return { takes: eventTakes, overshoot, socialized };
  };

  const liquidate = (j: number, mark: bigint, eq: bigint): ReplayLiquidation => {
    const p = pos[j]!;
    const side = p.side;
    p.size = 0n;
    p.margin = 0n;
    liquidated.push(p.key);
    const rec: ReplayLiquidation = {
      key: p.key,
      equity: eq,
      toInsurance: 0n,
      insuranceCover: 0n,
      shortfall: 0n,
      takes: [],
      overshoot: 0n,
      socialized: 0n,
    };
    if (eq >= 0n) {
      insurance += eq;
      rec.toInsurance = eq;
      return rec;
    }
    const debt = -eq;
    const cover = insurance < debt ? insurance : debt;
    insurance -= cover;
    rec.insuranceCover = cover;
    const sf = debt - cover;
    if (sf === 0n) return rec;
    rec.shortfall = sf;
    adlEvents += 1;
    shortfallTotal += sf;
    const adl = runAdl(side, mark, sf);
    rec.takes = adl.takes;
    rec.overshoot = adl.overshoot;
    rec.socialized = adl.socialized;
    socializedTotal += adl.socialized;
    overshootTotal += adl.overshoot;
    return rec;
  };

  for (const step of fixture.steps) {
    const t = step.t;
    const mark = step.price;
    let stepTwap: bigint | null = null;
    if (rule === "ASTRAEA") {
      if (step.prob !== undefined && (lastSampleT === null || t - lastSampleT >= MIN_SAMPLE_INTERVAL_SECS)) {
        samples.push({ ts: t, prob: step.prob });
        if (samples.length > TWAP_SAMPLES) samples.shift();
        lastSampleT = t;
      }
      // Same gates as update_risk_addon.rs: rate limit, newest sample at most one TWAP window old,
      // and samples covering the whole window (addonTwap). Otherwise the instruction fails with
      // InsufficientTwapData: the add-on and lastAddonT stay unchanged.
      if (canStep(lastAddonT, t, rp.addonStepSecs) && lastSampleT !== null && t - lastSampleT <= rp.twapWindowSecs) {
        const p = addonTwap(samples, t, rp.twapWindowSecs);
        if (p !== null) {
          stepTwap = p;
          addon = stepAddon(addon, targetAddonBps(p, rp.p0, rp.mmAddonMaxBps), rp.maxAddonStepBps);
          lastAddonT = t;
        }
      }
    }
    const mmBps = fixture.mmBaseBps + addon;
    const liqs: ReplayLiquidation[] = [];
    for (;;) {
      let any = false;
      for (let j = 0; j < pos.length; j++) {
        const p = pos[j]!;
        if (p.size === 0n) continue;
        const pnl = unrealizedPnl(p.side, p.size, p.entryPrice, mark);
        const eq = equity(p.margin, pnl, 0n);
        if (isLiquidatable(eq, maintenanceMargin(p.size, mark, mmBps))) {
          liqs.push(liquidate(j, mark, eq));
          any = true;
        }
      }
      if (!any) break;
    }
    stepsTrace.push({
      t,
      price: mark,
      prob: step.prob ?? null,
      twap: stepTwap,
      addonBps: addon,
      mmBps,
      insurance,
      liquidations: liqs,
    });
  }

  const totalTaken = taken.reduce((a, b) => a + b, 0n);
  const result: ReplayRuleResult = {
    rule,
    takenByPosition: pos.map((p, j) => ({ key: p.key, take: taken[j]! })),
    totalTaken,
    shortfall: shortfallTotal,
    overshoot: overshootTotal,
    socialized: socializedTotal,
    positionsHit: taken.filter((x) => x > 0n).length,
    liquidated,
    adlEvents,
  };
  return { result, steps: stepsTrace, finalInsurance: insurance, finalPositions: pos };
}

/** Replay every rule in REPLAY_RULES with traces. */
export function replayWithTrace(fixture: ReplayFixture): ReplayTraceResult {
  const perRule = {} as Record<ReplayRule, ReplayRuleTrace>;
  for (const rule of REPLAY_RULES) perRule[rule] = replayRule(fixture, rule);
  return { fixture: fixture.name, perRule };
}

/** replay(fixture) -> per-rule {takenByPosition, totalTaken, shortfall, overshoot, socialized, ...}. */
export function replay(fixture: ReplayFixture): ReplayResult {
  const perRule = {} as Record<ReplayRule, ReplayRuleResult>;
  for (const rule of REPLAY_RULES) perRule[rule] = replayRule(fixture, rule).result;
  return { fixture: fixture.name, perRule };
}

// ---------------------------------------------------------------------------------------------
// Strict fixture parsing
// ---------------------------------------------------------------------------------------------

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function big(v: unknown, path: string): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  throw new Error(`parseFixture: ${path} must be an integer (decimal string), got ${JSON.stringify(v)}`);
}

function str(v: unknown, path: string): string {
  if (typeof v !== "string") throw new Error(`parseFixture: ${path} must be a string`);
  return v;
}

const RISK_KEYS: readonly (keyof RiskParams)[] = [
  "p0",
  "mmBaseBps",
  "mmAddonMaxBps",
  "maxAddonStepBps",
  "addonStepSecs",
  "twapWindowSecs",
  "feeInsBaseBps",
  "feeInsMaxBps",
];

/** Parse a fixture JSON object (bigints as decimal strings) into a ReplayFixture. Throws on missing/invalid fields. */
export function parseFixture(json: unknown): ReplayFixture {
  if (!isObj(json)) throw new Error("parseFixture: fixture must be an object");
  if (!Array.isArray(json.positions)) throw new Error("parseFixture: positions must be an array");
  if (!Array.isArray(json.steps)) throw new Error("parseFixture: steps must be an array");
  const positions: PositionState[] = json.positions.map((raw, i) => {
    const at = `positions[${i}]`;
    if (!isObj(raw)) throw new Error(`parseFixture: ${at} must be an object`);
    const key = str(raw.key, `${at}.key`).toLowerCase();
    const side = str(raw.side, `${at}.side`);
    if (side !== "LONG" && side !== "SHORT") throw new Error(`parseFixture: ${at}.side must be LONG or SHORT`);
    return {
      key,
      side,
      size: big(raw.size, `${at}.size`),
      entryPrice: big(raw.entryPrice, `${at}.entryPrice`),
      margin: big(raw.margin, `${at}.margin`),
      lastFundingIndex: raw.lastFundingIndex === undefined ? 0n : big(raw.lastFundingIndex, `${at}.lastFundingIndex`),
    };
  });
  const steps: ReplayStep[] = json.steps.map((raw, i) => {
    const at = `steps[${i}]`;
    if (!isObj(raw)) throw new Error(`parseFixture: ${at} must be an object`);
    const s: ReplayStep = { t: big(raw.t, `${at}.t`), price: big(raw.price, `${at}.price`) };
    if (raw.prob !== undefined && raw.prob !== null) s.prob = big(raw.prob, `${at}.prob`);
    return s;
  });
  const fixture: ReplayFixture = {
    name: str(json.name, "name"),
    description: str(json.description, "description"),
    symbol: str(json.symbol, "symbol"),
    insuranceBalance: big(json.insuranceBalance, "insuranceBalance"),
    mmBaseBps: json.mmBaseBps === undefined ? DEFAULT_RISK_PARAMS.mmBaseBps : big(json.mmBaseBps, "mmBaseBps"),
    positions,
    steps,
  };
  if (json.riskParams !== undefined) {
    if (!isObj(json.riskParams)) throw new Error("parseFixture: riskParams must be an object");
    const rp: Partial<RiskParams> = {};
    for (const [k, v] of Object.entries(json.riskParams)) {
      if (!(RISK_KEYS as readonly string[]).includes(k)) throw new Error(`parseFixture: unknown riskParams.${k}`);
      rp[k as keyof RiskParams] = big(v, `riskParams.${k}`);
    }
    fixture.riskParams = rp;
  }
  validateFixture(fixture);
  return fixture;
}
