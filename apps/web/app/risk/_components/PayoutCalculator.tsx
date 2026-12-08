"use client";
// Insurance payout calculator: how much YES covers the PnL that ADL could take from you.
import { useEffect, useState } from "react";
import { fmtBpsPct, fmtProb, fmtScaled, fmtSigned, fmtUsdc, parseDecimal } from "@/lib/format";
import type { RiskSnapshot } from "../_lib/data";
import { expectedValue, planCover } from "../_lib/payout";
import styles from "../risk.module.css";

export function PayoutCalculator({ snap }: { snap: RiskSnapshot }) {
  const prob = snap.current?.prob1e6 ?? null;
  const pnl = snap.user?.positionPnl ?? null;
  const [exposureStr, setExposureStr] = useState("1000");
  const [coverStr, setCoverStr] = useState("100");
  const [priceStr, setPriceStr] = useState("");
  const [beliefStr, setBeliefStr] = useState("");
  const [touchedExposure, setTouchedExposure] = useState(false);

  // Default the exposure to the viewer's open profit (what ADL can take) once it is known.
  useEffect(() => {
    if (!touchedExposure && pnl != null && pnl > 0n) setExposureStr(fmtScaled(pnl, 1_000_000n, 2, false));
  }, [pnl, touchedExposure]);

  const exposure = parseDecimal(exposureStr, 6);
  const coverPct = parseDecimal(coverStr, 2); // percent with 2 dp == bps
  const priceOverride = priceStr.trim() === "" ? null : parseDecimal(priceStr, 4); // percent with 4 dp == 1e6 prob
  const price = priceOverride ?? prob;
  const belief = beliefStr.trim() === "" ? null : parseDecimal(beliefStr, 4);

  const valid = exposure != null && exposure >= 0n && coverPct != null && coverPct >= 0n && coverPct <= 10_000n && price != null && price > 0n && price <= 1_000_000n;
  const plan = valid ? planCover(exposure!, coverPct!, price!) : null;
  const ev = plan && belief != null && belief >= 0n && belief <= 1_000_000n ? expectedValue(plan.yesNeeded, plan.premium, belief) : null;

  return (
    <section className={styles.card} aria-labelledby="calc-title">
      <h2 id="calc-title" className={styles.cardTitle}>
        Insurance payout calculator
      </h2>
      <p className={styles.muted}>
        ADL only takes from profitable positions, up to their unrealised PnL. Each YES token pays 1 USDC if ADL runs on {snap.symbol} before the window closes.
      </p>
      <div className={styles.fieldRow}>
        <label className={styles.field}>
          PnL at risk
          <span className={styles.inputRow}>
            <input
              className={styles.input}
              inputMode="decimal"
              value={exposureStr}
              onChange={(e) => {
                setTouchedExposure(true);
                setExposureStr(e.target.value);
              }}
              aria-label="PnL at risk in USDC"
            />
            <span className={styles.unit}>USDC</span>
          </span>
        </label>
        <label className={styles.field}>
          Cover
          <span className={styles.inputRow}>
            <input className={styles.input} inputMode="decimal" value={coverStr} onChange={(e) => setCoverStr(e.target.value)} aria-label="Coverage percent" />
            <span className={styles.unit}>%</span>
          </span>
        </label>
        <label className={styles.field}>
          YES price
          <span className={styles.inputRow}>
            <input
              className={styles.input}
              inputMode="decimal"
              value={priceStr}
              placeholder={prob != null ? fmtScaled(prob * 100n, 1_000_000n, 2, false) : "e.g. 3"}
              onChange={(e) => setPriceStr(e.target.value)}
              aria-label="YES price percent"
            />
            <span className={styles.unit}>%</span>
          </span>
        </label>
        <label className={styles.field}>
          Your ADL odds (optional)
          <span className={styles.inputRow}>
            <input className={styles.input} inputMode="decimal" value={beliefStr} placeholder="e.g. 5" onChange={(e) => setBeliefStr(e.target.value)} aria-label="Your ADL probability percent" />
            <span className={styles.unit}>%</span>
          </span>
        </label>
      </div>
      {pnl != null && (
        <p className={styles.muted}>
          Your {snap.symbol} position: unrealised PnL {fmtSigned(pnl)} USDC at the last price{pnl <= 0n ? " (not ADL-exposed while in loss)" : ""}.
          {snap.user?.position && snap.user.position.adlTakenTotal > 0n && <> ADL has taken {fmtUsdc(snap.user.position.adlTakenTotal)} from it so far.</>}
          {touchedExposure && pnl > 0n && (
            <>
              {" "}
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => {
                  setTouchedExposure(false);
                  setExposureStr(fmtScaled(pnl, 1_000_000n, 2, false));
                }}
              >
                use it
              </button>
            </>
          )}
        </p>
      )}
      {plan ? (
        <div className={styles.quote}>
          <div className={styles.quoteRow}>
            <span>YES tokens needed</span>
            <span>{fmtScaled(plan.yesNeeded, 1_000_000n, 2)}</span>
          </div>
          <div className={styles.quoteRow}>
            <span>Premium at {fmtProb(price!, 2)}</span>
            <span>
              {fmtUsdc(plan.premium)} ({fmtBpsPct(plan.premiumBpsOfExposure)} of cover)
            </span>
          </div>
          <div className={styles.quoteRow}>
            <span>If ADL triggers</span>
            <span>
              receive {fmtUsdc(plan.yesNeeded)}, net {fmtSigned(plan.netIfAdl)} USDC
            </span>
          </div>
          <div className={styles.quoteRow}>
            <span>If no ADL</span>
            <span>lose the premium, {fmtSigned(plan.netIfNoAdl)} USDC</span>
          </div>
          <div className={styles.quoteRow}>
            <span>Break-even ADL probability</span>
            <span>{fmtProb(price!, 2)}</span>
          </div>
          {ev != null && (
            <div className={styles.quoteRow}>
              <span>Expected value at your odds</span>
              <span>{fmtSigned(ev)} USDC</span>
            </div>
          )}
        </div>
      ) : (
        <p className={styles.muted}>{price == null ? "Enter a YES price (no live price for this window)." : "Enter amounts to see the payout."}</p>
      )}
      <p className={styles.muted}>
        The payout is binary: it pays the full cover whether ADL takes a little or all of your PnL, and nothing otherwise. The premium uses the price you enter; a real buy pays more because of price
        impact, so use the exact quote in the trade panel.
      </p>
    </section>
  );
}
