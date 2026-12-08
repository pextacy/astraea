"use client";
// /portfolio: every position of one owner (connected wallet, or `?owner=` read-only) across all
// Astraea markets, with totals, live ADL rank, risk-market YES/NO holdings and exports.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useWallet } from "@solana/wallet-adapter-react";
import { liquidationDistanceBps } from "@astraea/core";
import { PublicKey } from "@solana/web3.js";
import { Address, Badge, Button, Card, Empty, Notice, PageHeader, SideTag, Spinner, Stat, StatGrid } from "@/components/ui";
import { fmtLeverage, fmtPrice, fmtScaled, fmtSigned, fmtSize, fmtUsdc } from "@/lib/format";
import { fetchMarkPrice, usePoll, useProgram } from "@/lib/hooks";
import { POLL_MS } from "@/lib/config";
import { toMarketView, toPositionView, toRiskWindowView, type MarketView, type PositionView } from "@/lib/accounts";
import { positionMetrics, sideLedger, type PositionMetrics } from "@/lib/metrics";
import { ata, pmAmmPdasForMarket } from "@/lib/pda";
import { readUrlParam, writeUrlParam } from "@/lib/prefs";
import { downloadText, stamp, toCsv, toJson } from "@/lib/csv";
import { useWatchlist } from "@/lib/watchlist";
import { EquityHistory } from "./EquityHistory";

/** Position account layout: discriminator(8) | market(32) | owner(32). */
const POS_MARKET_OFFSET = 8;
const POS_OWNER_OFFSET = 40;

interface Row {
  market: MarketView;
  position: PositionView;
  mark: bigint | null;
  markStale: boolean;
  metrics: PositionMetrics | null;
  /** 1-based ADL rank among profitable positions on its side, null when not exposed. */
  adlRank: number | null;
  adlOf: number;
}

interface Holding {
  symbol: string;
  windowId: bigint;
  yes: bigint;
  no: bigint;
  resolved: boolean;
  outcomeYes: boolean;
}

interface Portfolio {
  rows: Row[];
  holdings: Holding[];
  fetchedAt: number;
}

function tokenAmount(data: Uint8Array | undefined): bigint {
  if (!data || data.length < 72) return 0n;
  let v = 0n;
  for (let i = 71; i >= 64; i--) v = (v << 8n) | BigInt(data[i]!);
  return v;
}

function parseOwner(s: string | null): PublicKey | null {
  if (!s) return null;
  try {
    return new PublicKey(s.trim());
  } catch {
    return null;
  }
}

function healthText(m: PositionMetrics): string {
  if (m.maintenance === 0n) return "";
  const h = (m.equity * 100n) / m.maintenance;
  return `${(Number(h) / 100).toFixed(2)}x`;
}

