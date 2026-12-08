"use client";
// Live on-chain summary per perp market (landing page and anywhere a compact overview helps).
import Link from "next/link";
import { MARKET_SYMBOLS } from "@/lib/config";
import { fmtBps, fmtPrice, fmtProb, fmtUsdc } from "@/lib/format";
import { useInsuranceFund, useMarkPrice, useMarket, useRiskWindow } from "@/lib/hooks";
import { Badge, Spinner } from "./ui";

function MarketTile({ symbol }: { symbol: string }) {
  const { data: market, loading, error, address } = useMarket(symbol);
  const mark = useMarkPrice(market);
  const ins = useInsuranceFund(address);
  const win = useRiskWindow(market);

  if (loading && market === undefined) {
    return (
      <div className="tile">
        <div className="tile-sym">{symbol}</div>
        <Spinner />
      </div>
    );
  }
  if (error || !market) {
    return (
      <div className="tile tile-off">
        <div className="tile-sym">{symbol}</div>
        <div className="tile-note">{error ? "RPC unavailable" : "Not initialised yet"}</div>
      </div>
    );
  }
  const p = win.data?.probability1e6 ?? null;
  return (
    <Link href="/ledger" className="tile">
      <div className="tile-row">
        <span className="tile-sym">{symbol}</span>
        <Badge>{market.adlRule === "QUEUE" ? "Queue" : "Pro-rata"}</Badge>
      </div>
      <div className="tile-price num">{mark.data ? fmtPrice(mark.data.price, 2) : ""}</div>
      <dl className="tile-kv">
        <div>
          <dt>P(ADL, this window)</dt>
          <dd className="num signal">{p == null ? "" : fmtProb(p)}</dd>
        </div>
        <div>
          <dt>MM add-on</dt>
          <dd className="num">{fmtBps(market.mmAddonBps)}</dd>
        </div>
        <div>
          <dt>Insurance</dt>
          <dd className="num">{ins.data ? fmtUsdc(ins.data.balance, 0) : ""}</dd>
        </div>
        <div>
          <dt>ADL events</dt>
          <dd className="num">{market.adlCount.toString()}</dd>
        </div>
      </dl>
    </Link>
  );
}

export function LiveStrip() {
  return (
    <div className="tiles">
      {MARKET_SYMBOLS.map((s) => (
        <MarketTile key={s} symbol={s} />
      ))}
    </div>
  );
}
