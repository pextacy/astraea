"use client";
// Past (and current) ADL-risk windows: outcome, final TWAP, seed, viewer holdings, claim, LP exit.

import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { explorerUrl } from "@/lib/config";
import { fmtProb, fmtScaled, fmtTime, fmtUsdc, shortKey } from "@/lib/format";
import { claimable, windowStatus, type RiskSnapshot, type WindowRow, type WindowStatus } from "../_lib/data";
import { buildClaimIxs, buildLpWithdrawIxs, buildResolveIxs } from "../_lib/tx";
import { downloadText, stamp, toCsv } from "@/lib/csv";
import styles from "../risk.module.css";
import { CalibrationTable } from "./RiskExtras";

export function StatusBadge({ status }: { status: WindowStatus }) {
  switch (status) {
    case "resolved-yes":
      return <span className={styles.badgeYes}>ADL triggered · YES</span>;
    case "resolved-no":
      return <span className={styles.badgeNo}>No ADL · NO</span>;
    case "awaiting-resolution":
      return <span className={styles.badgeWarn}>Ended · awaiting resolve</span>;
    case "missing-pm":
      return <span className={styles.badge}>pm-AMM market missing</span>;
    default:
      return <span className={styles.badge}>Open</span>;
  }
}

export function History({
  snap,
  connection,
  owner,
  now,
  busy,
  runTx,
}: {
  snap: RiskSnapshot;
  connection: Connection;
  owner: PublicKey | null;
  now: bigint;
  busy: boolean;
  runTx: (label: string, build: () => Promise<TransactionInstruction[]>) => Promise<boolean>;
}) {
  const rows = snap.windows;
  const resolvedCount = rows.filter((r) => r.window.resolved).length;
  const yesCount = rows.filter((r) => r.window.resolved && r.window.outcomeYes).length;
  const totalClaimable = rows.reduce((a, r) => a + claimable(r), 0n);

  // Windows per transaction under the 1,232-byte limit: a claim is 4 instructions (3 token
  // account creations + claim_winnings); 4 claims measure 1,330 bytes, 3 measure 1,079.
  const BATCH = 3;
  const toResolve = rows.filter((r) => windowStatus(r, now) === "awaiting-resolution");
  const toClaim = rows.filter((r) => r.pm?.resolved && r.user && r.user.yes + r.user.no > 0n);
  const resolveAll = () => {
    if (!owner) return;
    void runTx(`Resolve ${Math.min(toResolve.length, BATCH)} window(s)`, async () =>
      (await Promise.all(toResolve.slice(0, BATCH).map((r) => buildResolveIxs(connection, r.window, owner)))).flat(),
    );
  };
  const claimAll = () => {
    if (!owner) return;
    void runTx(`Claim ${Math.min(toClaim.length, BATCH)} window(s)`, async () =>
      (await Promise.all(toClaim.slice(0, BATCH).map((r) => buildClaimIxs(connection, r.pm!, owner)))).flat(),
    );
  };

  // Calibration: Brier score of the last TWAP before the end against the outcome (0 = perfect,
  // 0.25 = always guessing 50%). Only resolved windows with samples count.
  const scored = rows.filter((r) => r.window.resolved && r.window.samples.length > 0);
  const brier =
    scored.length === 0
      ? null
      : scored.reduce((acc, r) => {
          const p = Number(r.window.lastTwap) / 1e6;
          const o = r.window.outcomeYes ? 1 : 0;
          return acc + (p - o) * (p - o);
        }, 0) / scored.length;

  const exportCsv = () => {
    const header = ["window", "start_ts", "end_ts", "status", "last_twap_1e6", "final_price_1e6", "seed_usdc_1e6", "pm_market", "your_yes_1e6", "your_no_1e6", "your_lp_shares"];
    const data = rows.map((r) => [
      r.window.windowId,
      r.window.startTs,
      r.window.endTs,
      windowStatus(r, now),
      r.window.samples.length > 0 ? r.window.lastTwap : "",
      r.prob1e6 ?? "",
      r.window.seedLiquidity,
      r.window.pmMarket.toBase58(),
      r.user?.yes ?? "",
      r.user?.no ?? "",
      r.user?.lpShares ?? "",
    ]);
    downloadText(`astraea-${snap.symbol}-windows-${stamp()}.csv`, toCsv(header, data));
  };

  const claim = (r: WindowRow) => {
    if (!owner || !r.pm) return;
    const pm = r.pm;
    void runTx(`Claim window #${r.window.windowId}`, () => buildClaimIxs(connection, pm, owner));
  };
  const withdrawLp = (r: WindowRow) => {
    if (!owner || !r.pm || !r.user) return;
    const pm = r.pm;
    const shares = r.user.lpShares;
    void runTx(`Withdraw liquidity, window #${r.window.windowId}`, () => buildLpWithdrawIxs(connection, pm, owner, shares));
  };
  const resolve = (r: WindowRow) => {
    if (!owner) return;
    void runTx(`Resolve window #${r.window.windowId}`, () => buildResolveIxs(connection, r.window, owner));
  };

  return (
    <section className={styles.card} aria-labelledby="hist-title">
      <h2 id="hist-title" className={styles.cardTitle}>
        Window history
      </h2>
      <div className={styles.fieldRow}>
        <button type="button" className={`${styles.secondary} ${styles.small}`} onClick={exportCsv} disabled={rows.length === 0}>
          Export CSV
        </button>
        {owner && toResolve.length > 1 && (
          <button type="button" className={`${styles.secondary} ${styles.small}`} disabled={busy} onClick={resolveAll}>
            Resolve {Math.min(toResolve.length, BATCH)} ended windows
          </button>
        )}
        {owner && toClaim.length > 1 && (
          <button type="button" className={`${styles.primary} ${styles.small}`} disabled={busy} onClick={claimAll}>
            Claim {Math.min(toClaim.length, BATCH)} windows in one transaction
          </button>
        )}
      </div>
      <p className={styles.muted}>
        {resolvedCount} resolved from program state ({yesCount} with ADL, {resolvedCount - yesCount} without)
        {owner && totalClaimable > 0n && <> · you can claim {fmtUsdc(totalClaimable)}</>}. Windows resolve YES only if the market&apos;s ADL counter rose before the end time.
        {brier != null && (
          <>
            {" "}
            Forecast accuracy over {scored.length} window{scored.length === 1 ? "" : "s"}: Brier score {brier.toFixed(3)} (0 is perfect, 0.25 is a coin flip).
          </>
        )}
      </p>
      <CalibrationTable className={styles.table} forecasts={scored.map((r) => ({ p1e6: r.window.lastTwap, yes: r.window.outcomeYes }))} />
      {rows.length === 0 ? (
        <p className={styles.muted}>No windows opened on {snap.symbol} yet.</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Window</th>
                <th>Period</th>
                <th>Outcome</th>
                <th className={styles.num}>Last TWAP</th>
                <th className={styles.num}>Final price</th>
                <th className={styles.num}>Seed</th>
                {owner && <th className={styles.num}>Your YES / NO</th>}
                <th>pm-AMM</th>
                {owner && <th />}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const status = windowStatus(r, now);
                const c = claimable(r);
                const held = r.user ? r.user.yes + r.user.no : 0n;
                return (
                  <tr key={r.window.address.toBase58()}>
                    <td>#{r.window.windowId.toString()}</td>
                    <td>
                      {fmtTime(r.window.startTs)} to {fmtTime(r.window.endTs)}
                    </td>
                    <td>
                      <StatusBadge status={status} />
                    </td>
                    <td className={styles.num}>{r.window.samples.length > 0 ? fmtProb(r.window.lastTwap) : ""}</td>
                    <td className={styles.num}>{r.prob1e6 != null ? fmtProb(r.prob1e6) : ""}</td>
                    <td className={styles.num}>{fmtUsdc(r.window.seedLiquidity, 0)}</td>
                    {owner && (
                      <td className={styles.num}>
                        {r.user ? `${fmtScaled(r.user.yes, 1_000_000n, 2)} / ${fmtScaled(r.user.no, 1_000_000n, 2)}` : ""}
                      </td>
                    )}
                    <td>
                      <a href={explorerUrl("address", r.window.pmMarket.toBase58())} target="_blank" rel="noreferrer">
                        {shortKey(r.window.pmMarket)}
                      </a>
                    </td>
                    {owner && (
                      <td>
                        {r.pm && r.user && r.user.lpShares > 0n && r !== snap.current ? (
                          <button type="button" className={`${styles.secondary} ${styles.small}`} disabled={busy} onClick={() => withdrawLp(r)}>
                            Withdraw LP
                          </button>
                        ) : status === "awaiting-resolution" ? (
                          <button type="button" className={`${styles.secondary} ${styles.small}`} disabled={busy} onClick={() => resolve(r)}>
                            Resolve
                          </button>
                        ) : r.pm?.resolved && held > 0n ? (
                          <button type="button" className={`${styles.primary} ${styles.small}`} disabled={busy} onClick={() => claim(r)}>
                            {c > 0n ? `Claim ${fmtUsdc(c)}` : "Burn losing tokens"}
                          </button>
                        ) : null}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {owner && <p className={styles.muted}>Claiming burns all your YES and NO for that window, pays the winning side 1:1 in USDC and closes both token accounts.</p>}
    </section>
  );
}
