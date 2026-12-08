/**
 * Astraea keeper (PLAN section 6). Each tick, for every market, in this order:
 *   1. price watch: Pyth markets get a fresh Hermes update posted to their shard feed account
 *      when the on-chain one is older than MAX_PRICE_AGE - 10 s (devnet feeds are stale)
 *   2. liquidator: `liquidate` every position with equity < maintenance at a valid price
 *   3. adl: `adl_step` until the active AdlCursor is done
 *   4. windows: risk-window resolution (after end_ts) and rollover (open_risk_window)
 *   5. twap: `sample_twap` every MIN_SAMPLE_INTERVAL_SECS, `update_risk_addon` every ADDON_STEP_SECS
 *
 * Every instruction is permissionless and idempotent on-chain; lost races come back as benign
 * outcomes, so several keeper instances can run at once. One failing market or duty never stops
 * the others; errors are logged and the next tick re-reads chain state.
 *
 * Usage: pnpm keeper --keypair <path> [--config config/devnet.json] [--rpc <url>] [--market SOL-PERP]
 *        [--once] [--dry-run] [--interval 5000] [--no-pyth-post] [--pyth-api-key-file <path>] [--mock-feed coinbase] [--verbose]
 *        [--log-json] [--health-port 9464] [--alert-webhook <url>] [--min-sol 0.1] [--max-failures 0]
 *        [--duties liquidator,adl,windows,twap] [--status-file <path>] [--jitter <ms>] [--alert-cooldown 300]
 *        [--tick-warn-ms <ms>] [--print-config]
 * Flag reference: the comment at the top of config.ts.
 * No env files: the only secret is the --keypair file supplied at runtime.
 */
import { resolve } from "node:path";
import type { PublicKey } from "@solana/web3.js";

import { AstraeaClient, Logger, type KeeperContext, type MarketAccount, type MarketSnapshot } from "./client.js";
import {
  ConfigError,
  KEEPER_DUTIES,
  MAINNET_GENESIS_HASH,
  describeConfig,
  loadJson,
  loadKeeperConfig,
  parseKeeperArgs,
  type KeeperConfig,
  type KeeperDutyName,
  type KeeperOptions,
} from "./config.js";
import * as adlModule from "./adl.js";
import * as liquidatorModule from "./liquidator.js";
import * as twapModule from "./twap.js";
import * as windowsModule from "./windows.js";
import { Alerter, KeeperStats, startHealthServer, writeStatusFile } from "./ops.js";

export { loadJson, parseKeeperArgs };
export type { KeeperOptions };

// ====================================================================== duties

type AnyFn = (...args: unknown[]) => Promise<unknown>;

interface Duty {
  name: string;
  run: (ctx: KeeperContext, snap: MarketSnapshot) => Promise<unknown>;
}

function exported(mod: unknown, name: string): AnyFn | undefined {
  const v = (mod as Record<string, unknown>)[name];
  return typeof v === "function" ? (v as AnyFn) : undefined;
}

/** Context shape of the liquidator / adl modules (connection + payer + program id). */
function chainCtx(ctx: KeeperContext, log: Logger) {
  const c = ctx.client;
  return {
    connection: c.connection,
    payer: c.keypair,
    programId: c.programId,
    commitment: "confirmed" as const,
    dryRun: ctx.dryRun,
    priorityFeeMicroLamports: ctx.config.options.priorityFeeMicroLamports,
    log: (m: string) => log.info(m),
  };
}

/** Context shape of duty modules that take an Anchor program view. */
function dutyCtx(ctx: KeeperContext, log: Logger) {
  const c = ctx.client;
  return {
    ...chainCtx(ctx, log),
    program: c.programView(),
    client: c,
    pmAmmProgramId: ctx.config.pmAmmProgramId,
    tokenMetadataProgramId: ctx.config.tokenMetadataProgramId,
    constants: ctx.config.constants,
    computeUnits: ctx.config.options.computeUnits,
  };
}

