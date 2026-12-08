"use client";
// Sell YES or NO back to USDC before resolution: swap part into the other side, redeem the pairs.
import { useState } from "react";
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { fmtProb, fmtScaled, fmtUsdc, parseDecimal } from "@/lib/format";
import type { RiskSnapshot } from "../_lib/data";
import { buildSellIxs, planSell, type Outcome } from "../_lib/tx";
import styles from "../risk.module.css";

export function SellPanel({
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
  const [amtStr, setAmtStr] = useState("");
  const [slipStr, setSlipStr] = useState("3");
  const row = snap.current;
  const pm = row?.pm ?? null;
  const prob = row?.prob1e6 ?? null;
  const held = row?.user ? (outcome === "YES" ? row.user.yes : row.user.no) : 0n;
  const amount = parseDecimal(amtStr, 6);
  const slip = parseDecimal(slipStr, 2);
  const slipOk = slip != null && slip >= 0n && slip <= 5_000n;
  const open = !!pm && !pm.resolved && !!row && !row.window.resolved && now < pm.endTs;
  const plan = amount != null && prob != null && slipOk ? planSell(amount, prob, outcome, slip!) : null;
  const tooMuch = amount != null && amount > held;
  const ok = open && !!owner && plan != null && plan.redeem > 0n && plan.swapIn > 0n && !tooMuch;

  if (!pm || !row) return null;
  return (
    <section className={styles.card} aria-labelledby="sell-title">
      <h2 id="sell-title" className={styles.cardTitle}>
        Sell before resolution
      </h2>
      <div className={styles.form}>
        <div className={styles.seg} role="radiogroup" aria-label="Outcome to sell">
          {(["YES", "NO"] as const).map((o) => (
            <button key={o} type="button" role="radio" aria-checked={outcome === o} className={outcome === o ? styles.segBtnActive : styles.segBtn} onClick={() => setOutcome(o)}>
              Sell {o}
              <small>you hold {row.user ? fmtScaled(o === "YES" ? row.user.yes : row.user.no, 1_000_000n, 4) : "0"}</small>
            </button>
          ))}
        </div>
        <div className={styles.fieldRow}>
          <label className={styles.field}>
            Amount
            <span className={styles.inputRow}>
              <input className={styles.input} inputMode="decimal" value={amtStr} onChange={(e) => setAmtStr(e.target.value)} aria-label={`${outcome} tokens to sell`} />
              <span className={styles.unit}>{outcome}</span>
            </span>
          </label>
          <label className={styles.field}>
            Max slippage
            <span className={styles.inputRow}>
              <input className={styles.input} inputMode="decimal" value={slipStr} onChange={(e) => setSlipStr(e.target.value)} aria-label="Slippage percent" />
              <span className={styles.unit}>%</span>
            </span>
          </label>
        </div>
        {held > 0n && (
          <button type="button" className={styles.linkBtn} onClick={() => setAmtStr(fmtScaled(held, 1_000_000n, 6, false))}>
            sell all
          </button>
        )}
        {plan && plan.redeem > 0n && (
          <div className={styles.quote} aria-live="polite">
            <div className={styles.quoteRow}>
              <span>You receive at least</span>
              <span>{fmtUsdc(plan.redeem)}</span>
            </div>
            <div className={styles.quoteRow}>
              <span>Price per token (mid)</span>
              <span>{prob != null ? fmtProb(outcome === "YES" ? prob : 1_000_000n - prob, 2) : ""}</span>
            </div>
          </div>
        )}
        {tooMuch && <p className={styles.error}>You hold only {fmtScaled(held, 1_000_000n, 4)} {outcome}.</p>}
        {!slipOk && <p className={styles.error}>Slippage must be 0 to 50%.</p>}
        {!open && <p className={styles.muted}>Trading has closed for this window; claim after resolution instead.</p>}
        <button type="button" className={styles.primary} disabled={!ok || busy} onClick={() => plan && void runTx(`Sell ${outcome}`, () => buildSellIxs(connection, pm, owner!, outcome, plan.swapIn, plan.redeem))}>
          {owner ? `Sell ${outcome}` : "Connect wallet"}
        </button>
        <p className={styles.muted}>Any tokens left over from rounding stay in your wallet and can be redeemed as pairs or claimed later.</p>
      </div>
    </section>
  );
}
