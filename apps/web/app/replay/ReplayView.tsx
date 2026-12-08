"use client";

import { useEffect, useMemo, useState, type ChangeEvent } from "react";
import { REPLAY_RULES, parseFixture, replayWithTrace, type ReplayFixture, type ReplayTraceResult } from "@astraea/core";
import gapCrash from "../../../../fixtures/cascade-gap-crash.json";
import shortSqueeze from "../../../../fixtures/cascade-short-squeeze.json";
import thinWinners from "../../../../fixtures/cascade-thin-winners.json";
import { CoverageChart, PathChart, TakenByPositionChart } from "./charts";
import { Playback } from "./Playback";
import { RULE_META, fmtPrice, fmtRatioPct, fmtSize, fmtUsd, shortKey } from "./format";
import styles from "./replay.module.css";
import { downloadText, stamp, toCsv, toJson } from "@/lib/csv";
import { copyText, readUrlParam, writeUrlParam } from "@/lib/prefs";
import { parseDecimal } from "@/lib/format";

/** Fixture JSON <-> URL-safe base64 for `#f=` share links (no server involved). */
function encodeFixture(f: ReplayFixture): string {
  const json = JSON.stringify(JSON.parse(toJson(f)));
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeFixture(s: string): unknown {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
}

interface Loaded {
  id: string;
  fixture: ReplayFixture | null;
  error: string | null;
}

function load(id: string, json: unknown): Loaded {
  try {
    return { id, fixture: parseFixture(json), error: null };
  } catch (e) {
    return { id, fixture: null, error: e instanceof Error ? e.message : String(e) };
  }
}

const BUILTIN: Loaded[] = [
  load("cascade-gap-crash", gapCrash),
  load("cascade-short-squeeze", shortSqueeze),
  load("cascade-thin-winners", thinWinners),
];

function runTrace(f: ReplayFixture): { trace: ReplayTraceResult | null; error: string | null } {
  try {
    return { trace: replayWithTrace(f), error: null };
  } catch (e) {
    return { trace: null, error: e instanceof Error ? e.message : String(e) };
  }
}

function Headline({ trace }: { trace: ReplayTraceResult }) {
  const naive = trace.perRule.QUEUE_FULL_CLOSE.result;
  const queue = trace.perRule.QUEUE.result;
  const astraea = trace.perRule.ASTRAEA.result;
  if (naive.shortfall === 0n && astraea.shortfall === 0n) {
    return (
      <p className={styles.headline}>
        No rule ran out of insurance on this path, so ADL never triggered.
      </p>
    );
  }
  const sfCut = naive.shortfall > astraea.shortfall ? naive.shortfall - astraea.shortfall : 0n;
  return (
    <div className={styles.headlineBlock}>
      <p className={styles.headline}>
        To cover a <strong>{fmtUsd(naive.shortfall)} USDC</strong> shortfall, the naive queue closed{" "}
        <strong>{fmtUsd(naive.totalTaken)} USDC</strong> of winners&apos; profit
        {naive.overshoot > 0n ? (
          <>
,{" "}
            an overshoot of <strong className={styles.bad}>{fmtUsd(naive.overshoot)} USDC</strong> (
            {fmtRatioPct(naive.overshoot, naive.shortfall)} of what was needed)
          </>
        ) : null}
        .
      </p>
      <div className={styles.tiles}>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Naive overshoot</span>
          <span className={styles.tileValue}>{fmtUsd(naive.overshoot)}</span>
          <span className={styles.tileSub}>
            {naive.positionsHit} winners hit, {naive.adlEvents} ADL events
          </span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Queue / pro-rata overshoot</span>
          <span className={styles.tileValue}>{fmtUsd(queue.overshoot + trace.perRule.PRO_RATA_RISK.result.overshoot)}</span>
          <span className={styles.tileSub}>partial takes stop at exactly the shortfall</span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Astraea shortfall</span>
          <span className={styles.tileValue}>{fmtUsd(astraea.shortfall)}</span>
          <span className={styles.tileSub}>
            {sfCut > 0n
              ? `${fmtUsd(sfCut)} less bad debt (${fmtRatioPct(sfCut, naive.shortfall)}) via earlier liquidation`
              : "same shortfall as the baseline"}
          </span>
        </div>
        <div className={styles.tile}>
          <span className={styles.tileLabel}>Socialized (naive / Astraea)</span>
          <span className={styles.tileValue}>
            {fmtUsd(naive.socialized)} / {fmtUsd(astraea.socialized)}
          </span>
          <span className={styles.tileSub}>loss winners could not cover</span>
        </div>
      </div>
    </div>
  );
}

function SummaryTable({ trace }: { trace: ReplayTraceResult }) {
  return (
    <div className={styles.scrollX}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Rule</th>
            <th className={styles.num}>Shortfall</th>
            <th className={styles.num}>Taken</th>
            <th className={styles.num}>Overshoot</th>
            <th className={styles.num}>Socialized</th>
            <th className={styles.num}>Winners hit</th>
            <th className={styles.num}>Liquidated</th>
            <th className={styles.num}>ADL events</th>
            <th className={styles.num}>Final insurance</th>
          </tr>
        </thead>
        <tbody>
          {REPLAY_RULES.map((rule) => {
            const rt = trace.perRule[rule];
            const r = rt.result;
            return (
              <tr key={rule}>
                <td>
                  <span className={styles.swatch} style={{ background: RULE_META[rule].color }} aria-hidden />
                  <span title={RULE_META[rule].blurb}>{RULE_META[rule].label}</span>
                </td>
                <td className={styles.num}>{fmtUsd(r.shortfall)}</td>
                <td className={styles.num}>{fmtUsd(r.totalTaken)}</td>
                <td className={`${styles.num} ${r.overshoot > 0n ? styles.bad : ""}`}>{fmtUsd(r.overshoot)}</td>
                <td className={styles.num}>{fmtUsd(r.socialized)}</td>
                <td className={styles.num}>{r.positionsHit}</td>
                <td className={styles.num}>{r.liquidated.length}</td>
                <td className={styles.num}>{r.adlEvents}</td>
                <td className={styles.num}>{fmtUsd(rt.finalInsurance)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PositionsTable({ trace, fixture }: { trace: ReplayTraceResult; fixture: ReplayFixture }) {
  return (
    <div className={styles.scrollX}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>#</th>
            <th>Key</th>
            <th>Side</th>
            <th className={styles.num}>Size</th>
            <th className={styles.num}>Entry</th>
            <th className={styles.num}>Margin</th>
            {REPLAY_RULES.map((rule) => (
              <th key={rule} className={styles.num}>
                {RULE_META[rule].short} taken
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {fixture.positions.map((p, i) => (
            <tr key={p.key}>
              <td>{i + 1}</td>
              <td className={styles.mono} title={p.key}>
                {shortKey(p.key)}
              </td>
              <td>{p.side}</td>
              <td className={styles.num}>{fmtSize(p.size)}</td>
              <td className={styles.num}>{fmtPrice(p.entryPrice)}</td>
              <td className={styles.num}>{fmtUsd(p.margin)}</td>
              {REPLAY_RULES.map((rule) => {
                const r = trace.perRule[rule].result;
                const take = r.takenByPosition[i]?.take ?? 0n;
                const liq = r.liquidated.includes(p.key);
                return (
                  <td key={rule} className={styles.num}>
                    {take > 0n ? fmtUsd(take) : liq ? <span className={styles.muted}>liquidated</span> : ""}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EventLog({ trace, fixture }: { trace: ReplayTraceResult; fixture: ReplayFixture }) {
  const t0 = fixture.steps[0]?.t ?? 0n;
  const index = new Map(fixture.positions.map((p, i) => [p.key, i + 1]));
  return (
    <div className={styles.logs}>
      {REPLAY_RULES.map((rule) => {
        const steps = trace.perRule[rule].steps.filter((s) => s.liquidations.length > 0);
        return (
          <details key={rule} className={styles.log}>
            <summary>
              <span className={styles.swatch} style={{ background: RULE_META[rule].color }} aria-hidden />
              {RULE_META[rule].label}: {steps.reduce((a, s) => a + s.liquidations.length, 0)} liquidations
            </summary>
            {steps.length === 0 ? (
              <p className={styles.muted}>No liquidations.</p>
            ) : (
              <ol>
                {steps.flatMap((s) =>
                  s.liquidations.map((l, li) => {
                    const takes = l.takes.filter((a) => a.take > 0n);
                    return (
                      <li key={`${s.t}-${li}`}>
                        <span className={styles.mono}>t+{(s.t - t0).toString()}s</span> @ {fmtPrice(s.price)} (mm{" "}
                        {s.mmBps.toString()} bps): #{index.get(l.key)} {shortKey(l.key)} equity {fmtUsd(l.equity)}
                        {l.toInsurance > 0n && <> → insurance +{fmtUsd(l.toInsurance)}</>}
                        {l.insuranceCover > 0n && <>, insurance paid {fmtUsd(l.insuranceCover)}</>}
                        {l.shortfall > 0n && (
                          <>
                            , <strong>shortfall {fmtUsd(l.shortfall)}</strong>
                            {takes.length > 0 && (
                              <>
                                {" "}
                                → ADL{" "}
                                {takes.map((a) => `#${index.get(a.key)} ${fmtUsd(a.take)}`).join(", ")}
                              </>
                            )}
                            {l.overshoot > 0n && <span className={styles.bad}> (overshoot {fmtUsd(l.overshoot)})</span>}
                            {l.socialized > 0n && <> (socialized {fmtUsd(l.socialized)})</>}
                          </>
                        )}
                      </li>
                    );
                  }),
                )}
              </ol>
            )}
          </details>
        );
      })}
    </div>
  );
}

export function ReplayView() {
  const [custom, setCustom] = useState<Loaded | null>(null);
  const [selected, setSelectedState] = useState<string>(BUILTIN[0]!.id);
  // Deep link: /replay/?fixture=<id> opens a built-in fixture.
  useEffect(() => {
    const f = readUrlParam("fixture");
    if (f && BUILTIN.some((b) => b.id === f)) setSelectedState(f);
    // Shared link: #f=<base64url fixture JSON>
    const m = /[#&]f=([A-Za-z0-9_-]+)/.exec(window.location.hash);
    if (m) {
      let l: Loaded;
      try {
        l = load("shared", decodeFixture(m[1]!));
      } catch (e) {
        l = { id: "shared", fixture: null, error: `Broken share link: ${e instanceof Error ? e.message : String(e)}` };
      }
      setCustom(l);
      setSelectedState("shared");
    }
  }, []);
  const [insStr, setInsStr] = useState("");
  const [shareMsg, setShareMsg] = useState<string | null>(null);
  const setSelected = (id: string) => {
    setSelectedState(id);
    writeUrlParam("fixture", BUILTIN.some((b) => b.id === id) ? id : null);
  };
  const all = custom ? [...BUILTIN, custom] : BUILTIN;
  const current = all.find((l) => l.id === selected) ?? all[0]!;
  // What-if: replace the fixture's starting insurance fund (USDC) and re-run every rule.
  const insOverride = insStr.trim() === "" ? null : parseDecimal(insStr);
  const insBad = insStr.trim() !== "" && (insOverride === null || insOverride < 0n);
  const effective = useMemo(
    () => (current.fixture && insOverride !== null && insOverride >= 0n ? { ...current.fixture, insuranceBalance: insOverride } : current.fixture),
    [current, insOverride],
  );
  const run = useMemo(() => (effective ? runTrace(effective) : null), [effective]);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    let json: unknown;
    try {
      json = JSON.parse(await file.text());
    } catch (err) {
      setCustom({ id: `upload:${file.name}`, fixture: null, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` });
      setSelected(`upload:${file.name}`);
      return;
    }
    const l = load(`upload:${file.name}`, json);
    setCustom(l);
    setSelected(l.id);
  };

  const error = current.error ?? run?.error ?? null;
  const trace = run?.trace ?? null;
  const fixture = effective;

  const share = async () => {
    if (!fixture) return;
    const builtin = BUILTIN.some((b) => b.id === current.id) && insOverride === null;
    const url = new URL(window.location.href);
    url.hash = "";
    if (builtin) url.searchParams.set("fixture", current.id);
    else {
      url.searchParams.delete("fixture");
      url.hash = `f=${encodeFixture(fixture)}`;
    }
    const ok = await copyText(url.toString());
    setShareMsg(ok ? (url.toString().length > 8_000 ? "Link copied (long: some apps may cut it)" : "Link copied") : "Clipboard not available");
    setTimeout(() => setShareMsg(null), 2_500);
  };

  const exportResults = () => {
    if (!trace || !fixture) return;
    const header = ["rule", "position", "taken_1e6", "rule_total_taken_1e6", "rule_shortfall_1e6", "rule_overshoot_1e6", "rule_socialized_1e6", "final_insurance_1e6"];
    const rows = REPLAY_RULES.flatMap((rule) => {
      const t = trace.perRule[rule];
      return t.result.takenByPosition.map((a) => [rule, a.key, a.take, t.result.totalTaken, t.result.shortfall, t.result.overshoot, t.result.socialized, t.finalInsurance]);
    });
    downloadText(`astraea-replay-${current.id.replace(/[^a-z0-9-]/gi, "_")}-${stamp()}.csv`, toCsv(header, rows));
  };
  const exportFixture = () => {
    if (!fixture) return;
    downloadText(`${current.id.replace(/[^a-z0-9-]/gi, "_")}.json`, toJson(fixture), "application/json");
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>Crash replay</h1>
        <p className={styles.lede}>
          One synthetic liquidation cascade replayed under four ADL rules, computed in your browser with the same fixed-point
          math as the program. The same inputs always give the same numbers.
        </p>
      </header>

      <div className={styles.controls} role="group" aria-label="Fixture">
        {all.map((l) => (
          <button
            key={l.id}
            type="button"
            className={l.id === current.id ? styles.segActive : styles.seg}
            aria-pressed={l.id === current.id}
            onClick={() => setSelected(l.id)}
          >
            {l.fixture?.name ?? l.id}
          </button>
        ))}
        <button type="button" className={styles.seg} onClick={exportFixture} disabled={!fixture} title="Download this fixture as a template for your own">
          Download fixture
        </button>
        <button type="button" className={styles.seg} onClick={exportResults} disabled={!trace}>
          Export results (CSV)
        </button>
        <label className={styles.upload}>
          Load fixture JSON
          <input type="file" accept="application/json,.json" onChange={onFile} />
        </label>
        <button type="button" className={styles.seg} onClick={() => void share()} disabled={!fixture} title="Copy a link that opens this exact scenario, including uploads and what-if changes">
          {shareMsg ?? "Copy share link"}
        </button>
      </div>

      <div className={styles.controls} role="group" aria-label="What if">
        <label className={styles.muted} style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
          What if the insurance fund started with
          <input
            className="input-inline num"
            style={{ width: 130, borderColor: insBad ? "var(--neg)" : undefined }}
            inputMode="decimal"
            placeholder={current.fixture ? fmtUsd(current.fixture.insuranceBalance) : ""}
            value={insStr}
            onChange={(e) => setInsStr(e.target.value)}
            aria-label="Insurance fund override in USDC"
          />
          USDC
        </label>
        {insStr.trim() !== "" && (
          <button type="button" className={styles.seg} onClick={() => setInsStr("")}>
            Reset to fixture
          </button>
        )}
        {insOverride !== null && !insBad && <span className={styles.muted}>what-if: every rule re-run with this fund</span>}
      </div>

      {error && (
        <p className={styles.error} role="alert">
          Could not replay this fixture: {error}
        </p>
      )}

      {fixture && trace && (
        <>
          <section className={styles.section}>
            <p className={styles.muted}>
              {fixture.symbol} · {fixture.positions.length} positions · {fixture.steps.length} steps · insurance{" "}
              {fmtUsd(fixture.insuranceBalance)} USDC · base maintenance {fixture.mmBaseBps.toString()} bps
            </p>
            <p>{fixture.description}</p>
          </section>

          <section className={styles.section}>
            <Headline trace={trace} />
          </section>

          <section className={styles.section}>
            <h2>Overshoot vs shortfall</h2>
            <p className={styles.muted}>
              What each rule took from winners compared with the bad debt it actually had to cover. The bar is the profit taken;
              the tick is the shortfall.
            </p>
            <CoverageChart trace={trace} />
          </section>

          <section className={styles.section}>
            <h2>Profit taken per position</h2>
            <p className={styles.muted}>Positions that any rule deleveraged, in fixture order. Hover a bar for the amount.</p>
            <TakenByPositionChart trace={trace} positions={fixture.positions} />
          </section>

          <section className={styles.section}>
            <h2>Price path and liquidations</h2>
            <p className={styles.muted}>
              Astraea raises maintenance margin as the implied ADL probability climbs, so weak positions are closed earlier while
              they still have equity.
            </p>
            <PathChart trace={trace} />
          </section>

          <section className={styles.section}>
            <h2>Step by step</h2>
            <p className={styles.muted}>Walk the price path and watch each rule&apos;s running totals; Play advances one step every 0.6 s.</p>
            <Playback trace={trace} t0={fixture.steps[0]?.t ?? 0n} />
          </section>

          <section className={styles.section}>
            <h2>Totals</h2>
            <SummaryTable trace={trace} />
          </section>

          <section className={styles.section}>
            <h2>Positions</h2>
            <PositionsTable trace={trace} fixture={fixture} />
          </section>

          <section className={styles.section}>
            <h2>Event log</h2>
            <EventLog trace={trace} fixture={fixture} />
          </section>
        </>
      )}
    </div>
  );
}