/**
 * Resolve one duty from a module: prefer the shared `KeeperStep` export `<prefix>Step(ctx, snap)`;
 * otherwise fall back to the module's own entry point with its own context shape.
 */
function resolveDuty(
  name: string,
  mod: unknown,
  stepName: string,
  fallbacks: { fn: string; call: (fn: AnyFn, ctx: KeeperContext, snap: MarketSnapshot, log: Logger) => Promise<unknown> }[],
  log: Logger,
): Duty | null {
  const dlog = log.child(name);
  const step = exported(mod, stepName);
  if (step) return { name, run: (ctx, snap) => step(ctx, snap) };
  for (const f of fallbacks) {
    const fn = exported(mod, f.fn);
    if (fn) return { name, run: (ctx, snap) => f.call(fn, ctx, snap, dlog) };
  }
  log.warn(`module ${name} exports neither ${stepName} nor ${fallbacks.map((f) => f.fn).join("/")}; duty disabled`);
  return null;
}

/** Load every duty, then keep only `only` (in run order) when given (`--duties`). */
export function loadDuties(log: Logger, only: readonly KeeperDutyName[] = KEEPER_DUTIES): Duty[] {
  const duties = [
    resolveDuty(
      "liquidator",
      liquidatorModule,
      "liquidatorStep",
      [{ fn: "runLiquidations", call: (fn, ctx, snap, l) => fn(chainCtx(ctx, l), snap.address) }],
      log,
    ),
    resolveDuty("adl", adlModule, "adlStep", [{ fn: "runAdl", call: (fn, ctx, snap, l) => fn(chainCtx(ctx, l), snap.address) }], log),
    resolveDuty(
      "windows",
      windowsModule,
      "windowsStep",
      [
        { fn: "rollRiskWindow", call: (fn, ctx, snap) => fn(ctx, snap) },
        { fn: "rollRiskWindows", call: (fn, ctx, snap, l) => fn(dutyCtx(ctx, l), [snap.address]) },
      ],
      log,
    ),
    resolveDuty(
      "twap",
      twapModule,
      "twapStep",
      [{ fn: "runTwapDuties", call: (fn, ctx, snap, l) => fn(dutyCtx(ctx, l), [snap.address]) }],
      log,
    ),
  ];
  return duties.filter((d): d is Duty => d !== null && (only as readonly string[]).includes(d.name));
}

// ====================================================================== result accounting

/** Count failed results in whatever a duty returned (DutyResult[], SendResult, reports, ...). */
/**
 * True unless the duty result shows it sent nothing: no "sent"/"transient" transaction, no
 * liquidation, no ADL step, no ADL opened. Unknown shapes count as changed (re-read, never stale).
 */
export function mayHaveChangedChain(result: unknown, depth = 0): boolean {
  if (result === null || result === undefined || depth > 4) return true;
  if (Array.isArray(result)) return result.some((r) => mayHaveChangedChain(r, depth + 1));
  if (typeof result !== "object") return true;
  const o = result as Record<string, unknown>;
  let known = false;
  if (typeof o.status === "string") {
    known = true;
    if (o.status === "sent" || o.status === "transient") return true;
  }
  if (Array.isArray(o.liquidated)) {
    known = true;
    if (o.liquidated.length > 0 || o.adlOpened === true) return true;
  }
  if (typeof o.steps === "number") {
    known = true;
    if (o.steps > 0) return true;
  }
  if (o.outcome !== undefined && mayHaveChangedChain(o.outcome, depth + 1)) return true;
  return !known;
}

