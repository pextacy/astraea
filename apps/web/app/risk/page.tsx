"use client";
// /risk: the rolling ADL-risk window for a perp market. Shows the implied ADL probability from the
// pm-AMM, its TWAP and the margin add-on it drives, lets traders buy YES (insurance) or NO, prices
// the hedge, takes LP deposits, and lists resolved windows with claims. Devnet, test funds only.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CONNECTION_CONFIG } from "@/lib/rpcBatch";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { DEFAULT_RISK_PARAMS } from "@astraea/core";
import { trackTx } from "@/lib/journal";
import { OddsLine, ProbabilityAlert, WindowProgress, useRiskTitle } from "./_components/RiskExtras";
import { DEFAULT_MARKET, MARKET_SYMBOLS, POLL_MS, RPC_URL, explorerUrl } from "@/lib/config";
import { fmtBps, fmtBpsPct, fmtDuration, fmtProb, fmtRelative, fmtTime, fmtUsdc, shortKey } from "@/lib/format";
import { nowSecs } from "@/lib/metrics";
import { describeError } from "@/lib/program";
import { useSelectedMarket } from "@/lib/prefs";
import { downloadText, icsEvent } from "@/lib/csv";
import { loadRiskSnapshot, windowStatus, type RiskSnapshot } from "./_lib/data";
import { buildResolveIxs, sendAndConfirm } from "./_lib/tx";
import { BuyPanel } from "./_components/BuyPanel";
import { History, StatusBadge } from "./_components/History";
import { LpPanel } from "./_components/LpPanel";
import { SellPanel } from "./_components/SellPanel";
import { PayoutCalculator } from "./_components/PayoutCalculator";
import { ProbChart } from "./_components/ProbChart";
import { TxStatus, type TxState } from "./_components/TxStatus";
import { MarketPicker } from "@/components/ui";
import styles from "./risk.module.css";

const P = DEFAULT_RISK_PARAMS;

/** Connection from the app's ConnectionProvider, or a local one when the page renders without it. */
function useRpc(): Connection {
  const ctx = useConnection() as { connection?: Connection };
  const fallback = useMemo(() => new Connection(RPC_URL, CONNECTION_CONFIG), []);
  return ctx.connection ?? fallback;
}