export function PortfolioView() {
  const { program, connection } = useProgram();
  const { publicKey } = useWallet();
  const watch = useWatchlist();
  const [urlOwner, setUrlOwner] = useState<PublicKey | null>(null);
  const [lookup, setLookup] = useState("");
  const [lookupErr, setLookupErr] = useState<string | null>(null);

  useEffect(() => setUrlOwner(parseOwner(readUrlParam("owner"))), []);
  const owner = urlOwner ?? publicKey ?? null;
  const readOnly = !!urlOwner && !(publicKey && urlOwner.equals(publicKey));

  const q = usePoll<Portfolio>(
    owner ? `portfolio:${owner.toBase58()}` : null,
    async () => {
      const [mkts, mine] = await Promise.all([
        program.account.market.all(),
        program.account.position.all([{ memcmp: { offset: POS_OWNER_OFFSET, bytes: owner!.toBase58() } }]),
      ]);
      const markets = new Map(mkts.map((m) => [m.publicKey.toBase58(), toMarketView(m.publicKey, m.account)]));
      const positions = mine.map((p) => toPositionView(p.publicKey, p.account));
      const rows: Row[] = [];
      for (const pos of positions) {
        const market = markets.get(pos.market.toBase58());
        if (!market) continue;
        const mark = pos.size > 0n ? await fetchMarkPrice(program, connection, market) : null;
        let metrics: PositionMetrics | null = null;
        let adlRank: number | null = null;
        let adlOf = 0;
        if (mark && pos.size > 0n) {
          try {
            metrics = positionMetrics(pos, market, mark.price);
          } catch {
            metrics = null;
          }
          const all = await program.account.position.all([{ memcmp: { offset: POS_MARKET_OFFSET, bytes: market.address.toBase58() } }]);
          const book = sideLedger(
            all.map((p) => toPositionView(p.publicKey, p.account)),
            market,
            mark.price,
            pos.side,
          );
          adlOf = book.rows.length;
          adlRank = book.rows.find((r) => r.position.address.equals(pos.address))?.rank ?? null;
        }
        rows.push({ market, position: pos, mark: mark?.price ?? null, markStale: mark?.stale ?? false, metrics, adlRank, adlOf });
      }
      rows.sort((a, b) => (a.position.size === 0n ? 1 : 0) - (b.position.size === 0n ? 1 : 0) || a.market.symbol.localeCompare(b.market.symbol));

      // YES / NO tokens of each market's current risk window.
      const windows = [...markets.values()].filter((m) => m.currentRiskWindow);
      const winAccs = await Promise.all(windows.map((m) => program.account.riskWindow.fetchNullable(m.currentRiskWindow!)));
      const holdingsBase = windows.flatMap((m, i) => {
        const raw = winAccs[i];
        if (!raw) return [];
        const w = toRiskWindowView(m.currentRiskWindow!, raw);
        const pdas = pmAmmPdasForMarket(w.pmMarket);
        return [{ m, w, yesAta: ata(pdas.yesMint, owner!), noAta: ata(pdas.noMint, owner!) }];
      });
      const tokenInfos = holdingsBase.length
        ? await connection.getMultipleAccountsInfo(holdingsBase.flatMap((h) => [h.yesAta, h.noAta]), "confirmed")
        : [];
      const holdings: Holding[] = holdingsBase.map((h, i) => ({
        symbol: h.m.symbol,
        windowId: h.w.windowId,
        yes: tokenAmount(tokenInfos[2 * i]?.data),
        no: tokenAmount(tokenInfos[2 * i + 1]?.data),
        resolved: h.w.resolved,
        outcomeYes: h.w.outcomeYes,
      }));
      return { rows, holdings, fetchedAt: Date.now() };
    },
    POLL_MS * 2,
  );

  const open = useMemo(() => (q.data?.rows ?? []).filter((r) => r.position.size > 0n), [q.data]);
  const totals = useMemo(() => {
    let margin = 0n;
    let equity = 0n;
    let pnl = 0n;
    let funding = 0n;
    let notional = 0n;
    let realized = 0n;
    let adlTaken = 0n;
    let worst: { symbol: string; ratio: bigint } | null = null;
    for (const r of q.data?.rows ?? []) {
      realized += r.position.realizedPnl;
      adlTaken += r.position.adlTakenTotal;
      margin += r.position.margin;
      if (!r.metrics) continue;
      equity += r.metrics.equity;
      pnl += r.metrics.pnl;
      funding += r.metrics.funding;
      notional += r.metrics.notional;
      if (r.metrics.maintenance > 0n) {
        const ratio = (r.metrics.equity * 100n) / r.metrics.maintenance;
        if (!worst || ratio < worst.ratio) worst = { symbol: r.market.symbol, ratio };
      }
    }
    return { margin, equity, pnl, funding, notional, realized, adlTaken, worst, leverage: equity > 0n ? (notional * 1_000_000n) / equity : 0n };
  }, [q.data]);

  const exportCsv = () =>
    downloadText(
      `astraea-portfolio-${owner?.toBase58().slice(0, 8)}-${stamp()}.csv`,
      toCsv(
        ["market", "position", "side", "size_1e6", "entry_1e6", "mark_1e6", "margin_1e6", "upnl_1e6", "funding_owed_1e6", "equity_1e6", "maintenance_1e6", "liq_price_1e6", "adl_rank", "adl_candidates", "realized_pnl_1e6", "adl_taken_1e6"],
        (q.data?.rows ?? []).map((r) => [
          r.market.symbol,
          r.position.address.toBase58(),
          r.position.side,
          r.position.size,
          r.position.entryPrice,
          r.mark,
          r.position.margin,
          r.metrics?.pnl,
          r.metrics?.funding,
          r.metrics?.equity,
          r.metrics?.maintenance,
          r.metrics?.liquidationPrice,
          r.adlRank,
          r.adlOf,
          r.position.realizedPnl,
          r.position.adlTakenTotal,
        ]),
      ),
    );
  const exportJson = () =>
    downloadText(
      `astraea-portfolio-${owner?.toBase58().slice(0, 8)}-${stamp()}.json`,
      toJson({
        owner: owner?.toBase58(),
        fetchedAt: q.data ? new Date(q.data.fetchedAt).toISOString() : null,
        totals,
        positions: (q.data?.rows ?? []).map((r) => ({ ...r.position, symbol: r.market.symbol, mark: r.mark, metrics: r.metrics, adlRank: r.adlRank, adlCandidates: r.adlOf })),
        riskTokens: q.data?.holdings ?? [],
      }),
      "application/json",
    );

  const go = (s: string) => {
    const pk = parseOwner(s);
    if (!pk) return setLookupErr("Not a valid Solana address.");
    setLookupErr(null);
    setUrlOwner(pk);
    writeUrlParam("owner", pk.toBase58());
  };

  return (
    <div className="stack">
      <PageHeader title="Portfolio">
        Every Astraea position of one wallet, with live equity, health, liquidation price and where it stands in the ADL order.
      </PageHeader>

      <Card title="Whose portfolio">
        <div className="row">
          <input
            className="input-inline num"
            style={{ flex: "1 1 320px" }}
            placeholder={publicKey ? publicKey.toBase58() : "Any wallet address"}
            value={lookup}
            spellCheck={false}
            aria-label="Owner address"
            onChange={(e) => setLookup(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && go(lookup)}
          />
          <Button variant="ghost" onClick={() => go(lookup)}>
            Look up
          </Button>
          {urlOwner && (
            <Button
              variant="ghost"
              onClick={() => {
                setUrlOwner(null);
                writeUrlParam("owner", null);
              }}
            >
              {publicKey ? "Back to my wallet" : "Clear"}
            </Button>
          )}
          {owner && (
            <button type="button" className={watch.has(owner.toBase58()) ? "star-btn on" : "star-btn"} onClick={() => watch.toggle(owner.toBase58())} title="Watch this address">
              {watch.has(owner.toBase58()) ? "★ Watching" : "☆ Watch"}
            </button>
          )}
        </div>
        {lookupErr && <Notice tone="error">{lookupErr}</Notice>}
        {watch.list.length > 0 && (
          <div className="row" style={{ marginTop: 10, fontSize: 13 }}>
            <span className="muted">Watched:</span>
            {watch.list.map((a) => (
              <button key={a} type="button" className="chip-btn" onClick={() => go(a)} title={a}>
                {a.slice(0, 4)}…{a.slice(-4)}
              </button>
            ))}
          </div>
        )}
      </Card>

      {!owner && <Notice>Connect a wallet, or look up any address above (read-only).</Notice>}
      {owner && (
        <>
          {readOnly && <Notice>Read-only view of {owner.toBase58()}.</Notice>}
          {q.error && <Notice tone="error">{q.error}</Notice>}
          {!q.data && !q.error && <Spinner label="Reading positions" />}
          {q.data && (
            <>
              <Card
                title="Totals"
                aside={
                  <span className="row">
                    <Button variant="ghost" onClick={exportCsv} disabled={q.data.rows.length === 0}>
                      CSV
                    </Button>
                    <Button variant="ghost" onClick={exportJson}>
                      JSON
                    </Button>
                    <Button variant="ghost" onClick={() => window.print()} title="Print or save as PDF: a one-page statement of this portfolio">
                      Print statement
                    </Button>
                  </span>
                }
              >
                <StatGrid>
                  <Stat label="Open positions" value={open.length.toString()} hint={`${q.data.rows.length} position accounts`} />
                  <Stat label="Equity" value={fmtUsdc(totals.equity)} hint={`margin ${fmtUsdc(totals.margin)}`} />
                  <Stat label="Unrealised PnL" value={fmtSigned(totals.pnl)} tone={totals.pnl > 0n ? "pos" : totals.pnl < 0n ? "neg" : undefined} hint={`funding owed ${fmtSigned(totals.funding, 4)}`} />
                  <Stat label="Realised PnL" value={fmtSigned(totals.realized)} tone={totals.realized > 0n ? "pos" : totals.realized < 0n ? "neg" : undefined} hint={totals.adlTaken > 0n ? `ADL took ${fmtUsdc(totals.adlTaken)}` : "all markets"} />
                  <Stat label="Gross leverage" value={fmtLeverage(totals.leverage)} hint={`notional ${fmtUsdc(totals.notional)}`} />
                  <Stat
                    label="Weakest health"
                    value={totals.worst ? `${(Number(totals.worst.ratio) / 100).toFixed(2)}x` : ""}
                    hint={totals.worst ? `${totals.worst.symbol} · liquidation below 1.00x` : "no open position"}
                    tone={totals.worst && totals.worst.ratio < 120n ? "neg" : undefined}
                  />
                </StatGrid>
              </Card>

              <p className="print-only muted" style={{ fontSize: 12 }}>
                Astraea portfolio statement · {owner.toBase58()} · {new Date(q.data.fetchedAt).toISOString()} · test funds, not financial advice
              </p>
              <EquityHistory owner={owner.toBase58()} equity={totals.equity} pnl={totals.pnl} />
              <Card title="Positions">
                {q.data.rows.length === 0 ? (
                  <Empty>
                    No positions yet. <Link href="/trade">Open one on /trade</Link>.
                  </Empty>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Market</th>
                          <th>Side</th>
                          <th className="r">Size</th>
                          <th className="r">Entry</th>
                          <th className="r">Mark</th>
                          <th className="r">uPnL</th>
                          <th className="r">Equity</th>
                          <th className="r">Health</th>
                          <th className="r">Liq. price</th>
                          <th className="r" title="Price move from mark that liquidates the position">To liq.</th>
                          <th className="r">ADL rank</th>
                          <th>Account</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {q.data.rows.map((r) => {
                          const m = r.metrics;
                          const flat = r.position.size === 0n;
                          return (
                            <tr key={r.position.address.toBase58()} className={m?.liquidatable ? "hl" : undefined}>
                              <td>{r.market.symbol}</td>
                              <td>{flat ? <span className="muted">flat</span> : <SideTag side={r.position.side} />}</td>
                              <td className="r num">{flat ? "0" : fmtSize(r.position.size)}</td>
                              <td className="r num">{flat ? "" : fmtPrice(r.position.entryPrice, 2)}</td>
                              <td className="r num">
                                {r.mark ? fmtPrice(r.mark, 2) : ""}
                                {r.markStale && <span title="oracle older than 30 s"> ·stale</span>}
                              </td>
                              <td className={`r num ${m ? (m.pnl > 0n ? "pos" : m.pnl < 0n ? "neg" : "") : ""}`}>{m ? fmtSigned(m.pnl) : ""}</td>
                              <td className="r num">{m ? fmtUsdc(m.equity) : fmtUsdc(r.position.margin)}</td>
                              <td className="r num">{m ? (m.liquidatable ? <Badge tone="neg">liquidatable</Badge> : healthText(m)) : ""}</td>
                              <td className="r num">{m?.liquidationPrice ? fmtPrice(m.liquidationPrice, 2) : ""}</td>
                              <td className="r num">
                                {(() => {
                                  const d = m && r.mark ? liquidationDistanceBps(r.position.side, r.mark, m.liquidationPrice) : null;
                                  if (d === null) return "";
                                  if (d <= 0n) return <Badge tone="neg">past</Badge>;
                                  return <span className={d <= 500n ? "neg" : undefined}>{`${r.position.side === "LONG" ? "-" : "+"}${fmtScaled(d, 100n, 1)}%`}</span>;
                                })()}
                              </td>
                              <td className="r num">{r.adlRank ? `#${r.adlRank} of ${r.adlOf}` : flat ? "" : "not exposed"}</td>
                              <td>
                                <Address value={r.position.address} />
                              </td>
                              <td>
                                {!readOnly && <Link href={`/trade?market=${encodeURIComponent(r.market.symbol)}`}>{flat ? "Open" : "Manage"}</Link>}
                                {readOnly && <Link href={`/ledger?owner=${owner.toBase58()}`}>Ledger</Link>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
                  ADL rank counts only profitable positions on the same side (the ones ADL can touch); #1 is deleveraged first under Queue, and carries the largest weight
                  under pro-rata.
                </p>
              </Card>

              <Card title="ADL-risk tokens (current windows)">
                {q.data.holdings.every((h) => h.yes === 0n && h.no === 0n) ? (
                  <Empty>
                    No YES or NO tokens in the current windows. <Link href="/risk">Buy ADL insurance on /risk</Link>.
                  </Empty>
                ) : (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Market</th>
                        <th>Window</th>
                        <th className="r">YES</th>
                        <th className="r">NO</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {q.data.holdings.map((h) => (
                        <tr key={`${h.symbol}-${h.windowId}`}>
                          <td>{h.symbol}</td>
                          <td className="num">#{h.windowId.toString()}</td>
                          <td className="r num">{fmtSize(h.yes, 2)}</td>
                          <td className="r num">{fmtSize(h.no, 2)}</td>
                          <td>{h.resolved ? <Badge tone={h.outcomeYes ? "gold" : "default"}>resolved {h.outcomeYes ? "YES" : "NO"}</Badge> : <Badge>open</Badge>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>
              <p className="muted" style={{ fontSize: 12 }}>Updated {new Date(q.data.fetchedAt).toLocaleTimeString()}.</p>
            </>
          )}
        </>
      )}
    </div>
  );
}
