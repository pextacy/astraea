"use client";

import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { PositionState, ReplayRule, ReplayTraceResult } from "@astraea/core";
import { REPLAY_RULES } from "@astraea/core";
import { RULE_META, fmtPrice, fmtProb, fmtSecs, fmtUsd, fmtUsdCompact, niceTicks, shortKey, toPx } from "./format";
import styles from "./replay.module.css";

// ---------------------------------------------------------------------------------------------
// Tooltip plumbing
// ---------------------------------------------------------------------------------------------

interface Tip {
  x: number;
  y: number;
  content: ReactNode;
}

function useTip() {
  const ref = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  const show = (e: MouseEvent, content: ReactNode) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    setTip({ x: e.clientX - r.left, y: e.clientY - r.top, content });
  };
  const hide = () => setTip(null);
  const node = tip ? (
    <div
      className={styles.tooltip}
      style={{
        left: tip.x,
        top: tip.y,
        transform: `translate(${tip.x > (ref.current?.clientWidth ?? 0) / 2 ? "calc(-100% - 12px)" : "12px"}, -50%)`,
      }}
      role="status"
    >
      {tip.content}
    </div>
  ) : null;
  return { ref, show, hide, node, active: tip };
}

/** Bar path with 4px rounded data-end, square at the baseline. */
function barUp(x: number, yTop: number, w: number, yBase: number): string {
  const h = yBase - yTop;
  if (h <= 0) return "";
  const r = Math.min(4, w / 2, h);
  return `M${x},${yBase}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${yBase}Z`;
}

function barRight(xBase: number, y: number, w: number, h: number, rounded: boolean): string {
  if (w <= 0) return "";
  const r = rounded ? Math.min(4, h / 2, w) : 0;
  const xe = xBase + w;
  return `M${xBase},${y}H${xe - r}Q${xe},${y} ${xe},${y + r}V${y + h - r}Q${xe},${y + h} ${xe - r},${y + h}H${xBase}Z`;
}

