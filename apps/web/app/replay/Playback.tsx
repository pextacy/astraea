"use client";
// Step-by-step playback of a replay: a slider (or Play) walks the price path, and each rule's
// running totals up to that step are shown side by side: liquidations, bad debt, ADL taken,
// overshoot, socialised loss and the insurance balance.
import { useEffect, useMemo, useState } from "react";
import { REPLAY_RULES, type ReplayTraceResult } from "@astraea/core";
import { RULE_META, fmtPrice, fmtUsd } from "./format";
import styles from "./replay.module.css";

interface Running {
  liquidations: number;
  shortfall: bigint;
  taken: bigint;
  overshoot: bigint;
  socialized: bigint;
  insurance: bigint;
  mmBps: bigint;
}

export function Playback({ trace, t0 }: { trace: ReplayTraceResult; t0: bigint }) {
  const steps = trace.perRule[REPLAY_RULES[0]!].steps;
  const last = Math.max(0, steps.length - 1);
  const [k, setK] = useState(last);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setK(last);
    setPlaying(false);
  }, [trace, last]);

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      setK((x) => {
        if (x >= last) {
          setPlaying(false);
          return x;
        }
        return x + 1;
      });
    }, 600);
    return () => clearInterval(id);
  }, [playing, last]);

  const running = useMemo(() => {
    const out = {} as Record<(typeof REPLAY_RULES)[number], Running>;
    for (const rule of REPLAY_RULES) {
      const r: Running = { liquidations: 0, shortfall: 0n, taken: 0n, overshoot: 0n, socialized: 0n, insurance: 0n, mmBps: 0n };
      const ss = trace.perRule[rule].steps;
      for (let i = 0; i <= Math.min(k, ss.length - 1); i++) {
        const s = ss[i]!;
        r.insurance = s.insurance;
        r.mmBps = s.mmBps;
        for (const l of s.liquidations) {
          r.liquidations += 1;
          r.shortfall += l.shortfall;
          r.taken += l.takes.reduce((a, t) => a + t.take, 0n);
          r.overshoot += l.overshoot;
          r.socialized += l.socialized;
        }
      }
      out[rule] = r;
    }
    return out;
  }, [trace, k]);

  if (steps.length === 0) return null;
  const s = steps[Math.min(k, last)]!;
  return (
    <div>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <button
          type="button"
          className={styles.seg}
          onClick={() => {
            if (k >= last) setK(0);
            setPlaying((p) => !p);
          }}
        >
          {playing ? "Pause" : k >= last ? "Replay from start" : "Play"}
        </button>
        <input
          type="range"
          min={0}
          max={last}
          value={k}
          aria-label="Replay step"
          style={{ flex: "1 1 240px" }}
          onChange={(e) => {
            setPlaying(false);
            setK(Number(e.target.value));
          }}
        />
        <span className={styles.mono}>
          step {k + 1}/{steps.length} · t+{(s.t - t0).toString()}s · {fmtPrice(s.price)}
          {s.prob !== null ? ` · p(ADL) ${(Number(s.prob) / 1e4).toFixed(1)}%` : ""}
        </span>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Rule</th>
              <th>Liquidations</th>
              <th>Bad debt</th>
              <th>ADL taken</th>
              <th>Overshoot</th>
              <th>Socialised</th>
              <th>Insurance</th>
              <th>MM</th>
            </tr>
          </thead>
          <tbody>
            {REPLAY_RULES.map((rule) => {
              const r = running[rule];
              return (
                <tr key={rule}>
                  <td>
                    <span className={styles.swatch} style={{ background: RULE_META[rule].color }} aria-hidden /> {RULE_META[rule].label}
                  </td>
                  <td className={styles.mono}>{r.liquidations}</td>
                  <td className={styles.mono}>{fmtUsd(r.shortfall)}</td>
                  <td className={styles.mono}>{fmtUsd(r.taken)}</td>
                  <td className={r.overshoot > 0n ? `${styles.mono} ${styles.bad}` : styles.mono}>{fmtUsd(r.overshoot)}</td>
                  <td className={styles.mono}>{fmtUsd(r.socialized)}</td>
                  <td className={styles.mono}>{fmtUsd(r.insurance)}</td>
                  <td className={styles.mono}>{r.mmBps.toString()} bps</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
