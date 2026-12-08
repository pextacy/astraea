"use client";
// Where a highlighted position has stood in the ADL order over recent ledger refreshes (kept in this
// tab only): "#3 → #2 → #1" plus a direction hint. Rank 1 is deleveraged first.
import { useEffect, useRef, useState } from "react";
import { Sparkline } from "@/components/Sparkline";

const MAX = 120;
/** Per-position trail, shared across re-renders of the ledger in this tab. */
const trails = new Map<string, { rank: number; of: number; t: number }[]>();

export function RankTrail({ positionKey, rank, of }: { positionKey: string; rank: number; of: number }) {
  const [, force] = useState(0);
  const last = useRef<string | null>(null);
  useEffect(() => {
    const sig = `${rank}/${of}`;
    const arr = trails.get(positionKey) ?? [];
    const prev = arr[arr.length - 1];
    if (!prev || prev.rank !== rank || prev.of !== of || Date.now() - prev.t > 60_000 || last.current === null) {
      arr.push({ rank, of, t: Date.now() });
      if (arr.length > MAX) arr.splice(0, arr.length - MAX);
      trails.set(positionKey, arr);
      last.current = sig;
      force((x) => x + 1);
    }
  }, [positionKey, rank, of]);

  const arr = trails.get(positionKey) ?? [];
  if (arr.length < 2) return null;
  const first = arr[0]!.rank;
  const moved = rank - first;
  // Invert so "up" on the line means closer to the front of the queue (more exposed).
  const values = arr.map((p) => -p.rank);
  const changes = arr.filter((p, i) => i === 0 || p.rank !== arr[i - 1]!.rank).slice(-5).map((p) => `#${p.rank}`);
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, marginLeft: 8 }}>
      <span style={{ width: 90, display: "inline-block" }}>
        <Sparkline values={values} width={90} height={22} label="ADL rank over recent refreshes" stroke={moved < 0 ? "var(--neg)" : moved > 0 ? "var(--pos)" : undefined} />
      </span>
      <span style={{ fontSize: 12, opacity: 0.8 }}>
        {changes.join(" → ")}
        {moved < 0 ? " (moving to the front)" : moved > 0 ? " (moving back)" : " (steady)"}
      </span>
    </span>
  );
}