export function Legend({ rules = REPLAY_RULES }: { rules?: readonly ReplayRule[] }) {
  return (
    <ul className={styles.legend} aria-label="Legend">
      {rules.map((r) => (
        <li key={r}>
          <span className={styles.swatch} style={{ background: RULE_META[r].color }} aria-hidden />
          {RULE_META[r].short}
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------------
// Headline: shortfall vs what each rule took
// ---------------------------------------------------------------------------------------------

export function CoverageChart({ trace }: { trace: ReplayTraceResult }) {
  const tip = useTip();
  const rows = REPLAY_RULES.map((rule) => ({ rule, r: trace.perRule[rule].result }));
  let max = 0n;
  for (const { r } of rows) {
    if (r.shortfall > max) max = r.shortfall;
    if (r.totalTaken + r.socialized > max) max = r.totalTaken + r.socialized;
  }
  const ticks = niceTicks(max, 4);
  const axisMax = ticks[ticks.length - 1]! > 0n ? ticks[ticks.length - 1]! : 1n;
  const W = 760;
  const left = 132;
  const right = 24;
  const plotW = W - left - right;
  const rowH = 26;
  const rowGap = 18;
  const top = 8;
  const H = top + rows.length * (rowH + rowGap) + 24;

  return (
    <div className={styles.chartWrap} ref={tip.ref} onMouseLeave={tip.hide}>
      <svg viewBox={`0 0 ${W} ${H}`} className={styles.svg} role="img" aria-label="Shortfall versus profit taken by each rule">
        <defs>
          <pattern id="hatch-over" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="6" height="6" fill="var(--danger)" opacity="0.25" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--danger)" strokeWidth="2.5" />
          </pattern>
          <pattern id="hatch-soc" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--muted)" strokeWidth="1.5" />
          </pattern>
        </defs>
        {ticks.map((t) => {
          const x = left + toPx(t, axisMax, plotW);
          return (
            <g key={t.toString()}>
              <line x1={x} x2={x} y1={top - 4} y2={H - 20} className={styles.grid} />
              <text x={x} y={H - 6} className={styles.tick} textAnchor="middle">
                {fmtUsdCompact(t)}
              </text>
            </g>
          );
        })}
        {rows.map(({ rule, r }, i) => {
          const y = top + i * (rowH + rowGap);
          const covered = r.totalTaken - r.overshoot;
          const wCov = toPx(covered, axisMax, plotW);
          const wOver = toPx(r.overshoot, axisMax, plotW);
          const wSoc = toPx(r.socialized, axisMax, plotW);
          const xSf = left + toPx(r.shortfall, axisMax, plotW);
          const gap = wCov > 0 && wOver > 0 ? 2 : 0;
          const content = (
            <>
              <strong>{RULE_META[rule].label}</strong>
              <div>Shortfall: {fmtUsd(r.shortfall)} USDC</div>
              <div>Taken from winners: {fmtUsd(r.totalTaken)} USDC</div>
              <div>Overshoot: {fmtUsd(r.overshoot)} USDC</div>
              <div>Socialized: {fmtUsd(r.socialized)} USDC</div>
            </>
          );
          return (
            <g key={rule} onMouseMove={(e) => tip.show(e, content)}>
              <rect x={0} y={y - rowGap / 2} width={W} height={rowH + rowGap} fill="transparent" />
              <text x={left - 10} y={y + rowH / 2 + 4} className={styles.rowLabel} textAnchor="end">
                {RULE_META[rule].short}
              </text>
              {wCov > 0 && (
                <path d={barRight(left, y, wCov, rowH, wOver === 0 && wSoc === 0)} fill={RULE_META[rule].color} />
              )}
              {wOver > 0 && (
                <path d={barRight(left + wCov + gap, y, Math.max(wOver - gap, 1), rowH, wSoc === 0)} fill="url(#hatch-over)" />
              )}
              {wSoc > 0 && (
                <path
                  d={barRight(left + wCov + wOver + (wCov + wOver > 0 ? 2 : 0), y + 1, Math.max(wSoc - 2, 1), rowH - 2, true)}
                  fill="url(#hatch-soc)"
                  stroke="var(--muted)"
                  strokeDasharray="3 2"
                />
              )}
              {r.shortfall > 0n && (
                <line x1={xSf} x2={xSf} y1={y - 5} y2={y + rowH + 5} className={styles.sfMarker} />
              )}
              {r.shortfall === 0n && (
                <text x={left + 6} y={y + rowH / 2 + 4} className={styles.inlineNote}>
                  no shortfall: ADL never triggered
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <ul className={styles.legend} aria-label="Legend">
        <li>
          <span className={styles.swatch} style={{ background: "var(--fg)" }} aria-hidden />
          Covered shortfall (rule color)
        </li>
        <li>
          <span className={`${styles.swatch} ${styles.swatchOver}`} aria-hidden />
          Overshoot (profit closed beyond need)
        </li>
        <li>
          <span className={`${styles.swatch} ${styles.swatchSoc}`} aria-hidden />
          Socialized (winners could not cover)
        </li>
        <li>
          <span className={styles.markerSwatch} aria-hidden />
          Shortfall
        </li>
      </ul>
      {tip.node}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Side-by-side: taken per position across rules
// ---------------------------------------------------------------------------------------------

export function TakenByPositionChart({ trace, positions }: { trace: ReplayTraceResult; positions: PositionState[] }) {
  const tip = useTip();
  const cols = positions
    .map((p, idx) => ({
      p,
      idx,
      takes: REPLAY_RULES.map((rule) => trace.perRule[rule].result.takenByPosition[idx]?.take ?? 0n),
    }))
    .filter((c) => c.takes.some((t) => t > 0n));

  if (cols.length === 0) {
    return <p className={styles.empty}>No rule triggered ADL on this path: no profit was taken from any position.</p>;
  }

  let max = 0n;
  for (const c of cols) for (const t of c.takes) if (t > max) max = t;
  const ticks = niceTicks(max, 4);
  const axisMax = ticks[ticks.length - 1]! > 0n ? ticks[ticks.length - 1]! : 1n;

  const left = 56;
  const right = 12;
  const top = 12;
  const bottom = 46;
  const groupW = 128;
  const W = Math.max(640, left + right + cols.length * groupW);
  const H = 300;
  const plotH = H - top - bottom;
  const plotW = W - left - right;
  const colW = plotW / cols.length;
  const barGap = 2;
  const barW = Math.min(22, (colW * 0.72 - barGap * 3) / 4);
  const yBase = top + plotH;

  return (
    <div className={styles.chartWrap} ref={tip.ref} onMouseLeave={tip.hide}>
      <Legend />
      <div className={styles.scrollX}>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className={styles.svg}
          style={{ minWidth: Math.min(W, 560) }}
          role="img"
          aria-label="Profit taken per position under each ADL rule"
        >
          {ticks.map((t) => {
            const y = yBase - toPx(t, axisMax, plotH);
            return (
              <g key={t.toString()}>
                <line x1={left} x2={W - right} y1={y} y2={y} className={t === 0n ? styles.baseline : styles.grid} />
                <text x={left - 8} y={y + 4} className={styles.tick} textAnchor="end">
                  {fmtUsdCompact(t)}
                </text>
              </g>
            );
          })}
          {cols.map((c, ci) => {
            const cx = left + colW * ci + colW / 2;
            const groupInner = barW * 4 + barGap * 3;
            const x0 = cx - groupInner / 2;
            return (
              <g key={c.p.key}>
                {c.takes.map((take, ri) => {
                  const rule = REPLAY_RULES[ri]!;
                  const x = x0 + ri * (barW + barGap);
                  const h = toPx(take, axisMax, plotH);
                  const r = trace.perRule[rule].result;
                  const pnlNote = (
                    <>
                      <strong>
                        #{c.idx + 1} {c.p.side} {shortKey(c.p.key)}
                      </strong>
                      <div>
                        {RULE_META[rule].short}: {fmtUsd(take)} USDC taken
                      </div>
                      {r.liquidated.includes(c.p.key) && <div>Also liquidated later on this path</div>}
                    </>
                  );
                  return (
                    <g key={rule} onMouseMove={(e) => tip.show(e, pnlNote)}>
                      <rect x={x - barGap / 2} y={top} width={barW + barGap} height={plotH} fill="transparent" />
                      {take > 0n ? (
                        <path d={barUp(x, yBase - Math.max(h, 1.5), barW, yBase)} fill={RULE_META[rule].color} />
                      ) : (
                        <line x1={x} x2={x + barW} y1={yBase - 1} y2={yBase - 1} stroke={RULE_META[rule].color} strokeWidth={2} />
                      )}
                    </g>
                  );
                })}
                <text x={cx} y={yBase + 18} className={styles.colLabel} textAnchor="middle">
                  #{c.idx + 1} {c.p.side}
                </text>
                <text x={cx} y={yBase + 33} className={styles.tick} textAnchor="middle">
                  {shortKey(c.p.key)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      {tip.node}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Price path with liquidation timeline per rule
// ---------------------------------------------------------------------------------------------

export function PathChart({ trace }: { trace: ReplayTraceResult }) {
  const tip = useTip();
  const [hover, setHover] = useState<number | null>(null);
  const astraea = trace.perRule.ASTRAEA.steps;
  const base = trace.perRule.QUEUE.steps;
  if (base.length === 0) return <p className={styles.empty}>Fixture has no steps.</p>;
  const t0 = base[0]!.t;
  const t1 = base[base.length - 1]!.t;
  const span = t1 > t0 ? t1 - t0 : 1n;
  let pMin = base[0]!.price;
  let pMax = base[0]!.price;
  for (const s of base) {
    if (s.price < pMin) pMin = s.price;
    if (s.price > pMax) pMax = s.price;
  }
  const pad = (pMax - pMin) / 10n + 1n;
  pMin = pMin - pad > 0n ? pMin - pad : 0n;
  pMax += pad;
  const pSpan = pMax - pMin;

  const W = 760;
  const left = 64;
  const right = 16;
  const top = 10;
  const priceH = 170;
  const stripH = 22;
  const stripTop = top + priceH + 26;
  const H = stripTop + REPLAY_RULES.length * stripH + 22;
  const plotW = W - left - right;
  const xOf = (t: bigint) => left + toPx(t - t0, span, plotW);
  const yOf = (p: bigint) => top + priceH - toPx(p - pMin, pSpan, priceH);

  const line = base.map((s, i) => `${i === 0 ? "M" : "L"}${xOf(s.t).toFixed(1)},${yOf(s.price).toFixed(1)}`).join("");
  const priceTicks = [pMin, pMin + pSpan / 2n, pMax];

  const stepTip = (i: number) => {
    const s = base[i]!;
    const a = astraea[i];
    return (
      <>
        <strong>t = {fmtSecs(s.t - t0)}</strong>
        <div>Mark: {fmtPrice(s.price)}</div>
        {s.prob !== null && <div>Implied ADL prob: {fmtProb(s.prob)}</div>}
        {a && (
          <div>
            Astraea maint.: {a.mmBps.toString()} bps (add-on {a.addonBps.toString()})
          </div>
        )}
        {REPLAY_RULES.map((rule) => {
          const liqs = trace.perRule[rule].steps[i]?.liquidations ?? [];
          if (liqs.length === 0) return null;
          const sf = liqs.reduce((acc, l) => acc + l.shortfall, 0n);
          return (
            <div key={rule}>
              {RULE_META[rule].short}: {liqs.length} liquidated{sf > 0n ? `, shortfall ${fmtUsd(sf)}` : ""}
            </div>
          );
        })}
      </>
    );
  };

  const onMove = (e: MouseEvent<SVGRectElement>) => {
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    const vx = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    let bestD = Infinity;
    base.forEach((s, i) => {
      const d = Math.abs(xOf(s.t) - vx);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best);
    tip.show(e, stepTip(best));
  };

  return (
    <div
      className={styles.chartWrap}
      ref={tip.ref}
      onMouseLeave={() => {
        tip.hide();
        setHover(null);
      }}
    >
      <svg viewBox={`0 0 ${W} ${H}`} className={styles.svg} role="img" aria-label="Mark price path and liquidation times per rule">
        {priceTicks.map((p, i) => (
          <g key={i}>
            <line x1={left} x2={W - right} y1={yOf(p)} y2={yOf(p)} className={styles.grid} />
            <text x={left - 8} y={yOf(p) + 4} className={styles.tick} textAnchor="end">
              {fmtPrice(p)}
            </text>
          </g>
        ))}
        <text x={left} y={top + priceH + 16} className={styles.tick}>
          {fmtSecs(0n)}
        </text>
        <text x={W - right} y={top + priceH + 16} className={styles.tick} textAnchor="end">
          {fmtSecs(span)}
        </text>
        <path d={line} fill="none" stroke="var(--fg)" strokeWidth={2} strokeLinejoin="round" />
        {hover !== null && (
          <>
            <line x1={xOf(base[hover]!.t)} x2={xOf(base[hover]!.t)} y1={top} y2={H - 16} className={styles.crosshair} />
            <circle cx={xOf(base[hover]!.t)} cy={yOf(base[hover]!.price)} r={4} fill="var(--fg)" stroke="var(--bg)" strokeWidth={2} />
          </>
        )}
        {REPLAY_RULES.map((rule, ri) => {
          const y = stripTop + ri * stripH + stripH / 2;
          return (
            <g key={rule}>
              <text x={left - 8} y={y + 4} className={styles.tick} textAnchor="end">
                {RULE_META[rule].short}
              </text>
              <line x1={left} x2={W - right} y1={y} y2={y} className={styles.grid} />
              {trace.perRule[rule].steps.map((s, si) =>
                s.liquidations.length === 0 ? null : (
                  <circle
                    key={si}
                    cx={xOf(s.t)}
                    cy={y}
                    r={Math.min(4 + s.liquidations.length, 9)}
                    fill={s.liquidations.some((l) => l.shortfall > 0n) ? RULE_META[rule].color : "var(--bg)"}
                    stroke={RULE_META[rule].color}
                    strokeWidth={2}
                  />
                ),
              )}
            </g>
          );
        })}
        <rect x={left} y={top} width={plotW} height={H - top - 16} fill="transparent" onMouseMove={onMove} />
      </svg>
      <p className={styles.caption}>
        Dots mark steps with liquidations (larger = more positions). Filled = the step left a shortfall that triggered ADL;
        hollow = liquidated with equity left for insurance or covered by it.
      </p>
      {tip.node}
    </div>
  );
}
