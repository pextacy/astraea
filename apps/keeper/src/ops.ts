/**
 * Keeper operations: run statistics, the optional /health and /metrics HTTP endpoints, and alert
 * webhooks. Nothing here signs or sends transactions.
 */
import { renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Logger } from "./client.js";

export interface MarketObservation {
  symbol: string;
  adlCount: bigint;
  adlInProgress: boolean;
  mmAddonBps: bigint;
  impliedProb1e6: bigint | null;
}

export class KeeperStats {
  readonly startedAt = Date.now();
  ticks = 0;
  failedTicks = 0;
  dutyFailures = 0;
  pythPosts = 0;
  consecutiveFailedTicks = 0;
  /** Ticks slower than --tick-warn-ms. */
  slowTicks = 0;
  /** Unix ms of the first tick that completed without failures; null until then (drives /ready). */
  firstOkTickAt: number | null = null;
  lastTickAt: number | null = null;
  lastTickMs: number | null = null;
  lastError: string | null = null;
  walletLamports: bigint | null = null;
  readonly dutyMs = new Map<string, number>();
  readonly markets = new Map<string, MarketObservation>();

  health(maxSilenceMs: number): { ok: boolean; reason: string | null } {
    if (this.lastTickAt === null) return { ok: Date.now() - this.startedAt < maxSilenceMs, reason: "no tick completed yet" };
    if (Date.now() - this.lastTickAt > maxSilenceMs) return { ok: false, reason: `no tick for ${Math.round((Date.now() - this.lastTickAt) / 1000)} s` };
    if (this.consecutiveFailedTicks > 0) return { ok: false, reason: this.lastError ?? "last tick failed" };
    return { ok: true, reason: null };
  }

  uptimeSecs(): number {
    return Math.floor((Date.now() - this.startedAt) / 1000);
  }

  /** Ready = at least one tick has completed without failures since start. */
  ready(): boolean {
    return this.firstOkTickAt !== null;
  }

  /** JSON-safe snapshot for /health, --status-file and the shutdown summary. */
  snapshot(maxSilenceMs?: number): Record<string, unknown> {
    const h = maxSilenceMs === undefined ? null : this.health(maxSilenceMs);
    return {
      ...(h ?? {}),
      ready: this.ready(),
      uptimeSecs: this.uptimeSecs(),
      ticks: this.ticks,
      failedTicks: this.failedTicks,
      consecutiveFailedTicks: this.consecutiveFailedTicks,
      dutyFailures: this.dutyFailures,
      slowTicks: this.slowTicks,
      pythPosts: this.pythPosts,
      lastTickAt: this.lastTickAt === null ? null : new Date(this.lastTickAt).toISOString(),
      lastTickMs: this.lastTickMs,
      lastError: this.lastError,
      walletLamports: this.walletLamports?.toString() ?? null,
      dutyMs: Object.fromEntries(this.dutyMs),
      markets: [...this.markets.values()].map((m) => ({
        symbol: m.symbol,
        adlCount: m.adlCount.toString(),
        adlInProgress: m.adlInProgress,
        mmAddonBps: m.mmAddonBps.toString(),
        impliedProb1e6: m.impliedProb1e6?.toString() ?? null,
      })),
    };
  }

  /** Prometheus text exposition format. */
  metrics(): string {
    const lines: string[] = [];
    const g = (name: string, help: string, type: "counter" | "gauge", samples: [string, number | bigint][]) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, v] of samples) lines.push(`${name}${labels} ${v.toString()}`);
    };
    g("astraea_keeper_ticks_total", "Completed keeper ticks.", "counter", [["", this.ticks]]);
    g("astraea_keeper_failed_ticks_total", "Ticks that threw or reported failures.", "counter", [["", this.failedTicks]]);
    g("astraea_keeper_duty_failures_total", "Failed duty results across all ticks.", "counter", [["", this.dutyFailures]]);
    g("astraea_keeper_slow_ticks_total", "Ticks slower than --tick-warn-ms.", "counter", [["", this.slowTicks]]);
    g("astraea_keeper_uptime_seconds", "Seconds since the keeper process started.", "gauge", [["", this.uptimeSecs()]]);
    g("astraea_keeper_ready", "1 once a tick has completed without failures.", "gauge", [["", this.ready() ? 1 : 0]]);
    g("astraea_keeper_pyth_posts_total", "Oracle updates posted (Pyth or mock feed).", "counter", [["", this.pythPosts]]);
    g("astraea_keeper_last_tick_seconds", "Unix time of the last completed tick.", "gauge", [["", this.lastTickAt === null ? 0 : Math.floor(this.lastTickAt / 1000)]]);
    g("astraea_keeper_last_tick_duration_ms", "Duration of the last tick.", "gauge", [["", this.lastTickMs ?? 0]]);
    g("astraea_keeper_wallet_lamports", "Keeper wallet balance.", "gauge", [["", this.walletLamports ?? 0n]]);
    g(
      "astraea_keeper_duty_duration_ms",
      "Duration of each duty on its last run, summed over markets.",
      "gauge",
      [...this.dutyMs].map(([d, ms]) => [`{duty="${d}"}`, ms]),
    );
    const m = [...this.markets.values()];
    g("astraea_market_adl_count", "ADL events triggered on the market.", "counter", m.map((x) => [`{market="${x.symbol}"}`, x.adlCount]));
    g("astraea_market_adl_in_progress", "1 while an ADL event is running.", "gauge", m.map((x) => [`{market="${x.symbol}"}`, x.adlInProgress ? 1 : 0]));
    g("astraea_market_mm_addon_bps", "Applied maintenance-margin add-on.", "gauge", m.map((x) => [`{market="${x.symbol}"}`, x.mmAddonBps]));
    g(
      "astraea_market_implied_adl_prob_1e6",
      "pm-AMM implied ADL probability of the current window (1e6 = 100%).",
      "gauge",
      m.filter((x) => x.impliedProb1e6 !== null).map((x) => [`{market="${x.symbol}"}`, x.impliedProb1e6!]),
    );
    return lines.join("\n") + "\n";
  }
}

