"use client";
// More /trade panels: session mark-price sparkline, client-side price alerts, a price-move scenario
// table for the open position, break-even price, a copyable position summary and the trade
// confirmation dialog.
import { notify } from "@/lib/notify";
import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SCENARIO_MOVES_BPS, breakEvenPrice, priceScenarios, type Side } from "@astraea/core";
import { Badge, Button, Card, Field } from "@/components/ui";
import { fmtScaled, parseDecimal } from "@/lib/format";
import { toast } from "@/lib/journal";
import { copyText } from "@/lib/prefs";

const MAX_POINTS = 240;

const usd = (x: bigint, d = 2) => `$${fmtScaled(x, 1_000_000n, d)}`;
const signed = (x: bigint) => (x > 0n ? `+${fmtScaled(x, 1_000_000n, 2)}` : fmtScaled(x, 1_000_000n, 2));

// ------------------------------------------------------------------ sparkline

/** Mark price observed in this tab (one point per distinct poll), drawn as a line. */
export function MarkSparkline({ symbol, mark, decimals }: { symbol: string; mark: bigint; decimals: number }) {
  const [pts, setPts] = useState<{ t: number; p: bigint }[]>([]);
  useEffect(() => setPts([]), [symbol]);
  useEffect(() => {
    if (mark <= 0n) return;
    setPts((xs) => (xs.length > 0 && xs[xs.length - 1]!.p === mark && Date.now() - xs[xs.length - 1]!.t < 15_000 ? xs : [...xs.slice(-(MAX_POINTS - 1)), { t: Date.now(), p: mark }]));
  }, [mark]);

  const geo = useMemo(() => {
    if (pts.length < 2) return null;
    let lo = pts[0]!.p;
    let hi = pts[0]!.p;
    for (const x of pts) {
      if (x.p < lo) lo = x.p;
      if (x.p > hi) hi = x.p;
    }
    const span = hi - lo === 0n ? 1n : hi - lo;
    const t0 = pts[0]!.t;
    const dt = Math.max(pts[pts.length - 1]!.t - t0, 1);
    const line = pts.map((x) => `${(((x.t - t0) / dt) * 300).toFixed(1)},${(52 - (Number(((x.p - lo) * 10_000n) / span) / 10_000) * 48).toFixed(1)}`).join(" ");
    const first = pts[0]!.p;
    const last = pts[pts.length - 1]!.p;
    return { line, lo, hi, change: first > 0n ? ((last - first) * 1_000_000n) / first : 0n, up: last >= first, minutes: Math.round(dt / 60_000) };
  }, [pts]);

  return (
    <Card title="Mark price, this session" aside={geo ? <span className={geo.up ? "pos num" : "neg num"}>{`${geo.change >= 0n ? "+" : ""}${fmtScaled(geo.change * 100n, 1_000_000n, 3)}%`}</span> : null}>
      {geo ? (
        <>
          <svg viewBox="0 0 300 56" preserveAspectRatio="none" className="spark" role="img" aria-label={`${symbol} mark price since this page opened`}>
            <polyline fill="none" stroke={geo.up ? "var(--pos)" : "var(--neg)"} strokeWidth={1.6} points={geo.line} vectorEffect="non-scaling-stroke" />
          </svg>
          <div className="row muted" style={{ fontSize: 12, justifyContent: "space-between" }}>
            <span>
              low {usd(geo.lo, decimals)} · high {usd(geo.hi, decimals)}
            </span>
            <span>
              {pts.length} readings over {geo.minutes} min
            </span>
          </div>
        </>
      ) : (
        <p className="muted" style={{ fontSize: 13 }}>
          Collecting prices… the line starts after the second oracle reading.
        </p>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ price alerts

interface PriceAlert {
  id: string;
  symbol: string;
  dir: "above" | "below";
  price: string; // 1e6 as decimal string (JSON friendly)
}

const ALERT_KEY = "astraea.priceAlerts";

function loadAlerts(): PriceAlert[] {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(ALERT_KEY) ?? "[]");
    return Array.isArray(v) ? (v as PriceAlert[]).filter((a) => a && typeof a.price === "string" && /^\d+$/.test(a.price)) : [];
  } catch {
    return [];
  }
}

function saveAlerts(a: PriceAlert[]): void {
  try {
    window.localStorage.setItem(ALERT_KEY, JSON.stringify(a));
  } catch {
    // storage unavailable
  }
}

/**
 * Client-side price alerts: notify once when the mark crosses a level, then remove the alert.
 * They live in this browser and only fire while an Astraea tab is open (not an on-chain order).
 */
export function PriceAlerts({ symbol, mark, decimals }: { symbol: string; mark: bigint; decimals: number }) {
  const [alerts, setAlerts] = useState<PriceAlert[]>([]);
  const [priceStr, setPriceStr] = useState("");
  const [dir, setDir] = useState<"above" | "below">("above");
  const loaded = useRef(false);

  useEffect(() => {
    setAlerts(loadAlerts());
    loaded.current = true;
  }, []);
  useEffect(() => {
    if (loaded.current) saveAlerts(alerts);
  }, [alerts]);

  useEffect(() => {
    if (mark <= 0n) return;
    const hit = alerts.filter((a) => a.symbol === symbol && (a.dir === "above" ? mark >= BigInt(a.price) : mark <= BigInt(a.price)));
    if (hit.length === 0) return;
    for (const a of hit) {
      const title = `${symbol} is ${a.dir} ${usd(BigInt(a.price), decimals)}`;
      toast({ tone: "info", title, body: `Mark ${usd(mark, decimals)}` });
      notify(`Astraea: ${title}`, `Mark ${usd(mark, decimals)}`);
    }
    setAlerts((xs) => xs.filter((x) => !hit.some((h) => h.id === x.id)));
  }, [mark, symbol, alerts, decimals]);

  const price = parseDecimal(priceStr);
  const mine = alerts.filter((a) => a.symbol === symbol);
  const add = async () => {
    if (price === null || price <= 0n) return;
    if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
    setAlerts((xs) => [...xs, { id: `${Date.now()}`, symbol, dir, price: price.toString() }]);
    setPriceStr("");
  };

  return (
    <Card title="Price alerts" aside={<Badge>this browser</Badge>}>
      <div className="row">
        <select className="input-inline" value={dir} onChange={(e) => setDir(e.target.value as "above" | "below")} aria-label="Direction">
          <option value="above">Above</option>
          <option value="below">Below</option>
        </select>
        <div style={{ flex: "1 1 120px" }}>
          <Field label="" aria-label="Alert price" inputMode="decimal" placeholder={mark > 0n ? fmtScaled(mark, 1_000_000n, decimals, false) : "price"} value={priceStr} onChange={(e) => setPriceStr(e.target.value)} />
        </div>
        <Button variant="ghost" disabled={price === null || price <= 0n} onClick={() => void add()}>
          Add
        </Button>
      </div>
      {mine.length > 0 && (
        <ul style={{ listStyle: "none", padding: 0, margin: "10px 0 0", fontSize: 13 }}>
          {mine.map((a) => (
            <li key={a.id} className="row" style={{ justifyContent: "space-between" }}>
              <span className="num">
                {a.dir} {usd(BigInt(a.price), decimals)}
              </span>
              <button type="button" className="star-btn" aria-label="Remove alert" onClick={() => setAlerts((xs) => xs.filter((x) => x.id !== a.id))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Fires once while any Astraea tab is open. This is a reminder, not a stop order.</p>
    </Card>
  );
}

// ------------------------------------------------------------------ scenarios + break-even

export interface ScenarioInput {
  side: Side;
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
  funding: bigint;
  mmBps: bigint;
  takerFeeBps: bigint;
  mark: bigint;
}

/** Break-even exit price (covers funding owed and the closing fee), or null. */
export function breakEven(i: ScenarioInput): bigint | null {
  try {
    return breakEvenPrice(i.side, i.size, i.entryPrice, i.funding, i.takerFeeBps);
  } catch {
    return null;
  }
}

/** What the position looks like if the price moves -20% .. +20% from mark. */
export function ScenarioCard({ input, decimals }: { input: ScenarioInput; decimals: number }) {
  const rows = useMemo(() => {
    try {
      return priceScenarios(input.side, input.size, input.entryPrice, input.margin, input.funding, input.mmBps, input.mark, DEFAULT_SCENARIO_MOVES_BPS);
    } catch {
      return [];
    }
  }, [input]);
  if (rows.length === 0) return null;
  return (
    <Card title="If the price moves">
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Move</th>
              <th className="r">Price</th>
              <th className="r">PnL</th>
              <th className="r">Equity</th>
              <th className="r">Health</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.moveBps.toString()} className={r.moveBps === 0n ? "hl" : undefined}>
                <td className="num">{r.moveBps === 0n ? "now" : `${r.moveBps > 0n ? "+" : ""}${Number(r.moveBps) / 100}%`}</td>
                <td className="r num">{usd(r.price, decimals)}</td>
                <td className={`r num ${r.pnl > 0n ? "pos" : r.pnl < 0n ? "neg" : ""}`}>{signed(r.pnl)}</td>
                <td className="r num">{fmtScaled(r.equity, 1_000_000n, 2)}</td>
                <td className="r num">{r.liquidatable ? <Badge tone="neg">liquidated</Badge> : r.healthBps === null ? "" : `${(Number(r.healthBps) / 10_000).toFixed(2)}x`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>At today&apos;s maintenance rate, funding held constant, before the closing fee.</p>
    </Card>
  );
}

/** Copy a plain-text summary of the position (for chat or notes). */
export function CopySummary({ text }: { text: string }) {
  return (
    <button
      type="button"
      className="chip-btn"
      title="Copy a text summary of this position"
      onClick={async () => toast(await copyText(text) ? { tone: "ok", title: "Position summary copied" } : { tone: "error", title: "Clipboard not available" })}
    >
      Copy summary
    </button>
  );
}

// ------------------------------------------------------------------ confirmation dialog

export interface PendingTrade {
  title: string;
  rows: [string, string][];
  warn: string | null;
  go: () => void;
}

export function ConfirmTrade({ pending, onClose }: { pending: PendingTrade | null; onClose: () => void }) {
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (pending) setTimeout(() => okRef.current?.focus(), 0);
  }, [pending]);
  if (!pending) return null;
  return (
    <div className="overlay" onClick={onClose}>
      <div className="palette" role="alertdialog" aria-modal="true" aria-label={pending.title} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-body">
          <h2 className="card-title">{pending.title}</h2>
          <dl className="kv">
            {pending.rows.map(([k, v]) => (
              <div key={k} className="kv-row">
                <dt>{k}</dt>
                <dd className="num">{v}</dd>
              </div>
            ))}
          </dl>
          {pending.warn && <div className="notice notice-warn">{pending.warn}</div>}
          <div className="dialog-actions">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <button
              ref={okRef}
              type="button"
              className="btn btn-primary"
              onClick={() => {
                onClose();
                pending.go();
              }}
            >
              Confirm and sign
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
