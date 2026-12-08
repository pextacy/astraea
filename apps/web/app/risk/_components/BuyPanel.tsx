"use client";
// Buy YES (ADL insurance) or NO through the pm-AMM: mint_pair(budget) + swap_yes_no.
import { useEffect, useState } from "react";
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { describeError } from "@/lib/program";
import { fmtProb, fmtScaled, fmtUsdc, parseDecimal } from "@/lib/format";
import type { RiskSnapshot } from "../_lib/data";
import { buildBuyIxs, estimateSwapOut, minOutWithSlippage, quoteBuy, type BuyQuote, type Outcome } from "../_lib/tx";
import styles from "../risk.module.css";

const MIN_BUDGET = 1_000n; // pm-AMM minimum raw amount for pair mints we allow from the UI (0.001 USDC)
const MAX_SLIPPAGE_BPS = 5_000n;

export function BuyPanel({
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
  const [outcome, setOutcome] = useState<Outcome>("YES");
  const [budgetStr, setBudgetStr] = useState("10");
  const [slipStr, setSlipStr] = useState("3");
  const [quote, setQuote] = useState<{ key: string; q: BuyQuote } | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);

  const row = snap.current;
  const pm = row?.pm ?? null;
  const prob = row?.prob1e6 ?? null;
  const budget = parseDecimal(budgetStr, 6);
  const slipPct = parseDecimal(slipStr, 2);
  const slippageBps = slipPct != null && slipPct >= 0n && slipPct <= MAX_SLIPPAGE_BPS ? slipPct : null;
  const tradable = !!pm && !pm.resolved && !!row && !row.window.resolved && now < pm.endTs;
  const quoteKey = `${pm?.address.toBase58() ?? ""}:${outcome}:${budget?.toString() ?? ""}:${owner?.toBase58() ?? ""}`;
  const exact = quote && quote.key === quoteKey ? quote.q : null;

  useEffect(() => {
    setQuote(null);
    setQuoteErr(null);
  }, [quoteKey]);

  const budgetOk = budget != null && budget >= MIN_BUDGET;
  const enough = !snap.user || budget == null || snap.user.collateral >= budget;
  const estSwap = budgetOk && prob != null ? estimateSwapOut(budget!, prob, outcome) : null;
  const swapOut = exact ? exact.swapOut : estSwap;
  const totalOut = swapOut != null && budget != null ? budget + swapOut : null;
  const minOut = swapOut != null && slippageBps != null ? minOutWithSlippage(swapOut, slippageBps) : null;
  const sidePrice = prob == null ? null : outcome === "YES" ? prob : 1_000_000n - prob;
  // YES that pays the viewer's whole unrealised profit if ADL triggers costs about pnl * p (mid, before impact).
  const pnl = snap.user?.positionPnl ?? null;
  const hedgeBudget = pnl != null && pnl > 0n && prob != null ? (pnl * prob + 999_999n) / 1_000_000n : null;

  async function getQuote() {
    if (!pm || !owner || !budgetOk) return;
    setQuoting(true);
    setQuoteErr(null);
    try {
      const q = await quoteBuy(connection, pm, owner, outcome, budget!);
      setQuote({ key: quoteKey, q });
    } catch (e) {
      setQuoteErr(describeError(e));
    } finally {
      setQuoting(false);
    }
  }

  async function buy() {
    if (!pm || !owner || !budgetOk || minOut == null) return;
    const ok = await runTx(`Buy ${outcome}`, () => buildBuyIxs(connection, pm, owner, outcome, budget!, minOut));
    if (ok) setQuote(null);
  }

  return (
    <section className={styles.card} aria-labelledby="buy-title">
      <h2 id="buy-title" className={styles.cardTitle}>
        Trade the window
      </h2>
      {!pm ? (
        <p className={styles.muted}>No pm-AMM market for the current window yet.</p>
      ) : (
        <div className={styles.form}>
          <div className={styles.seg} role="radiogroup" aria-label="Outcome">
            {(["YES", "NO"] as const).map((o) => (
              <button
                key={o}
                type="button"
                role="radio"
                aria-checked={outcome === o}
                className={outcome === o ? styles.segBtnActive : styles.segBtn}
                onClick={() => setOutcome(o)}
              >
                {o === "YES" ? "Buy YES" : "Buy NO"} {prob != null && <>· {fmtProb(o === "YES" ? prob : 1_000_000n - prob, 1)}</>}
                <small>{o === "YES" ? "Pays 1 USDC per token if ADL triggers (insurance)" : "Pays 1 USDC per token if no ADL this window"}</small>
              </button>
            ))}
          </div>

          <div className={styles.fieldRow}>
            <label className={styles.field}>
              Spend
              <span className={styles.inputRow}>
                <input className={styles.input} inputMode="decimal" value={budgetStr} onChange={(e) => setBudgetStr(e.target.value)} aria-label="USDC to spend" />
                <span className={styles.unit}>USDC</span>
              </span>
            </label>
            <label className={styles.field}>
              Max slippage (swap leg)
              <span className={styles.inputRow}>
                <input className={styles.input} inputMode="decimal" value={slipStr} onChange={(e) => setSlipStr(e.target.value)} aria-label="Slippage percent" />
                <span className={styles.unit}>%</span>
              </span>
            </label>
          </div>
          {hedgeBudget != null && hedgeBudget > 0n && (
            <p className={styles.muted}>
              ADL could take up to {fmtUsdc(snap.user!.positionPnl!)} of your {snap.symbol} profit.{" "}
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => {
                  setOutcome("YES");
                  setBudgetStr(fmtScaled(hedgeBudget, 1_000_000n, 2, false));
                }}
              >
                Insure it: buy about {fmtUsdc(hedgeBudget)} of YES
              </button>
            </p>
          )}
          {snap.user && (
            <p className={styles.muted}>
              Wallet: {fmtUsdc(snap.user.collateral)}{" "}
              {snap.user.collateral > 0n && (
                <button type="button" className={styles.linkBtn} onClick={() => setBudgetStr(fmtScaled(snap.user!.collateral, 1_000_000n, 6, false))}>
                  use max
                </button>
              )}
              {row?.user && (
                <>
                  {" "}
                  · holding {fmtScaled(row.user.yes, 1_000_000n, 2)} YES / {fmtScaled(row.user.no, 1_000_000n, 2)} NO
                </>
              )}
            </p>
          )}

          {budgetOk && swapOut != null && (
            <div className={styles.quote} aria-live="polite">
              <div className={styles.quoteRow}>
                <span>{exact ? "You receive (simulated)" : "You receive (estimate at mid)"}</span>
                <span>
                  {fmtScaled(totalOut!, 1_000_000n, 4)} {outcome}
                </span>
              </div>
              <div className={styles.quoteRow}>
                <span>Payout if {outcome === "YES" ? "ADL triggers" : "no ADL"}</span>
                <span>{fmtUsdc(totalOut!)}</span>
              </div>
              <div className={styles.quoteRow}>
                <span>Avg price per token</span>
                <span>{totalOut! > 0n ? fmtProb((budget! * 1_000_000n) / totalOut!, 2) : ""} {sidePrice != null && <>(mid {fmtProb(sidePrice, 2)})</>}</span>
              </div>
              <div className={styles.quoteRow}>
                <span>Min swap output</span>
                <span>{minOut != null ? `${fmtScaled(minOut, 1_000_000n, 4)} ${outcome}` : "set a slippage 0-50%"}</span>
              </div>
            </div>
          )}
          {budget != null && !budgetOk && <p className={styles.error}>Minimum is 0.001 USDC.</p>}
          {!enough && <p className={styles.error}>Not enough test USDC in this wallet.</p>}
          {quoteErr && <p className={styles.error}>Quote failed. {quoteErr}</p>}
          {!tradable && <p className={styles.muted}>This window is closed for trading{pm.resolved ? " (resolved)" : " (past its end time)"}.</p>}

          <div className={styles.fieldRow}>
            <button type="button" className={styles.secondary} disabled={!owner || !tradable || !budgetOk || quoting || busy} onClick={getQuote}>
              {quoting ? "Simulating..." : "Get exact quote"}
            </button>
            <button type="button" className={styles.primary} disabled={!owner || !tradable || !budgetOk || !enough || minOut == null || busy} onClick={buy}>
              {owner ? `Buy ${outcome}` : "Connect wallet"}
            </button>
          </div>
          <p className={styles.muted}>
            One transaction: mint {budget != null && budgetOk ? fmtScaled(budget, 1_000_000n, 2) : "N"} YES+NO pairs from USDC, then swap the {outcome === "YES" ? "NO" : "YES"} half
            into {outcome} on the pool. Without an exact quote the minimum output uses the mid price, which ignores price impact; simulate first for larger orders.
          </p>
        </div>
      )}
    </section>
  );
}
