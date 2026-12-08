"use client";
// /embed?market=SYMBOL: chrome-free live card (mark price, ADL-risk odds for the current window,
// ADL count) for other sites to show in an <iframe>. The site chrome is hidden by <Chrome>; links
// open the full app in a new tab. Read-only, no wallet.

import { useEffect, useMemo, useState } from "react";
import { AstraeaMark } from "@/components/Logo";
import { ProbabilityBar } from "@/components/ui";
import { DEFAULT_MARKET, MARKET_SYMBOLS, POLL_MS } from "@/lib/config";
import { fmtPrice, fmtUsdc, fmtDuration } from "@/lib/format";
import { toMarketView } from "@/lib/accounts";
import { useNow, usePoll, useProgram } from "@/lib/hooks";
import { readUrlParam } from "@/lib/prefs";
import { marketPda } from "@/lib/pda";
import { loadMarketSummary, ppmPct } from "../markets/summary";
import styles from "./embed.module.css";

export function EmbedView() {
  const [symbol, setSymbol] = useState<string | null>(null);
  useEffect(() => {
    const s = (readUrlParam("market") ?? "").toUpperCase();
    setSymbol(MARKET_SYMBOLS.includes(s) ? s : DEFAULT_MARKET);
  }, []);
  const { program, connection } = useProgram();
  const address = useMemo(() => (symbol ? marketPda(symbol) : null), [symbol]);
  const now = useNow(1_000);
  const q = usePoll(
    address ? `embed:${address.toBase58()}` : null,
    async () => {
      const raw = await program.account.market.fetchNullable(address!);
      return raw ? loadMarketSummary({ program, connection }, toMarketView(address!, raw)) : null;
    },
    POLL_MS * 2,
  );
  const s = q.data;
  const appUrl = (path: string) => `${path}?market=${encodeURIComponent(symbol ?? "")}`;

  return (
    <div className={styles.root}>
      <div className={styles.card}>
        <div className={styles.head}>
          <a className={styles.brand} href={appUrl("/trade/")} target="_blank" rel="noopener noreferrer">
            <AstraeaMark size={22} /> Astraea · {symbol ?? "…"}
          </a>
        </div>
        {q.error && <div className="muted">Could not read the market: {q.error}</div>}
        {s === null && <div className="muted">Market {symbol} is not on this cluster.</div>}
        {s === undefined && !q.error && <div className="muted">Loading…</div>}
        {s && (
          <>
            <ProbabilityBar
              p1e6={s.probability1e6}
              maxScale1e6={s.probability1e6 !== null && s.probability1e6 > 100_000n ? 1_000_000n : 100_000n}
              label={s.window ? `ADL triggers in window #${s.window.windowId.toString()}` : "No risk window open"}
            />
            <div className={styles.grid}>
              <div>
                <div className={styles.label}>Mark</div>
                <div className={`${styles.value} num`}>{s.mark ? fmtPrice(s.mark.price, 2) : ""}</div>
              </div>
              <div>
                <div className={styles.label}>ADL events</div>
                <div className={`${styles.value} num`}>
                  {s.market.adlCount.toString()}
                  {s.market.adlInProgress ? " · live" : ""}
                </div>
              </div>
              <div>
                <div className={styles.label}>Insurance</div>
                <div className="num">{s.insurance === null ? "" : fmtUsdc(s.insurance, 0)}</div>
              </div>
              <div>
                <div className={styles.label}>Funding /h</div>
                <div className="num">{ppmPct(s.fundingPpmPerHour)}</div>
              </div>
            </div>
            <div className={styles.foot}>
              <span>{s.window && !s.window.resolved && s.window.endTs > now ? `window ends in ${fmtDuration(s.window.endTs - now)}` : "test funds"}</span>
              <a href={appUrl("/risk/")} target="_blank" rel="noopener noreferrer">
                Hedge it
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
