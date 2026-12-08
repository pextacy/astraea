"use client";
// /system: is the deployment healthy? RPC latency and slot, program accounts, the age of every
// oracle price, and keeper liveness inferred from on-chain timestamps (TWAP samples, add-on steps,
// funding accrual). Read-only. "Copy diagnostic report" puts a markdown summary on the clipboard for
// bug reports (RPC shown as host only, no keys or secrets).
import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { ADDON_STEP_SECS, MAX_PRICE_AGE, MIN_SAMPLE_INTERVAL_SECS } from "@astraea/core";
import { Address, Badge, Button, Card, Notice, PageHeader, Spinner, Stat, StatGrid } from "@/components/ui";
import { CLUSTER, DEFAULT_RPC_URL, PM_AMM_PROGRAM_ID, RPC_URL, TEST_USDC_MINT } from "@/lib/config";
import { ASTRAEA_PROGRAM_ID } from "@/lib/program";
import { fetchMarkPrice, usePoll, useProgram } from "@/lib/hooks";
import { toMarketView, toRiskWindowView, type MarketView, type RiskWindowView } from "@/lib/accounts";
import { fmtDateMs, fmtDuration, fmtPrice } from "@/lib/format";
import { downloadText, stamp, toJson } from "@/lib/csv";
import { SETTINGS } from "@/lib/settings";

interface MarketHealth {
  market: MarketView;
  window: RiskWindowView | null;
  price: bigint | null;
  priceAge: bigint | null;
  source: string;
}

interface SystemState {
  slot: number;
  latencyMs: number;
  blockTime: number | null;
  version: string;
  programOk: boolean;
  pmAmmOk: boolean;
  mintOk: boolean | null;
  markets: MarketHealth[];
  now: bigint;
  fetchedAt: number;
}

type Level = "ok" | "warn" | "bad";

function ageLevel(age: bigint | null, okSecs: bigint, warnSecs: bigint): Level {
  if (age === null) return "bad";
  return age <= okSecs ? "ok" : age <= warnSecs ? "warn" : "bad";
}

function Dot({ level, children }: { level: Level; children: React.ReactNode }) {
  return <Badge tone={level === "ok" ? "pos" : level === "warn" ? "warn" : "neg"}>{children}</Badge>;
}

/** Host of an RPC URL (path and query may carry an API key, so they are never included). */
function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid URL)";
  }
}

