"use client";
// Equity history for one owner, recorded on this device while /portfolio is open (at most one point
// a minute, last 500 points per owner). Nothing is read from or written to the chain.
import { useEffect, useMemo, useState } from "react";
import { Button, Card } from "@/components/ui";
import { fmtSigned, fmtUsdc } from "@/lib/format";
import { downloadText, stamp, toCsv } from "@/lib/csv";

interface Point {
  t: number;
  equity: string;
  pnl: string;
}
const KEY = (owner: string) => `astraea.equityHistory.${owner}`;
const MAX_POINTS = 500;
const MIN_GAP_MS = 60_000;
/** Stored values go through BigInt() at render; anything else is dropped. */
const INT = /^-?\d+$/;

function read(owner: string): Point[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(owner)) ?? "[]");
    return Array.isArray(v) ? v.filter((p) => p && Number.isFinite(p.t) && INT.test(p.equity) && INT.test(p.pnl)) : [];
  } catch {
    return [];
  }
}

export function EquityHistory({ owner, equity, pnl }: { owner: string; equity: bigint; pnl: bigint }) {
  const [points, setPoints] = useState<Point[]>([]);
  useEffect(() => setPoints(read(owner)), [owner]);
  useEffect(() => {
    const cur = read(owner);
    const last = cur[cur.length - 1];
    if (last && Date.now() - last.t < MIN_GAP_MS) return;
    const next = [...cur, { t: Date.now(), equity: equity.toString(), pnl: pnl.toString() }].slice(-MAX_POINTS);
    try {
      localStorage.setItem(KEY(owner), JSON.stringify(next));
    } catch {
      /* storage blocked */
    }
    setPoints(next);
  }, [owner, equity, pnl]);

  const series = useMemo(() => points.map((p) => ({ t: p.t, e: Number(BigInt(p.equity)) / 1e6 })), [points]);
  const first = points[0];
  const last = points[points.length - 1];
  const change = first && last ? BigInt(last.equity) - BigInt(first.equity) : 0n;

  const W = 640;
  const H = 120;
  let path = "";
  if (series.length >= 2) {
    const t0 = series[0]!.t;
    const t1 = series[series.length - 1]!.t;
    const lo = Math.min(...series.map((s) => s.e));
    const hi = Math.max(...series.map((s) => s.e));
    const span = hi - lo || 1;
    path = series
      .map((s, i) => `${i === 0 ? "M" : "L"}${(((s.t - t0) / (t1 - t0 || 1)) * W).toFixed(1)},${(H - 8 - ((s.e - lo) / span) * (H - 16)).toFixed(1)}`)
      .join(" ");
  }

  const exportCsv = () =>
    downloadText(
      `astraea-equity-${owner.slice(0, 8)}-${stamp()}.csv`,
      toCsv(
        ["time_utc", "equity_usdc", "unrealised_pnl_usdc"],
        points.map((p) => [new Date(p.t).toISOString(), (Number(BigInt(p.equity)) / 1e6).toFixed(6), (Number(BigInt(p.pnl)) / 1e6).toFixed(6)]),
      ),
    );
  const clear = () => {
    localStorage.removeItem(KEY(owner));
    setPoints([]);
  };

  return (
    <Card
      title="Equity history (this device)"
      aside={
        <span className="row no-print">
          <Button variant="ghost" onClick={exportCsv} disabled={points.length === 0}>
            CSV
          </Button>
          <Button variant="ghost" onClick={clear} disabled={points.length === 0}>
            Clear
          </Button>
        </span>
      }
    >
      {series.length < 2 ? (
        <p className="muted" style={{ fontSize: 13 }}>
          Recording: one point a minute while this page is open. Come back later to see the curve.
        </p>
      ) : (
        <>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label="Equity over time" preserveAspectRatio="none">
            <path d={path} fill="none" stroke={change >= 0n ? "var(--pos, #3ecf8e)" : "var(--neg, #f0616d)"} strokeWidth={2} vectorEffect="non-scaling-stroke" />
          </svg>
          <p className="muted" style={{ fontSize: 13 }}>
            {points.length} points since {new Date(first!.t).toLocaleString()} · now {fmtUsdc(BigInt(last!.equity))} · change {fmtSigned(change)} USDC
          </p>
        </>
      )}
    </Card>
  );
}
