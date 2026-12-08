"use client";
// /markets: every perp market in one sortable table (price, open interest and skew, funding,
// maintenance add-on, insurance, ADL count, ADL-risk odds), CSV export, and an <iframe> snippet for
// the /embed card. Rows open /trade for that market. Read-only.
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Card, CopyButton, Empty, Notice, PageHeader, Spinner } from "@/components/ui";
import { downloadText, stamp, toCsv } from "@/lib/csv";
import { fmtBps, fmtPrice, fmtProb, fmtScaled, fmtUsdc } from "@/lib/format";
import { usePoll, useProgram } from "@/lib/hooks";
import { POLL_MS } from "@/lib/config";
import { loadAllSummaries, ppmPct, type MarketSummary } from "./summary";
import styles from "./markets.module.css";

type SortKey = "symbol" | "price" | "oi" | "skew" | "funding" | "addon" | "insurance" | "adl" | "prob";

const COLUMNS: { key: SortKey; label: string; num?: boolean; title?: string }[] = [
  { key: "symbol", label: "Market" },
  { key: "price", label: "Mark", num: true },
  { key: "oi", label: "Open interest", num: true, title: "Long + short notional at the mark" },
  { key: "skew", label: "Skew", title: "Long share of open interest" },
  { key: "funding", label: "Funding /h · APR", num: true, title: "Positive = longs pay shorts" },
  { key: "addon", label: "Maintenance", num: true, title: "Base + ADL-risk add-on" },
  { key: "insurance", label: "Insurance", num: true },
  { key: "adl", label: "ADL events", num: true },
  { key: "prob", label: "ADL risk (window)", num: true, title: "pm-AMM implied probability that ADL triggers in the current window" },
];

const none = -1n << 200n; // sorts missing values last when descending
function sortValue(s: MarketSummary, k: SortKey): bigint | string {
  switch (k) {
    case "symbol":
      return s.market.symbol;
    case "price":
      return s.mark?.price ?? none;
    case "oi":
      return s.oiNotional;
    case "skew":
      return s.longShare1e6 ?? none;
    case "funding":
      return s.fundingPpmPerHour;
    case "addon":
      return s.market.mmEffectiveBps;
    case "insurance":
      return s.insurance ?? none;
    case "adl":
      return s.market.adlCount;
    case "prob":
      return s.probability1e6 ?? none;
  }
}