/** Markdown summary of the deployment as seen from this browser, for bug reports. */
export function diagnosticReport(s: SystemState): string {
  const age = (x: bigint | null) => (x === null ? "never" : `${fmtDuration(x)} ago`);
  const lines = [
    "## Astraea diagnostic report",
    "",
    `- Generated: ${new Date(s.fetchedAt).toISOString()}`,
    `- Cluster: ${CLUSTER}`,
    `- RPC host: ${rpcHost(RPC_URL)} (${RPC_URL === DEFAULT_RPC_URL ? "default" : "custom"}), latency ${s.latencyMs} ms`,
    `- Slot: ${s.slot} · solana-core ${s.version}`,
    `- Clock vs chain: ${s.blockTime ? `${Math.round(s.fetchedAt / 1000 - s.blockTime)} s` : "unknown"}`,
    `- Astraea program ${ASTRAEA_PROGRAM_ID.toBase58()}: ${s.programOk ? "deployed" : "NOT FOUND"}`,
    `- pm-AMM program ${PM_AMM_PROGRAM_ID}: ${s.pmAmmOk ? "deployed" : "NOT FOUND"}`,
    `- Test USDC mint: ${TEST_USDC_MINT ? `${TEST_USDC_MINT} ${s.mintOk ? "exists" : "MISSING"}` : "not configured"}`,
    `- Settings: explorer ${SETTINGS.explorer}, theme ${SETTINGS.theme}, refresh ${SETTINGS.pollSpeed}, times ${SETTINGS.timeZone}, priority fee ${SETTINGS.priorityFeeMicroLamports} µlamports/CU, confirm trades ${SETTINGS.confirmTrades ? "on" : "off"}`,
    `- Browser: ${typeof navigator === "undefined" ? "?" : navigator.userAgent}`,
    "",
    "### Markets",
    "",
  ];
  if (s.markets.length === 0) lines.push("No Astraea markets found.");
  else {
    lines.push("| Market | Oracle | Price age | Last TWAP sample | Last add-on step | Last funding | Window | ADL |", "|---|---|---|---|---|---|---|---|");
    for (const h of s.markets) {
      const m = h.market;
      const w = h.window;
      const win = !w ? "none" : w.resolved ? `#${w.windowId} resolved ${w.outcomeYes ? "YES" : "NO"}` : w.endTs > s.now ? `#${w.windowId} ${fmtDuration(w.endTs - s.now)} left` : `#${w.windowId} ended, unresolved`;
      lines.push(
        `| ${m.symbol} | ${m.oracleMode} (${h.source}) | ${h.priceAge === null ? "no reading" : fmtDuration(h.priceAge)} | ${age(w && w.lastSampleTs > 0n ? s.now - w.lastSampleTs : null)} | ${age(m.lastAddonUpdateTs > 0n ? s.now - m.lastAddonUpdateTs : null)} | ${age(m.lastFundingTs > 0n ? s.now - m.lastFundingTs : null)} | ${win} | ${m.adlCount}${m.adlInProgress ? " (in progress)" : ""} |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

function CopyReport({ state }: { state: SystemState }) {
  const [done, setDone] = useState<string | null>(null);
  const copy = async () => {
    const text = diagnosticReport(state);
    try {
      await navigator.clipboard.writeText(text);
      setDone("Copied");
    } catch {
      downloadText(`astraea-diagnostics-${stamp()}.md`, text, "text/markdown");
      setDone("Downloaded");
    }
    setTimeout(() => setDone(null), 2_000);
  };
  return (
    <Button variant="ghost" onClick={() => void copy()} title="Markdown summary for a bug report (RPC host only, no secrets)">
      {done ?? "Copy diagnostic report"}
    </Button>
  );
}

export function SystemView() {
  const { program, connection } = useProgram();
  const q = usePoll<SystemState>(
    "system",
    async () => {
      const t0 = performance.now();
      const slot = await connection.getSlot("confirmed");
      const latencyMs = Math.round(performance.now() - t0);
      const [blockTime, version, accs, mkts] = await Promise.all([
        connection.getBlockTime(slot).catch(() => null),
        connection.getVersion().then((v) => v["solana-core"]).catch(() => "?"),
        connection.getMultipleAccountsInfo([ASTRAEA_PROGRAM_ID, new PublicKey(PM_AMM_PROGRAM_ID), ...(TEST_USDC_MINT ? [new PublicKey(TEST_USDC_MINT)] : [])], "confirmed"),
        program.account.market.all().catch(() => []),
      ]);
      const now = BigInt(blockTime ?? Math.floor(Date.now() / 1000));
      const markets = await Promise.all(
        mkts.map(async (m): Promise<MarketHealth> => {
          const market = toMarketView(m.publicKey, m.account);
          const [mark, rawWin] = await Promise.all([
            fetchMarkPrice(program, connection, market, MAX_PRICE_AGE),
            market.currentRiskWindow ? program.account.riskWindow.fetchNullable(market.currentRiskWindow).catch(() => null) : Promise.resolve(null),
          ]);
          return {
            market,
            window: rawWin && market.currentRiskWindow ? toRiskWindowView(market.currentRiskWindow, rawWin) : null,
            price: mark?.price ?? null,
            priceAge: mark ? now - mark.publishTs : null,
            source: mark?.source ?? "none",
          };
        }),
      );
      markets.sort((a, b) => a.market.symbol.localeCompare(b.market.symbol));
      return {
        slot,
        latencyMs,
        blockTime,
        version,
        programOk: !!accs[0]?.executable,
        pmAmmOk: !!accs[1]?.executable,
        mintOk: TEST_USDC_MINT ? !!accs[2] : null,
        markets,
        now,
        fetchedAt: Date.now(),
      };
    },
    10_000,
  );

  const s = q.data;
  const clockSkew = s?.blockTime ? Math.round(Date.now() / 1000 - s.blockTime) : null;

  return (
    <div className="stack">
      <PageHeader title="System status">
        Programs, RPC, oracle freshness and keeper activity, read directly from chain.
      </PageHeader>
      {q.error && <Notice tone="error">{q.error}</Notice>}
      {!s && !q.error && <Spinner label="Checking the deployment" />}
      {s && (
        <>
          <Card
            title="Network and programs"
            aside={
              <span className="row">
                <Button variant="ghost" onClick={() => void q.refresh()}>
                  Refresh
                </Button>
                <CopyReport state={s} />
                <Button variant="ghost" onClick={() => downloadText(`astraea-system-${stamp()}.json`, toJson({ ...s, rpc: rpcHost(RPC_URL) }), "application/json")}>
                  JSON
                </Button>
              </span>
            }
          >
            <StatGrid>
              <Stat label="RPC" value={<Dot level={s.latencyMs < 800 ? "ok" : s.latencyMs < 2_000 ? "warn" : "bad"}>{s.latencyMs} ms</Dot>} hint={RPC_URL === DEFAULT_RPC_URL ? "default endpoint" : "custom endpoint (Settings)"} />
              <Stat label="Slot" value={s.slot.toLocaleString()} hint={`solana-core ${s.version}`} />
              <Stat label="Clock vs chain" value={clockSkew === null ? "" : `${clockSkew >= 0 ? "+" : ""}${clockSkew} s`} hint="your clock minus the last block time" />
              <Stat label="Astraea program" value={<Dot level={s.programOk ? "ok" : "bad"}>{s.programOk ? "deployed" : "not found"}</Dot>} hint={<Address value={ASTRAEA_PROGRAM_ID} />} />
              <Stat label="pm-AMM program" value={<Dot level={s.pmAmmOk ? "ok" : "bad"}>{s.pmAmmOk ? "deployed" : "not found"}</Dot>} hint={<Address value={PM_AMM_PROGRAM_ID} />} />
              <Stat
                label="Test USDC mint"
                value={s.mintOk === null ? <Dot level="warn">not configured</Dot> : <Dot level={s.mintOk ? "ok" : "bad"}>{s.mintOk ? "exists" : "missing"}</Dot>}
                hint={TEST_USDC_MINT ? <Address value={TEST_USDC_MINT} /> : "run pnpm create-usdc"}
              />
            </StatGrid>
            <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
              Refresh speed setting: {SETTINGS.pollSpeed}. Updated {fmtDateMs(s.fetchedAt, true)}.
            </p>
          </Card>

          {s.markets.length === 0 && <Notice tone="warn">No Astraea markets found yet.</Notice>}
          {s.markets.map((h) => {
            const m = h.market;
            const sampleAge = h.window && h.window.lastSampleTs > 0n ? s.now - h.window.lastSampleTs : null;
            const addonAge = m.lastAddonUpdateTs > 0n ? s.now - m.lastAddonUpdateTs : null;
            const fundingAge = m.lastFundingTs > 0n ? s.now - m.lastFundingTs : null;
            const windowLeft = h.window ? h.window.endTs - s.now : null;
            const keeperLevel = ageLevel(sampleAge, MIN_SAMPLE_INTERVAL_SECS * 3n, MIN_SAMPLE_INTERVAL_SECS * 15n);
            return (
              <Card
                key={m.address.toBase58()}
                title={m.symbol}
                aside={
                  <span className="row">
                    <Badge>{m.oracleMode === "MOCK" ? "Spot feed" : "Pyth"}</Badge>
                    {m.adlInProgress && <Badge tone="neg">ADL in progress</Badge>}
                  </span>
                }
              >
                <StatGrid>
                  <Stat
                    label="Oracle price"
                    value={h.price ? fmtPrice(h.price, 2) : "none"}
                    hint={<Dot level={ageLevel(h.priceAge, MAX_PRICE_AGE, MAX_PRICE_AGE * 10n)}>{h.priceAge === null ? "no reading" : `${fmtDuration(h.priceAge)} old · ${h.source}`}</Dot>}
                  />
                  <Stat label="Keeper: last TWAP sample" value={sampleAge === null ? "never" : `${fmtDuration(sampleAge)} ago`} hint={<Dot level={keeperLevel}>{keeperLevel === "ok" ? "keeper active" : keeperLevel === "warn" ? "keeper slow" : "keeper idle?"}</Dot>} />
                  <Stat label="Last add-on step" value={addonAge === null ? "never" : `${fmtDuration(addonAge)} ago`} hint={`steps at most every ${fmtDuration(ADDON_STEP_SECS)}`} />
                  <Stat label="Last funding accrual" value={fundingAge === null ? "never" : `${fmtDuration(fundingAge)} ago`} hint="accrues on every trade" />
                  <Stat
                    label="Risk window"
                    value={h.window ? `#${h.window.windowId.toString()}` : "none"}
                    hint={
                      !h.window ? (
                        <Dot level="warn">no window open</Dot>
                      ) : h.window.resolved ? (
                        <Dot level="warn">resolved {h.window.outcomeYes ? "YES" : "NO"}, next not opened</Dot>
                      ) : windowLeft !== null && windowLeft > 0n ? (
                        <Dot level="ok">{fmtDuration(windowLeft)} left</Dot>
                      ) : (
                        <Dot level="warn">ended, waiting to resolve</Dot>
                      )
                    }
                  />
                  <Stat label="Market account" value={<Address value={m.address} />} hint={`${m.positionCount.toString()} open positions`} />
                </StatGrid>
              </Card>
            );
          })}
        </>
      )}
    </div>
  );
}
