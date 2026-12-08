/**
 * Keeper duty: risk-window rollover (PLAN section 6, step 4). A `KeeperStep` (see client.ts).
 *
 * Per market, using the snapshot's cluster time (Clock sysvar, never the local wall clock):
 *   - no window yet (current_window_id == 0)              -> open_risk_window (previous_window = None)
 *   - current window ended (now >= end_ts) and unresolved -> resolve_risk_window (outcome derived on-chain
 *                                                            from the recorded ADL trigger time
 *                                                            market.window_first_adl_ts; no argument)
 *   - current window ended (and resolved)                 -> open_risk_window for id + 1
 *
 * Permissionless and idempotent: several keepers may race. The loser's transaction fails with
 * RiskWindowResolved / RiskWindowStillOpen / AccountAlreadyInUse, which the client classifies as
 * "benign". pm-AMM market ids are 64 random bits checked unused (the pm-AMM id namespace is global).
 */
import type { PublicKey } from "@solana/web3.js";
import {
  type Fetched,
  type KeeperContext,
  type KeeperStep,
  type MarketAccount,
  type MarketSnapshot,
  type RiskWindowAccount,
  type TxOutcome,
  type TxStatus,
  outcomeOk,
} from "./client.js";

/**
 * open_risk_window does 6 pm-AMM inits + 2 Metaplex metadata + 2 ATAs + deposit_liquidity
 * (~135k + 500-750k CU, see open_risk_window.rs): request 1.4M like scripts/init-markets.ts and
 * scripts/open-window.ts so the rollover never runs out of compute.
 */
export const OPEN_WINDOW_COMPUTE_UNITS = 1_400_000;
/** Warn when pm_authority (payer of every pm-AMM account) holds less than 0.05 SOL. */
export const PM_AUTHORITY_LOW_LAMPORTS = 50_000_000n;
/** pm-AMM deposit_liquidity minimum (raw collateral units). */
export const PM_MIN_DEPOSIT_RAW = 1_000n;

export type DutyStatus = TxStatus | "skipped";

export interface DutyResult {
  market: PublicKey;
  action: string;
  status: DutyStatus;
  detail?: string;
  outcome?: TxOutcome;
}

export function dutyOk(r: DutyResult): boolean {
  return r.status === "sent" || r.status === "simulated" || r.status === "benign" || r.status === "skipped";
}

function fromOutcome(market: PublicKey, action: string, o: TxOutcome): DutyResult {
  return {
    market,
    action,
    status: o.status,
    detail: o.signature ?? (o.error ? `${o.error.name}: ${o.error.message}` : undefined),
    outcome: o,
  };
}

/** Valid samples oldest -> newest (mirrors RiskWindow::samples_chronological). */
export function samplesChronological(w: RiskWindowAccount): { ts: bigint; prob: bigint }[] {
  const cap = w.samples.length;
  if (cap === 0) return [];
  const count = Math.min(w.sampleCount, cap);
  const start = (((w.sampleHead - count) % cap) + cap) % cap;
  const out: { ts: bigint; prob: bigint }[] = [];
  for (let i = 0; i < count; i++) {
    const s = w.samples[(start + i) % cap];
    if (s) out.push({ ts: s.ts, prob: s.prob });
  }
  return out;
}

/** What the rollover duty should do for this window at `now`. */
export type WindowAction = "open" | "resolve_then_open" | "open_after_resolved" | "wait";

export function windowAction(market: MarketAccount, window: RiskWindowAccount | null, now: bigint): WindowAction {
  if (market.currentWindowId === 0n) return "open";
  if (window === null) return "wait"; // inconsistent snapshot; re-read next tick
  if (now < window.endTs) return "wait";
  return window.resolved ? "open_after_resolved" : "resolve_then_open";
}

async function warnFunding(ctx: KeeperContext, market: MarketAccount): Promise<void> {
  const { client, log } = ctx;
  const pmAuthority = client.pdas.pmAuthority();
  try {
    const lamports = await client.lamports(pmAuthority);
    if (lamports < PM_AUTHORITY_LOW_LAMPORTS) {
      log.warn(
        `pm_authority ${pmAuthority.toBase58()} holds ${lamports} lamports; it pays rent for every pm-AMM ` +
          "account, so open_risk_window may fail until it is funded",
      );
    }
  } catch (e) {
    log.debug(`pm_authority balance unavailable: ${(e as Error).message}`);
  }
  try {
    const bal = await client.connection.getTokenAccountBalance(market.pmPool, "confirmed");
    if (BigInt(bal.value.amount) < PM_MIN_DEPOSIT_RAW) {
      log.warn(`pm_pool of ${market.symbol} holds ${bal.value.amount} raw (< ${PM_MIN_DEPOSIT_RAW}); run fund_pm_pool`);
    }
  } catch {
    log.warn(`pm_pool ${market.pmPool.toBase58()} of ${market.symbol} is not readable`);
  }
}