export function countFailures(result: unknown, depth = 0): number {
  if (depth > 4 || result === null || result === undefined) return 0;
  if (Array.isArray(result)) return result.reduce<number>((n, r) => n + countFailures(r, depth + 1), 0);
  if (typeof result !== "object") return 0;
  const o = result as Record<string, unknown>;
  if (o.status === "failed") return 1;
  if (o.ok === false && o.benign !== true) return 1;
  // AdlReport: stopped before the cursor was done, other than by the per-call step budget or a dry run.
  if (o.done === false && typeof o.stoppedReason === "string" && !/^maxSteps|^dry run/.test(o.stoppedReason)) return 1;
  let n = 0;
  // LiquidationReport: liquidations the program rejected (races are benign) and a missing market.
  if (Array.isArray(o.skipped)) n += o.skipped.filter((s) => typeof (s as { reason?: unknown })?.reason === "string" && (s as { reason: string }).reason.startsWith("error:")).length;
  if (o.halted === "market not found") n += 1;
  for (const k of ["results", "outcomes", "actions"]) if (k in o) n += countFailures(o[k], depth + 1);
  return n;
}

// ====================================================================== tick

export interface TickReport {
  markets: number;
  failures: number;
  pythPosts: number;
}

interface KeeperRuntime {
  ctx: KeeperContext;
  duties: Duty[];
  log: Logger;
  warnedMissing: Set<string>;
  stats: KeeperStats;
  alerter: Alerter;
  /** Markets found by the last tick; the price loop feeds these. */
  lastMarkets: { address: PublicKey; account: MarketAccount }[];
  /** True while the separate price loop runs: ticks then leave MOCK prices to it. */
  priceLoop: boolean;
}

async function resolveMarkets(rt: KeeperRuntime): Promise<{ address: PublicKey; account: MarketAccount }[]> {
  const { client, config } = rt.ctx;
  if (config.markets.length === 0) return client.fetchAllMarkets();
  const out: { address: PublicKey; account: MarketAccount }[] = [];
  for (const symbol of config.markets) {
    const m = await client.fetchMarketBySymbol(symbol);
    if (m) {
      out.push(m);
      rt.warnedMissing.delete(symbol);
    } else if (!rt.warnedMissing.has(symbol)) {
      rt.warnedMissing.add(symbol);
      rt.log.warn(`market ${symbol} (${client.pdas.market(symbol).toBase58()}) not found; skipping until it exists`);
    }
  }
  return out;
}

/** One pass over every duty for every market. Never throws for per-market errors. */
async function runTick(rt: KeeperRuntime, shouldStop: () => boolean): Promise<TickReport> {
  const { ctx, log } = rt;
  const report: TickReport = { markets: 0, failures: 0, pythPosts: 0 };
  const dutyMs = new Map<string, number>();
  const markets = await resolveMarkets(rt);
  rt.lastMarkets = markets;
  report.markets = markets.length;
  if (markets.length === 0) {
    log.info("no markets to keep");
    return report;
  }

  for (const { address, account } of markets) {
    if (shouldStop()) break;
    const mlog = log.child(account.symbol);

    // 1. price watch
    if (account.oracleMode === "PYTH") {
      try {
        if (await ctx.client.refreshPythIfStale(account, await ctx.client.chainTime())) report.pythPosts++;
      } catch (e) {
        report.failures++;
        mlog.warn(`pyth refresh failed: ${errMessage(e)}`);
      }
    } else if (ctx.config.options.mockFeed && !rt.priceLoop) {
      try {
        if (await ctx.client.refreshMockIfStale(account, address, await ctx.client.chainTime())) report.pythPosts++;
      } catch (e) {
        report.failures++;
        mlog.warn(`mock feed failed: ${errMessage(e)}`);
      }
    }

    // 2..5 duties. A duty that sent (or may have sent) a transaction makes the next one re-read the
    // market; a duty that only looked reuses the same snapshot, which keeps 15 markets within the
    // free RPC's rate limit.
    let cached: MarketSnapshot | null = null;
    for (const duty of rt.duties) {
      if (shouldStop()) break;
      try {
        const snap: MarketSnapshot | null = cached ?? (await ctx.client.loadSnapshot(address));
        cached = snap;
        if (!snap) {
          mlog.warn("market account disappeared; skipping");
          break;
        }
        if (duty.name === "liquidator") {
          logSnapshot(mlog, snap);
          observe(rt, account.symbol, snap);
        }
        const t0 = Date.now();
        const res = await duty.run({ ...ctx, log: mlog.child(duty.name) }, snap);
        dutyMs.set(duty.name, (dutyMs.get(duty.name) ?? 0) + Date.now() - t0);
        if (mayHaveChangedChain(res)) cached = null;
        const failed = countFailures(res);
        report.failures += failed;
        mlog.debug(`${duty.name} done${failed ? ` (${failed} failed)` : ""}`, res);
      } catch (e) {
        report.failures++;
        mlog.error(`${duty.name} threw: ${errMessage(e)}`);
        if (ctx.config.options.verbose && e instanceof Error && e.stack) mlog.debug(e.stack);
      }
    }
  }
  for (const [d, ms] of dutyMs) rt.stats.dutyMs.set(d, ms);
  return report;
}

