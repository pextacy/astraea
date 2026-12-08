"use client";
// Provide liquidity to the current window's pm-AMM pool, collect residuals, withdraw, redeem pairs.
import { useEffect, useState } from "react";
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { describeError } from "@/lib/program";
import { fmtProb, fmtScaled, fmtUsdc, parseDecimal } from "@/lib/format";
import type { RiskSnapshot } from "../_lib/data";
import {
  PM_MIN_DEPOSIT,
  buildLpDepositIxs,
  buildLpResidualsIxs,
  buildLpWithdrawIxs,
  buildRedeemPairIxs,
  lpBudgetFor,
  quoteLpDeposit,
  type LpQuote,
} from "../_lib/tx";
import styles from "../risk.module.css";

const tok = (x: bigint) => fmtScaled(x, 1_000_000n, 4);
/** pm-AMM stores reserves as I80F48 fixed-point bit patterns. */
const I80F48 = 1n << 48n;

export function LpPanel({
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
  const [amountStr, setAmountStr] = useState("50");
  const [quote, setQuote] = useState<{ key: string; q: LpQuote } | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);

  const row = snap.current;
  const pm = row?.pm ?? null;
  const prob = row?.prob1e6 ?? null;
  const amount = parseDecimal(amountStr, 6);
  const budget = amount != null && prob != null ? lpBudgetFor(amount, prob) : 0n;
  const open = !!pm && !pm.resolved && !!row && !row.window.resolved && now < pm.endTs;
  const amountOk = amount != null && amount >= PM_MIN_DEPOSIT && budget > 0n;
  const enough = !snap.user || amount == null || snap.user.collateral >= amount;
  const key = `${pm?.address.toBase58() ?? ""}:${amount?.toString() ?? ""}:${owner?.toBase58() ?? ""}`;
  const exact = quote && quote.key === key ? quote.q : null;

  useEffect(() => {
    setQuote(null);
    setQuoteErr(null);
  }, [key]);

  const u = row?.user ?? null;
  const shares = u?.lpShares ?? 0n;
  const poolShare = pm && pm.totalLpShares > 0n && shares > 0n ? (shares * 1_000_000n) / pm.totalLpShares : 0n;
  const pairs = u ? (u.yes < u.no ? u.yes : u.no) : 0n;

  async function getQuote() {
    if (!pm || !owner || !amountOk) return;
    setQuoting(true);
    setQuoteErr(null);
    try {
      setQuote({ key, q: await quoteLpDeposit(connection, pm, owner, amount!, budget) });
    } catch (e) {
      setQuoteErr(describeError(e));
    } finally {
      setQuoting(false);
    }
  }

  const label = row ? `window #${row.window.windowId}` : "";

  return (
    <section className={styles.card} aria-labelledby="lp-title">
      <h2 id="lp-title" className={styles.cardTitle}>
        Provide liquidity
      </h2>
      {!pm || !row ? (
        <p className={styles.muted}>No pm-AMM market for the current window yet.</p>
      ) : (
        <div className={styles.form}>
          <p className={styles.muted}>
            LPs take the other side of insurance buyers and earn the spread. pm-AMM liquidity decays toward the end of the window; the released YES and NO can be collected as
            residuals at any time.
          </p>

          <div className={styles.fieldRow}>
            <label className={styles.field}>
              Deposit
              <span className={styles.inputRow}>
                <input className={styles.input} inputMode="decimal" value={amountStr} onChange={(e) => setAmountStr(e.target.value)} aria-label="USDC to deposit" />
                <span className={styles.unit}>USDC</span>
              </span>
            </label>
          </div>

          {exact && (
            <div className={styles.quote} aria-live="polite">
              <div className={styles.quoteRow}>
                <span>LP shares (simulated)</span>
                <span>{exact.shares.toString()}</span>
              </div>
              <div className={styles.quoteRow}>
                <span>Returned to wallet</span>
                <span>
                  {tok(exact.yesBack)} YES / {tok(exact.noBack)} NO
                </span>
              </div>
            </div>
          )}
          {amount != null && amount < PM_MIN_DEPOSIT && <p className={styles.error}>Minimum is 0.001 USDC.</p>}
          {amount != null && amount >= PM_MIN_DEPOSIT && budget === 0n && prob != null && (
            <p className={styles.error}>The pool price is outside 1% to 99% ({fmtProb(prob, 2)}); deposits are disabled.</p>
          )}
          {!enough && <p className={styles.error}>Not enough test USDC in this wallet.</p>}
          {quoteErr && <p className={styles.error}>Simulation failed. {quoteErr}</p>}
          {!open && <p className={styles.muted}>This window no longer takes deposits.</p>}

          <div className={styles.fieldRow}>
            <button type="button" className={styles.secondary} disabled={!owner || !open || !amountOk || quoting || busy} onClick={getQuote}>
              {quoting ? "Simulating..." : "Simulate"}
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={!owner || !open || !amountOk || !enough || busy}
              onClick={() => void runTx(`Deposit to ${label}`, () => buildLpDepositIxs(connection, pm, owner!, amount!, budget))}
            >
              {owner ? "Deposit" : "Connect wallet"}
            </button>
          </div>

          <dl className={styles.stats}>
            <div className={styles.stat}>
              <dt>Pool reserves</dt>
              <dd>
                {tok(pm.reserveYes / I80F48)} YES / {tok(pm.reserveNo / I80F48)} NO
              </dd>
            </div>
            <div className={styles.stat}>
              <dt>Collateral in market</dt>
              <dd>{row.pmVaultBalance != null ? fmtUsdc(row.pmVaultBalance) : ""}</dd>
            </div>
            <div className={styles.stat}>
              <dt>LP shares outstanding</dt>
              <dd>{pm.totalLpShares.toString()}</dd>
            </div>
          </dl>

          {owner && u && (
            <dl className={styles.stats}>
              <div className={styles.stat}>
                <dt>Your LP shares</dt>
                <dd>
                  {shares.toString()}
                  {poolShare > 0n && <span className={styles.statNote}>{fmtProb(poolShare, 2)} of pool</span>}
                </dd>
              </div>
              <div className={styles.stat}>
                <dt>Deposited</dt>
                <dd>{fmtUsdc(u.lpDeposited)}</dd>
              </div>
              <div className={styles.stat}>
                <dt>YES / NO held</dt>
                <dd>
                  {tok(u.yes)} / {tok(u.no)}
                </dd>
              </div>
            </dl>
          )}

          {owner && u && (shares > 0n || pairs > 0n) && (
            <div className={styles.fieldRow}>
              {shares > 0n && (
                <>
                  <button type="button" className={styles.secondary} disabled={busy} onClick={() => void runTx(`Collect residuals, ${label}`, () => buildLpResidualsIxs(connection, pm, owner))}>
                    Collect residuals
                  </button>
                  <button type="button" className={styles.secondary} disabled={busy} onClick={() => void runTx(`Withdraw liquidity, ${label}`, () => buildLpWithdrawIxs(connection, pm, owner, shares))}>
                    Withdraw all
                  </button>
                </>
              )}
              {pairs > 0n && (
                <button type="button" className={styles.secondary} disabled={busy} onClick={() => void runTx(`Redeem pairs, ${label}`, () => buildRedeemPairIxs(connection, pm, owner, pairs))}>
                  Redeem {tok(pairs)} pairs for USDC
                </button>
              )}
            </div>
          )}
          {owner && u && (shares > 0n || pairs > 0n) && (
            <p className={styles.muted}>Withdrawing returns YES and NO, not USDC. Matching YES+NO pairs redeem 1:1 for USDC; after resolution the winning side is claimed in the history table.</p>
          )}
        </div>
      )}
    </section>
  );
}