/**
 * Atomically rewrite `path` with `value` as JSON: write `<path>.tmp` then rename over the target, so
 * a reader never sees a half-written file.
 */
export function writeStatusFile(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

/**
 * Serve /health, /ready and /metrics on 127.0.0.1:port. /health answers 503 when the keeper is
 * unhealthy; /ready answers 503 until the first tick has completed without failures.
 */
export function startHealthServer(port: number, stats: KeeperStats, maxSilenceMs: number, log: Logger): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (path === "/health") {
      const h = stats.health(maxSilenceMs);
      const body = JSON.stringify({
        ...h,
        ready: stats.ready(),
        ticks: stats.ticks,
        failedTicks: stats.failedTicks,
        slowTicks: stats.slowTicks,
        lastTickAt: stats.lastTickAt === null ? null : new Date(stats.lastTickAt).toISOString(),
        lastTickMs: stats.lastTickMs,
        walletLamports: stats.walletLamports?.toString() ?? null,
        uptimeSecs: stats.uptimeSecs(),
      });
      res.writeHead(h.ok ? 200 : 503, { "content-type": "application/json" }).end(body);
      return;
    }
    if (path === "/ready") {
      // Readiness (for load balancers / orchestrators): 200 only after the first clean tick.
      const ready = stats.ready();
      res
        .writeHead(ready ? 200 : 503, { "content-type": "application/json" })
        .end(JSON.stringify({ ready, uptimeSecs: stats.uptimeSecs(), firstOkTickAt: stats.firstOkTickAt === null ? null : new Date(stats.firstOkTickAt).toISOString() }));
      return;
    }
    if (path === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(stats.metrics());
      return;
    }
    res.writeHead(404).end();
  });
  server.on("error", (e) => log.error(`health server: ${e.message}`));
  server.listen(port, "127.0.0.1", () => log.info(`health endpoints on http://127.0.0.1:${port}/health, /ready and /metrics`));
  return server;
}

/**
 * Alerts go to the log always and, with --alert-webhook, as a JSON POST
 * `{ source, level, kind, message, ts }` (also readable by Slack/Discord-style incoming webhooks
 * through the `text` / `content` fields). The same kind is not re-sent (and only debug-logged)
 * within `cooldownMs` (--alert-cooldown, default 300 s).
 */
export class Alerter {
  private readonly lastSent = new Map<string, number>();
  constructor(
    private readonly webhook: string | undefined,
    private readonly log: Logger,
    private readonly cooldownMs = 300_000,
  ) {}

  /** Alerts suppressed by the cooldown since start. */
  suppressed = 0;

  async send(kind: string, level: "warn" | "error" | "info", message: string): Promise<void> {
    const now = Date.now();
    const last = this.lastSent.get(kind);
    if (last !== undefined && now - last < this.cooldownMs) {
      // Same alert inside the cooldown: keep it out of the webhook and demote the log line.
      this.suppressed++;
      this.log.debug(`ALERT ${kind} (repeat within cooldown): ${message}`);
      return;
    }
    this.lastSent.set(kind, now);
    if (level === "error") this.log.error(`ALERT ${kind}: ${message}`);
    else if (level === "warn") this.log.warn(`ALERT ${kind}: ${message}`);
    else this.log.info(`ALERT ${kind}: ${message}`);
    if (!this.webhook) return;
    const text = `[astraea keeper] ${level.toUpperCase()} ${kind}: ${message}`;
    try {
      const res = await fetch(this.webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "astraea-keeper", level, kind, message, ts: new Date(now).toISOString(), text, content: text }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) this.log.warn(`alert webhook answered ${res.status}`);
    } catch (e) {
      this.log.warn(`alert webhook failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