/** open_risk_window for current_window_id + 1 with a fresh random pm-AMM market id. */
export async function openRiskWindow(ctx: KeeperContext, marketAddr: PublicKey, market: MarketAccount): Promise<DutyResult> {
  const { client } = ctx;
  const nextId = market.currentWindowId + 1n;
  const action = `open_risk_window#${nextId}`;
  if (!client.pdas.pmPool(marketAddr).equals(market.pmPool)) {
    return { market: marketAddr, action, status: "failed", detail: "market.pm_pool does not match its PDA" };
  }
  await warnFunding(ctx, market);
  const pmMarketId = await client.generatePmMarketId();
  const pmMarket = client.pmPdas(pmMarketId).market;
  const ix = await client.openRiskWindowIx(marketAddr, market, pmMarketId);
  const cu = Math.max(OPEN_WINDOW_COMPUTE_UNITS, ctx.config.options.computeUnits);
  const outcome = await client.send(`${market.symbol} ${action} (pm market ${pmMarket.toBase58()})`, [ix], { computeUnits: cu });
  if (outcomeOk(outcome)) ctx.log.info(`${market.symbol}: opened risk window #${nextId}, pm-AMM market ${pmMarket.toBase58()}`);
  return fromOutcome(marketAddr, action, outcome);
}

/** resolve_risk_window for an ended window (outcome is derived on-chain). */
export async function resolveRiskWindow(
  ctx: KeeperContext,
  marketAddr: PublicKey,
  market: MarketAccount,
  window: Fetched<RiskWindowAccount>,
): Promise<DutyResult> {
  const action = `resolve_risk_window#${window.account.windowId}`;
  const ix = await ctx.client.resolveRiskWindowIx(marketAddr, window);
  const outcome = await ctx.client.send(`${market.symbol} ${action}`, [ix]);
  if (outcomeOk(outcome)) {
    const t = market.windowFirstAdlTs;
    const expectYes = t !== 0n && t >= window.account.startTs && t < window.account.endTs;
    ctx.log.info(`${market.symbol}: resolved risk window #${window.account.windowId} (expected ${expectYes ? "YES" : "NO"})`);
  }
  return fromOutcome(marketAddr, action, outcome);
}

/** Rollover for one market. Returns the actions attempted (empty while the window is running). */
export async function rollRiskWindow(ctx: KeeperContext, snap: MarketSnapshot): Promise<DutyResult[]> {
  const results: DutyResult[] = [];
  const window = snap.currentWindow;
  const plan = windowAction(snap.market, window?.account ?? null, snap.chainTs);

  if (plan === "wait") {
    if (snap.market.currentWindowId > 0n && window === null) {
      ctx.log.warn(`${snap.symbol}: current risk window ${snap.market.currentRiskWindow.toBase58()} not readable`);
    } else if (window) {
      ctx.log.debug(`${snap.symbol}: risk window #${window.account.windowId} ends in ${window.account.endTs - snap.chainTs}s`);
    }
    return results;
  }

  if (plan === "open") {
    results.push(await openRiskWindow(ctx, snap.address, snap.market));
    return results;
  }

  if (plan === "resolve_then_open" && window) {
    const r = await resolveRiskWindow(ctx, snap.address, snap.market, window);
    results.push(r);
    // Never open on top of a window that could not be resolved (transient/failed): retry next tick.
    if (r.status !== "sent" && r.status !== "benign") return results;
    if (ctx.dryRun) {
      // The simulated resolve did not land, so open_risk_window would be simulated against an
      // unresolved window; report the intent instead.
      results.push({ market: snap.address, action: `open_risk_window#${snap.market.currentWindowId + 1n}`, status: "skipped", detail: "dry-run: after resolve" });
      return results;
    }
  }

  // Re-read: another keeper may have opened the next window meanwhile.
  const fresh = await ctx.client.fetchMarket(snap.address);
  if (!fresh) {
    results.push({ market: snap.address, action: "open_risk_window", status: "failed", detail: "market account vanished" });
    return results;
  }
  if (fresh.currentWindowId !== snap.market.currentWindowId) {
    results.push({ market: snap.address, action: "open_risk_window", status: "benign", detail: "already opened by another keeper" });
    return results;
  }
  results.push(await openRiskWindow(ctx, snap.address, fresh));
  return results;
}

/** KeeperStep: window rollover / resolution. */
export const windowsStep: KeeperStep = (ctx, snap) => rollRiskWindow(ctx, snap);
