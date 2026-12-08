"use client";
// Traction over time as seen from this browser: each /stats refresh adds one point (open interest
// notional, insurance, open positions, traders), kept on this device (last 500 points).
import { useEffect, useState } from "react";
import { Button, Card } from "@/components/ui";
import { Sparkline } from "@/components/Sparkline";
import { downloadText, stamp, toCsv } from "@/lib/csv";

export interface TractionPoint {
  t: number;
  oiNotional: number;
  insurance: number;
  openPositions: number;
  traders: number;
}
const KEY = "astraea.stats.history";
const MAX = 500;

function read(): TractionPoint[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((p) => p && typeof p.t === "number") : [];
  } catch {
    return [];
  }
}

export function StatsHistory({ point }: { point: TractionPoint | null }) {
  const [pts, setPts] = useState<TractionPoint[]>([]);
  useEffect(() => setPts(read()), []);
  useEffect(() => {
    if (!point) return;
    const cur = read();
    if (cur.length > 0 && cur[cur.length - 1]!.t === point.t) return;
    const next = [...cur, point].slice(-MAX);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
    setPts(next);
  }, [point]);

  const series: [string, (p: TractionPoint) => number, (v: number) => string][] = [
    ["Open interest (USDC notional)", (p) => p.oiNotional, (v) => v.toLocaleString("en-US", { maximumFractionDigits: 0 })],
    ["Insurance (USDC)", (p) => p.insurance, (v) => v.toLocaleString("en-US", { maximumFractionDigits: 2 })],
    ["Open positions", (p) => p.openPositions, (v) => v.toString()],
    ["Traders", (p) => p.traders, (v) => v.toString()],
  ];
  return (
    <Card
      title="Over time (this browser)"
      aside={
        <span className="row">
          <Button
            variant="ghost"
            disabled={pts.length === 0}
            onClick={() =>
              downloadText(
                `astraea-traction-history-${stamp()}.csv`,
                toCsv(["time_utc", "oi_notional_usdc", "insurance_usdc", "open_positions", "traders"], pts.map((p) => [new Date(p.t).toISOString(), p.oiNotional.toFixed(2), p.insurance.toFixed(2), p.openPositions, p.traders])),
              )
            }
          >
            CSV
          </Button>
          <Button
            variant="ghost"
            disabled={pts.length === 0}
            onClick={() => {
              localStorage.removeItem(KEY);
              setPts([]);
            }}
          >
            Clear
          </Button>
        </span>
      }
    >
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 16 }}>
        {series.map(([label, get, show]) => (
          <div key={label}>
            <div className="stat-label">{label}</div>
            <div className="num" style={{ fontSize: 18 }}>{pts.length ? show(get(pts[pts.length - 1]!)) : ""}</div>
            <Sparkline values={pts.map(get)} label={label} />
          </div>
        ))}
      </div>
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>
        {pts.length} point{pts.length === 1 ? "" : "s"}
        {pts.length > 0 ? ` since ${new Date(pts[0]!.t).toLocaleString()}` : ""}. One point per refresh while this page is open; no backend.
      </p>
    </Card>
  );
}