function useNow(): bigint {
  const [now, setNow] = useState<bigint>(() => nowSecs());
  useEffect(() => {
    const id = setInterval(() => setNow(nowSecs()), 1_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

export default function RiskPage() {
  const connection = useRpc();
  const wallet = useWallet();
  const owner: PublicKey | null = wallet.publicKey ?? null;
  const ownerKey = owner?.toBase58() ?? "";
  const now = useNow();

  const [symbol, setSymbol] = useSelectedMarket();
  const [snap, setSnap] = useState<RiskSnapshot | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tx, setTx] = useState<TxState>({ kind: "idle" });
  const reqId = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++reqId.current;
    try {
      const s = await loadRiskSnapshot(connection, symbol, owner, nowSecs());
      if (id !== reqId.current) return;
      setSnap(s);
      setLoadErr(null);
    } catch (e) {
      if (id !== reqId.current) return;
      setLoadErr(describeError(e));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, symbol, ownerKey]);

  useEffect(() => {
    setLoading(true);
    setSnap((s) => (s && s.symbol === symbol ? s : null));
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh, symbol]);

  const busy = tx.kind === "pending";

  const runTx = useCallback(
    async (label: string, build: () => Promise<TransactionInstruction[]>): Promise<boolean> => {
      if (!owner) {
        setTx({ kind: "error", label, message: "Connect a wallet first." });
        return false;
      }
      setTx({ kind: "pending", label });
      const j = trackTx(label, owner.toBase58());
      try {
        const ixs = await build();
        const sig = await sendAndConfirm(connection, wallet.sendTransaction, owner, ixs, (s) => j.sent(s));
        j.done();
        setTx({ kind: "ok", label, sig });
        void refresh();
        return true;
      } catch (e) {
        const message = describeError(e);
        j.failed(message);
        setTx({ kind: "error", label, message });
        return false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connection, ownerKey, wallet.sendTransaction, refresh],
  );

  const market = snap?.market ?? null;
  const current = snap?.current ?? null;
  const w = current?.window ?? null;
  useRiskTitle(symbol, w && !w.resolved ? (current?.prob1e6 ?? null) : null, w ? w.endTs : null, now);
  const status = current ? windowStatus(current, now) : null;
  const adlSinceStart = market && w ? (market.adlCount > w.adlCountAtStart ? market.adlCount - w.adlCountAtStart : 0n) : 0n;

  // Add-on stepping (moves at most MAX_ADDON_STEP_BPS per ADDON_STEP_SECS toward the target).
  const applied = market?.mmAddonBps ?? 0n;
  const target = snap?.signal?.targetAddonBps ?? market?.mmAddonTargetBps ?? 0n;
  const gap = target > applied ? target - applied : applied - target;
  const stepsLeft = (gap + P.maxAddonStepBps - 1n) / P.maxAddonStepBps;
  const nextStepAt = market ? market.lastAddonUpdateTs + P.addonStepSecs : 0n;
  const pct = (bps: bigint) => `${Number((bps * 10_000n) / (P.mmAddonMaxBps || 1n)) / 100}%`;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>ADL-risk markets</h1>
          <p className={styles.sub}>
            Each perp has a rolling 24-hour YES/NO market on the pm-AMM: will ADL trigger before the window ends? YES works as insurance for profitable
            traders, and its average price raises maintenance margin for everyone, within caps.
          </p>
        </div>
        {MARKET_SYMBOLS.length > 1 && <MarketPicker value={symbol} onChange={setSymbol} />}
      </header>

      {loadErr && (
        <p className={styles.error} role="alert">
          Could not load {symbol}: {loadErr}
        </p>
      )}
      <TxStatus state={tx} />

      {!snap && loading ? (
        <p className={styles.muted}>Loading {symbol}...</p>
      ) : snap && !market ? (
        <section className={styles.card}>
          <p className={styles.muted}>
            {symbol} is not initialised on this cluster yet (market account{" "}
            <a href={explorerUrl("address", snap.marketAddress.toBase58())} target="_blank" rel="noreferrer">
              {shortKey(snap.marketAddress)}
            </a>{" "}
            not found).
          </p>
        </section>
      ) : snap && market ? (
        <>
          <div className={styles.grid2}>
            <section className={styles.card} aria-labelledby="window-title">
              <h2 id="window-title" className={styles.cardTitle}>
                {w ? `Current window #${w.windowId}` : "Current window"}
              </h2>
              {!w || !current ? (
                <p className={styles.muted}>No risk window is open on {symbol}. The keeper opens a new 24h window when the previous one resolves.</p>
              ) : (
                <>
                  <p className={styles.question}>
                    Will ADL trigger on {symbol} before {fmtTime(w.endTs)}?
                  </p>
                  <div className={styles.heroRow}>
                    <div>
                      <div className={styles.hero}>{current.prob1e6 != null ? fmtProb(current.prob1e6, 2) : ""}</div>
                      <div className={styles.heroLabel}>{current.pm?.resolved ? "final pm-AMM price" : "implied probability (pm-AMM YES price)"}</div>
                    </div>
                    <div>
                      <div className={styles.hero}>{snap.signal?.twap1e6 != null ? fmtProb(snap.signal.twap1e6, 2) : ""}</div>
                      <div className={styles.heroLabel}>TWAP, last {fmtDuration(P.twapWindowSecs)}</div>
                    </div>
                    {status && <StatusBadge status={status} />}
                  </div>
                  <OddsLine p1e6={current.prob1e6 ?? null} />
                  <WindowProgress startTs={w.startTs} endTs={w.endTs} now={now} />
                  {!w.resolved && <ProbabilityAlert symbol={symbol} p1e6={current.prob1e6 ?? null} />}
                  <dl className={styles.stats}>
                    <div className={styles.stat}>
                      <dt>{now < w.endTs ? "Ends in" : "Ended"}</dt>
                      <dd>{now < w.endTs ? fmtDuration(w.endTs - now) : fmtRelative(w.endTs, now)}</dd>
                    </div>
                    <div className={styles.stat}>
                      <dt>ADL events this window</dt>
                      <dd>
                        {adlSinceStart.toString()}
                        {adlSinceStart > 0n && !w.resolved && <span className={styles.statNote}>will resolve YES</span>}
                      </dd>
                    </div>
                    <div className={styles.stat}>
                      <dt>Samples</dt>
                      <dd>
                        {w.samples.length}
                        <span className={styles.statNote}>{w.lastSampleTs > 0n ? `last ${fmtRelative(w.lastSampleTs, now)}` : "none yet"}</span>
                      </dd>
                    </div>
                    <div className={styles.stat}>
                      <dt>Protocol seed</dt>
                      <dd>{fmtUsdc(w.seedLiquidity, 0)}</dd>
                    </div>
                    <div className={styles.stat}>
                      <dt>pm-AMM market</dt>
                      <dd>
                        <a className={styles.linkBtn} href={explorerUrl("address", w.pmMarket.toBase58())} target="_blank" rel="noreferrer">
                          {shortKey(w.pmMarket)}
                        </a>
                        <span className={styles.statNote}>id {w.pmMarketId.toString()}</span>
                      </dd>
                    </div>
                  </dl>
                  <ProbChart samples={w.samples} p0={P.p0} startTs={w.startTs} endTs={w.endTs} now={now} />
                  {now < w.endTs && (
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={() =>
                        downloadText(
                          `astraea-${symbol}-window-${w.windowId}.ics`,
                          icsEvent({
                            uid: `${w.address.toBase58()}@astraea`,
                            startSecs: w.endTs,
                            durationSecs: 15 * 60,
                            title: `Astraea ${symbol} ADL window #${w.windowId} ends`,
                            description: `The window can be resolved from program state; holders of the winning side can then claim.`,
                            url: `${window.location.origin}/risk/?market=${symbol}`,
                          }),
                          "text/calendar;charset=utf-8",
                        )
                      }
                    >
                      Add the end time to my calendar
                    </button>
                  )}
                  {status === "awaiting-resolution" && (
                    <div className={styles.form}>
                      <p className={styles.muted}>
                        The window has ended. Anyone can resolve it: the program reads the ADL counter and resolves the pm-AMM market itself, no human picks the outcome.
                      </p>
                      <button
                        type="button"
                        className={styles.secondary}
                        disabled={!owner || busy}
                        onClick={() => void runTx(`Resolve window #${w.windowId}`, () => buildResolveIxs(connection, w, owner!))}
                      >
                        {owner ? "Resolve window" : "Connect wallet to resolve"}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>

            <section className={styles.card} aria-labelledby="engine-title">
              <h2 id="engine-title" className={styles.cardTitle}>
                Risk engine
              </h2>
              <div>
                <div className={styles.meter} role="meter" aria-valuemin={0} aria-valuemax={Number(P.mmAddonMaxBps)} aria-valuenow={Number(applied)} aria-label="Maintenance margin add-on">
                  <div className={styles.meterFill} style={{ width: pct(applied) }} />
                  <div className={styles.meterTarget} style={{ left: pct(target) }} title="target" />
                </div>
                <div className={styles.meterLegend}>
                  <span>add-on {fmtBps(applied)}</span>
                  <span>cap {fmtBps(P.mmAddonMaxBps)}</span>
                </div>
              </div>
              <dl className={styles.stats}>
                <div className={styles.stat}>
                  <dt>Maintenance margin</dt>
                  <dd>
                    {fmtBpsPct(market.mmEffectiveBps)}
                    <span className={styles.statNote}>
                      base {fmtBpsPct(market.mmBaseBps)} + add-on {fmtBpsPct(applied)}
                    </span>
                  </dd>
                </div>
                <div className={styles.stat}>
                  <dt>Target add-on</dt>
                  <dd>
                    {fmtBps(target)}
                    <span className={styles.statNote}>{gap === 0n ? "at target" : `${stepsLeft} step${stepsLeft === 1n ? "" : "s"} of ${P.maxAddonStepBps} bps`}</span>
                  </dd>
                </div>
                <div className={styles.stat}>
                  <dt>Next step</dt>
                  <dd>
                    {gap === 0n ? "" : now >= nextStepAt ? "allowed now" : `in ${fmtDuration(nextStepAt - now)}`}
                    <span className={styles.statNote}>every {fmtDuration(P.addonStepSecs)}</span>
                  </dd>
                </div>
                <div className={styles.stat}>
                  <dt>Insurance fee share</dt>
                  <dd>
                    {fmtBpsPct(market.feeInsBps)}
                    <span className={styles.statNote}>of taker fees</span>
                  </dd>
                </div>
                <div className={styles.stat}>
                  <dt>Insurance fund</dt>
                  <dd>{snap.insurance ? fmtUsdc(snap.insurance.balance) : ""}</dd>
                </div>
                <div className={styles.stat}>
                  <dt>ADL events (all time)</dt>
                  <dd>
                    {market.adlCount.toString()}
                    {market.adlInProgress && <span className={styles.statNote}>ADL in progress</span>}
                  </dd>
                </div>
              </dl>
              <p className={styles.muted}>
                Add-on target = {fmtBps(P.mmAddonMaxBps)} x clamp((TWAP - {fmtProb(P.p0, 0)}) / (100% - {fmtProb(P.p0, 0)}), 0, 1). It applies to every position equally and moves at most{" "}
                {fmtBps(P.maxAddonStepBps)} per {fmtDuration(P.addonStepSecs)}, so a short price spike cannot force liquidations.
              </p>
            </section>
          </div>

          <div className={styles.grid2}>
            <BuyPanel snap={snap} connection={connection} owner={owner} now={now} busy={busy} runTx={runTx} />
            <PayoutCalculator snap={snap} />
          </div>

          <div className={styles.grid2}>
            <SellPanel snap={snap} connection={connection} owner={owner} now={now} busy={busy} runTx={runTx} />
            <LpPanel snap={snap} connection={connection} owner={owner} now={now} busy={busy} runTx={runTx} />
          </div>

          <History snap={snap} connection={connection} owner={owner} now={now} busy={busy} runTx={runTx} />
        </>
      ) : null}
    </div>
  );
}