export function MarketsView() {
  const { program, connection } = useProgram();
  const q = usePoll("markets-summary", () => loadAllSummaries({ program, connection }), POLL_MS * 2);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "symbol", desc: false });

  const rows = useMemo(() => {
    const list = [...(q.data ?? [])];
    list.sort((a, b) => {
      const va = sortValue(a, sort.key);
      const vb = sortValue(b, sort.key);
      const c = va < vb ? -1 : va > vb ? 1 : 0;
      return sort.desc ? -c : c;
    });
    return list;
  }, [q.data, sort]);

  const toggle = (key: SortKey) => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "symbol" }));

  const exportCsv = () =>
    downloadText(
      `astraea-markets-${stamp()}.csv`,
      toCsv(
        [
          "symbol",
          "address",
          "mark_price_1e6",
          "mark_source",
          "oi_long_1e6",
          "oi_short_1e6",
          "oi_notional_1e6",
          "funding_ppm_per_hour",
          "funding_ppm_per_year",
          "mm_base_bps",
          "mm_addon_bps",
          "insurance_1e6",
          "adl_count",
          "adl_in_progress",
          "window_id",
          "adl_probability_1e6",
        ],
        rows.map((s) => [
          s.market.symbol,
          s.market.address.toBase58(),
          s.mark?.price,
          s.mark?.source,
          s.market.openInterestLong,
          s.market.openInterestShort,
          s.oiNotional,
          s.fundingPpmPerHour,
          s.fundingPpmPerYear,
          s.market.mmBaseBps,
          s.market.mmAddonBps,
          s.insurance,
          s.market.adlCount,
          s.market.adlInProgress,
          s.window?.windowId,
          s.probability1e6,
        ]),
      ),
    );

  return (
    <div className="stack">
      <PageHeader title="Markets">
        Every perp market, read from chain. Sort by any column; select a market to trade it.
      </PageHeader>
      {q.error && <Notice tone="error">{q.error}</Notice>}
      <Card
        title={q.data ? `${rows.length} market${rows.length === 1 ? "" : "s"}` : "Markets"}
        aside={
          <span className="row">
            <Button variant="ghost" onClick={() => void q.refresh()}>
              Refresh
            </Button>
            <Button variant="ghost" disabled={rows.length === 0} onClick={exportCsv}>
              Export CSV
            </Button>
          </span>
        }
      >
        {!q.data && !q.error && <Spinner label="Reading markets" />}
        {q.data && rows.length === 0 && <Empty>No Astraea markets yet.</Empty>}
        {rows.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  {COLUMNS.map((c) => (
                    <th key={c.key} className={c.num ? "num" : undefined} title={c.title} aria-sort={sort.key === c.key ? (sort.desc ? "descending" : "ascending") : "none"}>
                      <button type="button" className={styles.sortBtn} onClick={() => toggle(c.key)}>
                        {c.label}
                        {sort.key === c.key ? (sort.desc ? " ↓" : " ↑") : ""}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <MarketRow key={s.market.address.toBase58()} s={s} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <EmbedSnippet symbols={rows.map((r) => r.market.symbol)} />
    </div>
  );
}

function MarketRow({ s }: { s: MarketSummary }) {
  const m = s.market;
  const href = `/trade?market=${encodeURIComponent(m.symbol)}`;
  const longPct = s.longShare1e6 === null ? null : Number(s.longShare1e6) / 10_000;
  return (
    <tr>
      <td>
        <Link href={href} className={styles.symbol}>
          {m.symbol}
        </Link>{" "}
        {m.adlInProgress && <Badge tone="neg">ADL</Badge>}
        <div className="muted" style={{ fontSize: 12 }}>
          {m.adlRule === "QUEUE" ? "Queue" : "Pro-rata"} · {m.oracleMode === "MOCK" ? "spot feed" : "Pyth"}
        </div>
      </td>
      <td className="num">
        {s.mark ? fmtPrice(s.mark.price, 2) : ""}
        {s.mark?.stale && (
          <div>
            <Badge tone="warn">stale</Badge>
          </div>
        )}
      </td>
      <td className="num">
        {fmtUsdc(s.oiNotional, 0)}
        <div className="muted" style={{ fontSize: 12 }}>
          {fmtScaled(m.openInterestLong, 1_000_000n, 2)} L / {fmtScaled(m.openInterestShort, 1_000_000n, 2)} S
        </div>
      </td>
      <td>
        {longPct === null ? (
          <span className="muted">no OI</span>
        ) : (
          <>
            <span className="num" style={{ fontSize: 12 }}>
              {longPct.toFixed(1)}% long
            </span>
            <div className={styles.skew} role="img" aria-label={`${longPct.toFixed(1)}% long, ${(100 - longPct).toFixed(1)}% short`}>
              <div className={styles.skewLong} style={{ width: `${longPct}%` }} />
              <div className={styles.skewShort} style={{ width: `${100 - longPct}%` }} />
            </div>
          </>
        )}
      </td>
      <td className="num">
        {ppmPct(s.fundingPpmPerHour)}
        <div className="muted" style={{ fontSize: 12 }}>
          {ppmPct(s.fundingPpmPerYear, 2)} APR · {s.fundingPpmPerHour === 0n ? "balanced" : s.fundingPpmPerHour > 0n ? "longs pay" : "shorts pay"}
        </div>
      </td>
      <td className="num">
        {fmtBps(m.mmEffectiveBps)}
        <div className="muted" style={{ fontSize: 12 }}>
          {m.mmBaseBps.toString()} + {m.mmAddonBps.toString()} add-on
        </div>
      </td>
      <td className="num">{s.insurance === null ? "" : fmtUsdc(s.insurance)}</td>
      <td className="num">{m.adlCount.toString()}</td>
      <td className="num">
        {s.probability1e6 === null ? <span className="muted">{s.window ? "" : "no window"}</span> : fmtProb(s.probability1e6)}
        {s.window && (
          <div className="muted" style={{ fontSize: 12 }}>
            <Link href={`/risk?market=${encodeURIComponent(m.symbol)}`}>window #{s.window.windowId.toString()}</Link>
          </div>
        )}
      </td>
    </tr>
  );
}

function EmbedSnippet({ symbols }: { symbols: string[] }) {
  const [symbol, setSymbol] = useState<string>("");
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const sym = symbol || symbols[0] || "SOL-PERP";
  const src = `${origin}/embed/?market=${encodeURIComponent(sym)}`;
  const code = `<iframe src="${src}" width="360" height="220" style="border:0;border-radius:8px" title="Astraea ${sym} ADL risk" loading="lazy"></iframe>`;
  return (
    <Card title="Embed a live ADL-risk card" aside={<CopyButton text={code} label="Copy code" />}>
      <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
        Paste this into any page to show the live mark price, the odds that ADL triggers in the current window, and the ADL count.
      </p>
      {symbols.length > 1 && (
        <label className="row" style={{ fontSize: 13, marginBottom: 8 }}>
          Market{" "}
          <select className="input" value={sym} onChange={(e) => setSymbol(e.target.value)} style={{ maxWidth: 200 }}>
            {symbols.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      )}
      <textarea className={`input ${styles.snippet}`} readOnly value={code} onFocus={(e) => e.target.select()} aria-label="Embed code" />
      {origin && (
        <div style={{ marginTop: 12 }}>
          <iframe src={src} className={styles.preview} title={`Preview of the ${sym} embed`} loading="lazy" />
        </div>
      )}
    </Card>
  );
}
