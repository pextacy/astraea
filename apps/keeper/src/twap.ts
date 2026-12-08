/**
 * Keeper duties: TWAP sampling and risk add-on updates (PLAN section 6, steps 5 and 6). A `KeeperStep`.
 *
 *   sample_twap        at most once per MIN_SAMPLE_INTERVAL_SECS per window while the current window is
 *                      unresolved. The program reads the pm-AMM implied YES probability itself; the
 *                      keeper supplies no number.
 *   update_risk_addon  once ADDON_STEP_SECS have passed since market.last_addon_update_ts and the newest
 *                      sample lies inside the TWAP window. The program recomputes the TWAP and moves
 *                      mm_addon_bps toward its target by <= MAX_ADDON_STEP_BPS.
 *
 * Pre-checks mirror the on-chain guards with the cluster clock, so fees are only spent on transactions
 * that should succeed; a lost race (SampleTooSoon / AddonRateLimited / InsufficientTwapData) is "benign".
 * The off-chain preview uses @astraea/core (bigint fixed point, same math as the program).
 */
import type { PublicKey } from "@solana/web3.js";
import {
  canStep,
  FEE_INS_BASE_BPS,
  FEE_INS_MAX_BPS,
  insuranceFeeShareBps,
  MAX_ADDON_STEP_BPS,
  MM_ADDON_MAX_BPS,
  P0,
  stepAddon,
  targetAddonBps,
  twap,
  addonTwap,
} from "@astraea/core";
import type { Fetched, KeeperContext, KeeperStep, MarketAccount, MarketSnapshot, RiskWindowAccount, TxOutcome } from "./client.js";
import { type DutyResult, samplesChronological } from "./windows.js";

/** What update_risk_addon is expected to write (computed off-chain; informational). */
export interface AddonPreview {
  pTwap: bigint;
  targetBps: bigint;
  oldBps: bigint;
  newBps: bigint;
  oldFeeInsBps: bigint;
  feeInsBps: bigint;
  /** True when the update would leave mm_addon_bps, its target and fee_ins_bps unchanged. */
  noop: boolean;
}

export interface TwapDutyOptions {
  /** Skip update_risk_addon when it would change no market field (saves fees). Default false. */
  skipNoopAddon?: boolean;
}

function skipped(market: PublicKey, action: string, detail: string): DutyResult {
  return { market, action, status: "skipped", detail };
}

function fromOutcome(market: PublicKey, action: string, o: TxOutcome, detail?: string): DutyResult {
  return {
    market,
    action,
    status: o.status,
    detail: o.error ? `${o.error.name}: ${o.error.message}` : (detail ?? o.signature),
    outcome: o,
  };
}

/** Off-chain TWAP of the window's samples (same rule as math::risk::twap). */
export function windowTwap(w: RiskWindowAccount, now: bigint, windowSecs: bigint): bigint | null {
  return twap(samplesChronological(w), now, windowSecs);
}

/** True when sample_twap passes its guards at `now`. */
export function sampleDue(w: RiskWindowAccount, now: bigint, minIntervalSecs: bigint): boolean {
  if (w.resolved) return false;
  if (w.sampleCount === 0) return true;
  return now - w.lastSampleTs >= minIntervalSecs;
}

/**
 * Preview of the add-on step the program would take at `now`; null when TWAP data is missing,
 * stale, or does not yet cover the whole TWAP window (`addonTwap`, mirrors math::risk::addon_twap).
 */
export function previewAddon(m: MarketAccount, w: RiskWindowAccount, now: bigint, twapWindowSecs: bigint): AddonPreview | null {
  if (w.sampleCount === 0) return null;
  const age = now - w.lastSampleTs;
  if (age < 0n || age > twapWindowSecs) return null;
  const pTwap = addonTwap(samplesChronological(w), now, twapWindowSecs);
  if (pTwap === null) return null;
  const oldBps = BigInt(m.mmAddonBps);
  const oldFeeInsBps = BigInt(m.feeInsBps);
  const targetBps = targetAddonBps(pTwap, P0, MM_ADDON_MAX_BPS);
  const newBps = stepAddon(oldBps, targetBps, MAX_ADDON_STEP_BPS);
  const feeInsBps = insuranceFeeShareBps(pTwap, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS);
  return {
    pTwap,
    targetBps,
    oldBps,
    newBps,
    oldFeeInsBps,
    feeInsBps,
    noop: newBps === oldBps && targetBps === BigInt(m.mmAddonTargetBps) && feeInsBps === oldFeeInsBps,
  };
}

