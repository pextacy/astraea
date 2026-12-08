"use client";
// /risk extras: implied probability as odds (decimal / "1 in N" / payout multiple), a browser alert
// when the implied probability crosses a chosen level, and the elapsed share of the window.
import { notify } from "@/lib/notify";
import { useEffect, useRef, useState } from "react";
import { parseDecimal } from "@/lib/format";
import { toast } from "@/lib/journal";

type OddsFormat = "decimal" | "oneIn" | "american";
const ODDS_KEY = "astraea.oddsFormat";

function oddsText(p1e6: bigint, f: OddsFormat): string {
  if (p1e6 <= 0n || p1e6 >= 1_000_000n) return "";
  const p = Number(p1e6) / 1_000_000; // display only
  if (f === "decimal") return `${(1 / p).toFixed(2)} decimal odds`;
  if (f === "oneIn") return `about 1 in ${(1 / p).toFixed(1)}`;
  const american = p >= 0.5 ? -Math.round((p / (1 - p)) * 100) : Math.round(((1 - p) / p) * 100);
  return `${american > 0 ? "+" : ""}${american} (American)`;
}

/** The YES price restated as odds, with a format switch remembered in this browser. */
export function OddsLine({ p1e6 }: { p1e6: bigint | null }) {
  const [f, setF] = useState<OddsFormat>("decimal");
  useEffect(() => {
    const v = window.localStorage.getItem(ODDS_KEY);
    if (v === "decimal" || v === "oneIn" || v === "american") setF(v);
  }, []);
  if (p1e6 == null) return null;
  const next: Record<OddsFormat, OddsFormat> = { decimal: "oneIn", oneIn: "american", american: "decimal" };
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginTop: 6 }}>
      <span className="num">{oddsText(p1e6, f)}</span>
      <button
        type="button"
        className="chip-btn"
        title="Switch odds format"
        onClick={() => {
          const n = next[f];
          setF(n);
          try {
            window.localStorage.setItem(ODDS_KEY, n);
          } catch {
            // ignore
          }
        }}
      >
        format
      </button>
      {p1e6 > 0n && p1e6 < 1_000_000n && <span className="muted">YES pays {(1_000_000 / Number(p1e6)).toFixed(1)}× its price if ADL triggers</span>}
    </div>
  );
}

/** Elapsed share of the window as a thin bar. */
export function WindowProgress({ startTs, endTs, now }: { startTs: bigint; endTs: bigint; now: bigint }) {
  const span = endTs - startTs;
  if (span <= 0n) return null;
  const done = now <= startTs ? 0 : now >= endTs ? 100 : Number(((now - startTs) * 1000n) / span) / 10;
  return (
    <div style={{ margin: "10px 0" }} aria-label={`Window ${done.toFixed(0)}% elapsed`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(done)}>
      <div style={{ height: 4, borderRadius: 2, background: "var(--surface-2)", overflow: "hidden" }}>
        <div style={{ width: `${done}%`, height: "100%", background: "var(--gold)" }} />
      </div>
      <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>
        {done.toFixed(0)}% of the window elapsed
      </div>
    </div>
  );
}

/**
 * Opt-in alert when the implied probability rises above a level (once per crossing; re-arms when it
 * falls back below). Toast always, browser notification when permitted. Only while this tab is open.
 */
