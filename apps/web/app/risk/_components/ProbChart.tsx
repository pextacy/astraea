"use client";
// Implied ADL probability samples for one window, with the P0 threshold above which the risk
// add-on starts. Numbers are converted to floats only to place pixels; values shown are exact.
import { useMemo, useState, type PointerEvent } from "react";
import type { TwapSample } from "@astraea/core";
import { fmtProb, fmtTime } from "@/lib/format";
import styles from "../risk.module.css";

const W = 640;
const H = 180;
const PAD = { l: 44, r: 12, t: 12, b: 24 };

export function ProbChart({ samples, p0, startTs, endTs, now }: { samples: TwapSample[]; p0: bigint; startTs: bigint; endTs: bigint; now: bigint }) {
  const [hover, setHover] = useState<number | null>(null);

  const geo = useMemo(() => {
    const t0 = Number(startTs);
    const t1 = Number(now < endTs ? now : endTs) > t0 ? Number(now < endTs ? now : endTs) : t0 + 1;
    const maxProb = samples.reduce((m, s) => (s.prob > m ? s.prob : m), 0n);
    // y-range: at least 2*P0 so the threshold sits mid-chart, then grow with the data.
    const top = Number((maxProb * 12n) / 10n > p0 * 2n ? (maxProb * 12n) / 10n : p0 * 2n) || 1;
    const yMax = Math.min(top, 1_000_000);
    const x = (ts: bigint) => PAD.l + ((Number(ts) - t0) / (t1 - t0)) * (W - PAD.l - PAD.r);
    const y = (p: bigint) => PAD.t + (1 - Math.min(Number(p), yMax) / yMax) * (H - PAD.t - PAD.b);
    const pts = samples.map((s) => ({ x: x(s.ts), y: y(s.prob), s }));
    return { pts, y, yMax, x };
  }, [samples, p0, startTs, endTs, now]);

  if (samples.length === 0) {
    return <div className={styles.chartEmpty}>No probability samples yet. The keeper samples the pm-AMM price into this window about once a minute.</div>;
  }

  const ticks = [0, 0.5, 1].map((f) => BigInt(Math.round(geo.yMax * f)));
  const path = geo.pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const last = geo.pts[geo.pts.length - 1]!;
  const stepPath = `${path} L${(W - PAD.r).toFixed(1)},${last.y.toFixed(1)}`;
  const hp = hover != null ? geo.pts[hover] : null;

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestD = Infinity;
    geo.pts.forEach((p, i) => {
      const d = Math.abs(p.x - px);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best);
  };

  return (
    <div className={styles.chartWrap}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className={styles.chart}
        role="img"
        aria-label={`Implied ADL probability, ${samples.length} samples`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t.toString()}>
            <line x1={PAD.l} x2={W - PAD.r} y1={geo.y(t)} y2={geo.y(t)} className={styles.grid} />
            <text x={PAD.l - 6} y={geo.y(t) + 4} textAnchor="end" className={styles.axisLabel}>
              {fmtProb(t, t === 0n ? 0 : 1)}
            </text>
          </g>
        ))}
        <line x1={PAD.l} x2={W - PAD.r} y1={geo.y(p0)} y2={geo.y(p0)} className={styles.threshold} />
        <text x={W - PAD.r} y={geo.y(p0) - 4} textAnchor="end" className={styles.axisLabel}>
          P0 {fmtProb(p0, 1)} (add-on starts)
        </text>
        <path d={stepPath} className={styles.line} />
        <circle cx={last.x} cy={last.y} r={4} className={styles.dot} />
        {hp && (
          <g>
            <line x1={hp.x} x2={hp.x} y1={PAD.t} y2={H - PAD.b} className={styles.crosshair} />
            <circle cx={hp.x} cy={hp.y} r={5} className={styles.dot} />
          </g>
        )}
        <text x={PAD.l} y={H - 6} className={styles.axisLabel}>
          {fmtTime(startTs)}
        </text>
        <text x={W - PAD.r} y={H - 6} textAnchor="end" className={styles.axisLabel}>
          {now < endTs ? "now" : fmtTime(endTs)}
        </text>
      </svg>
      {hp && (
        <div className={styles.tooltip} style={{ left: `${(hp.x / W) * 100}%` }}>
          <strong>{fmtProb(hp.s.prob)}</strong>
          <span>{fmtTime(hp.s.ts)}</span>
        </div>
      )}
    </div>
  );
}