/**
 * MOCK price feed, apart from the duty tick so a slow tick (15 markets on a rate-limited RPC) can
 * never let a price go stale: every few seconds, every MOCK market at once. The oracle reads merge
 * into one getMultipleAccounts; only prices older than refreshAgeSecs are fetched and published.
 */
async function runPriceLoop(rt: KeeperRuntime, stopped: () => boolean, everyMs = 2_000, failPauseMs = 60_000): Promise<void> {
  const { ctx, log } = rt;
  // Publish well inside MAX_PRICE_AGE: a devnet confirmation can take 10+ s under rate limits, so
  // waiting for the usual refresh age (MAX_PRICE_AGE - 10 s) lets the on-chain price go stale.
  const max = ctx.config.constants.maxPriceAgeSecs;
  const refreshAge = max > 18n ? max - 18n : max / 2n;
  // A market whose price cannot be fetched (no public listing, both exchanges down) is retried after
  // failPauseMs instead of every loop, so one bad symbol neither floods the log nor the exchanges.
  const pausedUntil = new Map<string, number>();
  // Each market refreshes on its own: one slow confirmation never holds the other prices back.
  const inFlight = new Set<string>();
  const inFlightJobs = new Set<Promise<void>>();
  while (!stopped()) {
    const t = Date.now();
    const due = rt.lastMarkets.filter(
      (m) => m.account.oracleMode === "MOCK" && !inFlight.has(m.account.symbol) && (pausedUntil.get(m.account.symbol) ?? 0) <= t,
    );
    if (due.length > 0) {
      try {
        const now = await ctx.client.chainTime();
        for (const m of due) {
          const symbol = m.account.symbol;
          inFlight.add(symbol);
          const job: Promise<void> = ctx.client
            .refreshMockIfStale(m.account, m.address, now, refreshAge)
            .then(
              () => void pausedUntil.delete(symbol),
              (e) => {
                pausedUntil.set(symbol, Date.now() + failPauseMs);
                log.child(symbol).warn(`mock feed failed (next try in ${failPauseMs / 1000}s): ${errMessage(e)}`);
              },
            )
            .finally(() => {
              inFlight.delete(symbol);
              inFlightJobs.delete(job);
            });
          inFlightJobs.add(job);
        }
      } catch (e) {
        log.warn(`price loop: ${errMessage(e)}`);
      }
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  await Promise.allSettled([...inFlightJobs]);
}

/** Record market state for /metrics and alert when a new ADL event has opened since the last look. */
function observe(rt: KeeperRuntime, symbol: string, s: MarketSnapshot): void {
  const prev = rt.stats.markets.get(symbol);
  rt.stats.markets.set(symbol, {
    symbol,
    adlCount: s.market.adlCount,
    adlInProgress: s.market.adlInProgress,
    mmAddonBps: BigInt(s.market.mmAddonBps),
    impliedProb1e6: s.impliedProb ?? null,
  });
  if (prev && s.market.adlCount > prev.adlCount) {
    void rt.alerter.send(`adl:${symbol}:${s.market.adlCount}`, "warn", `ADL event #${s.market.adlCount} opened on ${symbol}; the keeper is executing it`);
  }
}

function logSnapshot(log: Logger, s: MarketSnapshot): void {
  const o = s.oracle;
  const price = o?.price !== null && o?.price !== undefined ? `${o.price}/1e6` : "n/a";
  const w = s.currentWindow?.account;
  log.debug(
    `ts ${s.chainTs} price ${price} (${o?.valid ? "valid" : (o?.reason ?? "unread")}) ` +
      `addon ${s.market.mmAddonBps}bps adl_count ${s.market.adlCount}${s.market.adlInProgress ? " ADL-IN-PROGRESS" : ""} ` +
      `window ${w ? `#${w.windowId} end ${w.endTs}${w.resolved ? " resolved" : ""}` : "none"} ` +
      `p_yes ${s.impliedProb ?? "n/a"}/1e6`,
  );
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ====================================================================== startup

async function preflight(client: AstraeaClient, config: KeeperConfig, log: Logger): Promise<void> {
  // Devnet only: refuse to sign anything against mainnet-beta, whatever the RPC URL looks like.
  const genesis = await client.connection.getGenesisHash().catch((e: unknown) => {
    throw new Error(`cannot reach RPC ${config.rpcUrl}: ${errMessage(e)}`);
  });
  if (genesis === MAINNET_GENESIS_HASH) {
    throw new Error(`refusing to run against mainnet-beta (${config.rpcUrl}); the keeper is devnet/localnet only`);
  }
  const info = await client.connection.getAccountInfo(client.programId, "confirmed").catch((e: unknown) => {
    throw new Error(`cannot reach RPC ${config.rpcUrl}: ${errMessage(e)}`);
  });
  if (!info || !info.executable) {
    throw new Error(`Astraea program ${client.programId.toBase58()} is not deployed on ${config.rpcUrl} (cluster ${config.cluster})`);
  }
  const pm = await client.connection.getAccountInfo(config.pmAmmProgramId, "confirmed");
  if (!pm || !pm.executable) log.warn(`pm-AMM program ${config.pmAmmProgramId.toBase58()} not found; risk windows will fail`);
  const lamports = await client.lamports(client.payer);
  if (lamports < 10_000_000n) log.warn(`keeper wallet ${client.payer.toBase58()} holds ${lamports} lamports (< 0.01 SOL)`);
  const pmAuth = client.pdas.pmAuthority();
  const pmLamports = await client.lamports(pmAuth);
  if (pmLamports < 50_000_000n) log.warn(`pm_authority ${pmAuth.toBase58()} holds ${pmLamports} lamports; open_risk_window needs SOL there`);
  log.info(
    `keeper ${client.payer.toBase58()} | program ${client.programId.toBase58()} | ${config.cluster} ${config.rpcUrl}` +
      `${config.options.dryRun ? " | DRY-RUN" : ""} | markets ${config.markets.length ? config.markets.join(",") : "all"}`,
  );
}

/** Build the runtime: config, client, duties. Throws ConfigError on bad input. */
export function createKeeper(opts: KeeperOptions): KeeperRuntime {
  const config = loadKeeperConfig(opts);
  Logger.json = opts.logJson;
  const log = new Logger("keeper", opts.verbose);
  const client = AstraeaClient.create(config, log);
  const ctx: KeeperContext = { client, config, log, dryRun: opts.dryRun };
  const duties = loadDuties(log, opts.duties);
  if (opts.duties.length < KEEPER_DUTIES.length) log.info(`duties limited to ${duties.map((d) => d.name).join(",") || "(none)"} (--duties)`);
  return {
    ctx,
    duties,
    log,
    warnedMissing: new Set(),
    lastMarkets: [],
    priceLoop: false,
    stats: new KeeperStats(),
    alerter: new Alerter(opts.alertWebhook, log.child("alert"), opts.alertCooldownMs),
  };
}

/** One tick with fresh runtime (for scripts / tests). Throws if the tick could not run at all. */
export async function tick(opts: KeeperOptions): Promise<TickReport> {
  const rt = createKeeper(opts);
  return runTick(rt, () => false);
}

// ====================================================================== main loop

const MAX_BACKOFF_MS = 60_000;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let opts: KeeperOptions;
  let rt: KeeperRuntime;
  try {
    opts = parseKeeperArgs(argv);
    if (opts.printConfig) {
      // Resolve and print only: no RPC, no keypair read, nothing sent.
      console.log(JSON.stringify(describeConfig(loadKeeperConfig(opts)), null, 2));
      return 0;
    }
    rt = createKeeper(opts);
  } catch (e) {
    console.error(`[keeper] ${e instanceof ConfigError ? "config error" : "startup error"}: ${errMessage(e)}`);
    return 2;
  }
  const { log } = rt;
  try {
    await preflight(rt.ctx.client, rt.ctx.config, log);
  } catch (e) {
    log.error(errMessage(e));
    return 2;
  }

  let stopping = false;
  let wake: (() => void) | null = null;
  const onSignal = (sig: string) => {
    if (stopping) {
      log.warn(`${sig} again, exiting now`);
      process.exit(130);
    }
    stopping = true;
    log.info(`${sig} received, finishing current step then exiting`);
    wake?.();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  // A keeper runs for days on a free, rate-limited RPC: a stray rejection from a background request
  // (web3.js confirmations, websockets) is logged and the loop goes on; it never takes the keeper down.
  process.on("unhandledRejection", (e) => log.warn(`unhandled rejection (keeper keeps running): ${errMessage(e)}`));
  process.on("uncaughtException", (e) => log.warn(`uncaught exception (keeper keeps running): ${errMessage(e)}`));

  const { stats, alerter } = rt;
  // Unhealthy when no tick completed for 5 intervals (at least 2 minutes, to cover backoff).
  const maxSilenceMs = Math.max(120_000, (opts.intervalMs + opts.jitterMs) * 5);
  const server = opts.healthPort !== undefined ? startHealthServer(opts.healthPort, stats, maxSilenceMs, log) : null;
  const BALANCE_EVERY = 12;

  let consecutiveErrors = 0;
  let exitCode = 0;
  // Long-running keeper with the free spot feed on: prices get their own loop (dry runs never publish).
  const priceLoop = !opts.once && !opts.dryRun && rt.ctx.config.options.mockFeed ? runPriceLoop(rt, () => stopping) : null;
  rt.priceLoop = priceLoop !== null;
  while (!stopping) {
    const started = Date.now();
    let tickFailed = false;
    try {
      const r = await runTick(rt, () => stopping);
      consecutiveErrors = 0;
      tickFailed = r.failures > 0;
      stats.dutyFailures += r.failures;
      stats.pythPosts += r.pythPosts;
      if (tickFailed) stats.lastError = `${r.failures} duty failure(s)`;
      log.info(
        `tick ${Date.now() - started}ms: ${r.markets} market(s), ${r.failures} failure(s)${r.pythPosts ? `, ${r.pythPosts} pyth post(s)` : ""}`,
      );
      if (opts.once) exitCode = r.failures > 0 ? 1 : 0;
    } catch (e) {
      consecutiveErrors++;
      tickFailed = true;
      stats.lastError = errMessage(e);
      log.error(`tick failed: ${errMessage(e)}`);
      if (opts.once) exitCode = 1;
    }
    stats.ticks++;
    stats.lastTickAt = Date.now();
    stats.lastTickMs = stats.lastTickAt - started;
    if (opts.tickWarnMs > 0 && stats.lastTickMs > opts.tickWarnMs) {
      stats.slowTicks++;
      log.warn(`slow tick: ${stats.lastTickMs}ms > --tick-warn-ms ${opts.tickWarnMs} (${stats.slowTicks} so far)`);
    }
    if (!tickFailed && stats.firstOkTickAt === null) {
      stats.firstOkTickAt = stats.lastTickAt;
      log.info("first clean tick completed; /ready now answers 200");
    }
    if (tickFailed) {
      stats.failedTicks++;
      stats.consecutiveFailedTicks++;
      if (stats.consecutiveFailedTicks >= 3) {
        void alerter.send("ticks-failing", "error", `${stats.consecutiveFailedTicks} ticks in a row failed; last: ${stats.lastError}`);
      }
    } else {
      stats.consecutiveFailedTicks = 0;
      stats.lastError = null;
    }
    if (opts.maxFailures > 0 && stats.consecutiveFailedTicks >= opts.maxFailures) {
      log.error(`${stats.consecutiveFailedTicks} consecutive failed ticks (--max-failures ${opts.maxFailures}); exiting for a restart`);
      exitCode = 3;
      break;
    }
    if ((stats.ticks - 1) % BALANCE_EVERY === 0) {
      try {
        stats.walletLamports = await rt.ctx.client.lamports(rt.ctx.client.payer);
        if (stats.walletLamports < opts.minSolLamports) {
          void alerter.send(
            "low-sol",
            "warn",
            `keeper wallet ${rt.ctx.client.payer.toBase58()} holds ${Number(stats.walletLamports) / 1e9} SOL (< ${Number(opts.minSolLamports) / 1e9}); fund it from a devnet faucet`,
          );
        }
      } catch (e) {
        log.debug(`balance check failed: ${errMessage(e)}`);
      }
    }
    if (opts.statusFile) {
      try {
        writeStatusFile(opts.statusFile, { ...stats.snapshot(maxSilenceMs), pid: process.pid, updatedAt: new Date().toISOString() });
      } catch (e) {
        log.warn(`cannot write --status-file ${opts.statusFile}: ${errMessage(e)}`);
      }
    }
    if (opts.once) break;
    const jitter = opts.jitterMs > 0 ? Math.floor(Math.random() * (opts.jitterMs + 1)) : 0;
    const delay = Math.min(MAX_BACKOFF_MS, opts.intervalMs * 2 ** Math.min(consecutiveErrors, 6)) + jitter;
    await new Promise<void>((r) => {
      const t = setTimeout(r, delay);
      wake = () => {
        clearTimeout(t);
        r();
      };
    });
    wake = null;
  }
  server?.close();
  await priceLoop;
  logShutdownSummary(log, stats, rt.alerter, exitCode);
  return exitCode;
}

/** One summary line on exit (signal, --once, --max-failures); structured `extra` under --log-json. */
function logShutdownSummary(log: Logger, stats: KeeperStats, alerter: Alerter, exitCode: number): void {
  const uptime = stats.uptimeSecs();
  const summary = {
    exitCode,
    uptimeSecs: uptime,
    ticks: stats.ticks,
    failedTicks: stats.failedTicks,
    dutyFailures: stats.dutyFailures,
    slowTicks: stats.slowTicks,
    pythPosts: stats.pythPosts,
    alertsSuppressed: alerter.suppressed,
  };
  const h = Math.floor(uptime / 3600);
  const m = Math.floor((uptime % 3600) / 60);
  const text =
    `keeper stopped (exit ${exitCode}) after ${h}h${String(m).padStart(2, "0")}m${String(uptime % 60).padStart(2, "0")}s: ` +
    `${stats.ticks} tick(s), ${stats.failedTicks} failed, ${stats.dutyFailures} duty failure(s), ${stats.slowTicks} slow, ` +
    `${stats.pythPosts} oracle post(s), ${alerter.suppressed} repeat alert(s) suppressed`;
  if (Logger.json) log.info("keeper stopped", summary);
  else log.info(text);
}

const isEntry = process.argv[1] !== undefined && /keeper[\\/]src[\\/]index\.[jt]s$/.test(resolve(process.argv[1]));
if (isEntry) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error("[keeper] fatal:", e);
      process.exit(1);
    },
  );
}