/** Push one TWAP sample into the current window if due. */
export async function sampleTwap(
  ctx: KeeperContext,
  snap: MarketSnapshot,
  window: Fetched<RiskWindowAccount> | null,
  now: bigint,
): Promise<DutyResult> {
  const action = "sample_twap";
  if (snap.market.currentWindowId === 0n) return skipped(snap.address, action, "no risk window yet");
  if (!window) return skipped(snap.address, action, "current risk window not readable");
  const w = window.account;
  if (w.resolved) return skipped(snap.address, action, `window #${w.windowId} resolved`);
  const minInterval = ctx.config.constants.minSampleIntervalSecs;
  if (!sampleDue(w, now, minInterval)) {
    return skipped(snap.address, action, `next sample in ${minInterval - (now - w.lastSampleTs)}s`);
  }
  if (!snap.pmMarket || !snap.pmMarket.address.equals(w.pmMarket)) {
    return { market: snap.address, action, status: "failed", detail: `pm-AMM market ${w.pmMarket.toBase58()} missing or undecodable` };
  }
  if (snap.impliedProb === null) {
    return { market: snap.address, action, status: "failed", detail: "pm-AMM implied probability unavailable" };
  }

  const label = `${snap.symbol} ${action}#${w.windowId}`;
  const ix = await ctx.client.sampleTwapIx(snap.address, window);
  const outcome = await ctx.client.send(label, [ix]);
  ctx.log.debug(`${label}: implied YES ${snap.impliedProb}/1e6 -> ${outcome.status}`);
  return fromOutcome(snap.address, action, outcome, `prob ${snap.impliedProb}`);
}

/** Step the market's risk add-on if the rate limit allows and the TWAP data is fresh. */
export async function updateRiskAddon(
  ctx: KeeperContext,
  marketAddr: PublicKey,
  market: MarketAccount,
  window: Fetched<RiskWindowAccount> | null,
  now: bigint,
  opts: TwapDutyOptions = {},
): Promise<DutyResult> {
  const action = "update_risk_addon";
  const { addonStepSecs, twapWindowSecs } = ctx.config.constants;
  if (market.currentWindowId === 0n) return skipped(marketAddr, action, "no risk window yet");
  if (!window) return skipped(marketAddr, action, "current risk window not readable");
  if (!canStep(market.lastAddonUpdateTs, now, addonStepSecs)) {
    return skipped(marketAddr, action, `rate-limited for ${addonStepSecs - (now - market.lastAddonUpdateTs)}s`);
  }
  const preview = previewAddon(market, window.account, now, twapWindowSecs);
  if (preview === null) return skipped(marketAddr, action, "insufficient or stale TWAP data");
  if (opts.skipNoopAddon && preview.noop) {
    return skipped(marketAddr, action, `no change (twap ${preview.pTwap}, addon ${preview.oldBps} bps)`);
  }

  const summary =
    `twap ${preview.pTwap}/1e6, addon ${preview.oldBps} -> ${preview.newBps} bps (target ${preview.targetBps}), ` +
    `fee_ins ${preview.oldFeeInsBps} -> ${preview.feeInsBps} bps`;
  const ix = await ctx.client.updateRiskAddonIx(marketAddr, window.address);
  const outcome = await ctx.client.send(`${market.symbol} ${action}`, [ix]);
  if (outcome.status === "sent" || outcome.status === "simulated") ctx.log.info(`${market.symbol}: ${summary}`);
  return fromOutcome(marketAddr, action, outcome, summary);
}

/**
 * Both TWAP duties for one market: sample first, then (re-reading state so the fresh sample counts)
 * step the add-on. A failed sample does not block the add-on: older samples may still be fresh enough.
 */
export async function runTwapDuties(ctx: KeeperContext, snap: MarketSnapshot, opts: TwapDutyOptions = {}): Promise<DutyResult[]> {
  const results: DutyResult[] = [];
  const sample = await sampleTwap(ctx, snap, snap.currentWindow, snap.chainTs);
  results.push(sample);

  let market = snap.market;
  let window = snap.currentWindow;
  let now = snap.chainTs;
  if (sample.status === "sent") {
    const [m, t] = await Promise.all([ctx.client.fetchMarket(snap.address), ctx.client.chainTime()]);
    if (m) market = m;
    now = t;
    if (market.currentWindowId > 0n) {
      const w = await ctx.client.fetchRiskWindow(market.currentRiskWindow);
      window = w ? { address: market.currentRiskWindow, account: w } : null;
    } else {
      window = null;
    }
  }
  results.push(await updateRiskAddon(ctx, snap.address, market, window, now, opts));
  return results;
}

/** KeeperStep: TWAP sampling + risk add-on update. */
export const twapStep: KeeperStep = (ctx, snap) => runTwapDuties(ctx, snap);