export function ProbabilityAlert({ symbol, p1e6 }: { symbol: string; p1e6: bigint | null }) {
  const [levelStr, setLevelStr] = useState("5");
  const [on, setOn] = useState(false);
  const armed = useRef(true);
  const level = parseDecimal(levelStr); // percent, 1e6 scale
  const level1e6 = level === null ? null : level / 100n;

  useEffect(() => {
    if (!on || p1e6 == null || level1e6 === null) return;
    if (p1e6 >= level1e6 && armed.current) {
      armed.current = false;
      const title = `${symbol}: ADL probability above ${levelStr}%`;
      const body = `Implied ${(Number(p1e6) / 10_000).toFixed(2)}%. Consider your ADL rank and YES insurance.`;
      toast({ tone: "info", title, body });
      notify(`Astraea ${title}`, body);
    } else if (p1e6 < level1e6) {
      armed.current = true;
    }
  }, [on, p1e6, level1e6, symbol, levelStr]);

  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontSize: 13, marginTop: 10 }}>
      <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
        <input
          type="checkbox"
          checked={on}
          onChange={async (e) => {
            if (e.target.checked && "Notification" in window && Notification.permission === "default") await Notification.requestPermission();
            armed.current = true;
            setOn(e.target.checked);
          }}
        />
        Alert me when the implied probability is above
      </label>
      <input
        className="input-inline num"
        style={{ width: 70 }}
        inputMode="decimal"
        value={levelStr}
        aria-label="Alert level in percent"
        onChange={(e) => {
          armed.current = true;
          setLevelStr(e.target.value);
        }}
      />
      <span>%</span>
    </div>
  );
}

// ------------------------------------------------------------------ calibration and tab title

/** Forecast buckets for the reliability table (probability 1e6). */
const BUCKETS: readonly [bigint, bigint, string][] = [
  [0n, 50_000n, "0 to 5%"],
  [50_000n, 100_000n, "5 to 10%"],
  [100_000n, 200_000n, "10 to 20%"],
  [200_000n, 400_000n, "20 to 40%"],
  [400_000n, 1_000_001n, "40 to 100%"],
];

/**
 * Reliability table: resolved windows grouped by their final TWAP forecast, with how often ADL
 * actually happened in each group. A well-calibrated market has the two columns close.
 */
export function CalibrationTable({ forecasts, className }: { forecasts: { p1e6: bigint; yes: boolean }[]; className?: string }) {
  if (forecasts.length === 0) return null;
  const rows = BUCKETS.map(([lo, hi, label]) => {
    const inB = forecasts.filter((f) => f.p1e6 >= lo && f.p1e6 < hi);
    const avg = inB.length ? inB.reduce((a, f) => a + Number(f.p1e6), 0) / inB.length / 1e4 : null;
    const hit = inB.length ? (inB.filter((f) => f.yes).length / inB.length) * 100 : null;
    return { label, n: inB.length, avg, hit };
  }).filter((r) => r.n > 0);
  return (
    <details style={{ margin: "10px 0" }}>
      <summary style={{ cursor: "pointer", fontSize: 13 }}>Calibration: forecast vs what happened ({forecasts.length} resolved windows)</summary>
      <table className={className} style={{ marginTop: 8 }}>
        <thead>
          <tr>
            <th>Final TWAP</th>
            <th>Windows</th>
            <th>Avg forecast</th>
            <th>ADL happened</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td className="num">{r.n}</td>
              <td className="num">{r.avg === null ? "" : `${r.avg.toFixed(1)}%`}</td>
              <td className="num">{r.hit === null ? "" : `${r.hit.toFixed(0)}%`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** Puts the implied probability and the time left in the browser tab title while /risk is open. */
export function useRiskTitle(symbol: string, p1e6: bigint | null, endTs: bigint | null, now: bigint) {
  const original = useRef<string | null>(null);
  useEffect(() => {
    if (original.current === null) original.current = document.title;
    return () => {
      if (original.current !== null) document.title = original.current;
    };
  }, []);
  useEffect(() => {
    if (p1e6 === null || endTs === null) return;
    const left = endTs - now;
    const h = left > 0n ? left / 3_600n : 0n;
    const m = left > 0n ? (left % 3_600n) / 60n : 0n;
    const pct = (Number(p1e6) / 1e4).toFixed(p1e6 < 100_000n ? 2 : 1);
    document.title = `${pct}% ADL · ${left > 0n ? `${h}h ${m.toString().padStart(2, "0")}m left` : "ended"} · ${symbol}`;
  }, [symbol, p1e6, endTs, now]);
}
