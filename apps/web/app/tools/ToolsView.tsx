"use client";
// /tools: planning calculators. Every number comes from @astraea/core (the program's math mirrored
// in TypeScript, bigint fixed-point), prefilled from the selected market's live parameters.
import { useMemo, useState, type ReactNode } from "react";
import {
  DEFAULT_RISK_PARAMS,
  FEE_INS_BASE_BPS,
  FEE_INS_MAX_BPS,
  IM_BASE_BPS,
  MM_ADDON_MAX_BPS,
  MM_BASE_BPS,
  P0,
  TAKER_FEE_BPS,
  candidateLeverage1e6,
  equity as equityOf,
  fundingAprPpm,
  fundingRatePpmPerHour,
  liquidationDistanceBps,
  maintenanceMargin,
  marginToReachHealth,
  initialMargin,
  insuranceFeeShareBps,
  leverageOf,
  notional as notionalOf,
  proRataWeight,
  queueScore,
  sizeForRisk,
  targetAddonBps,
  unrealizedPnl,
  yesHedgeSize,
  yesValue,
  type Side,
} from "@astraea/core";
import { Card, Field, KeyValues, MarketPicker, Notice, PageHeader, Segmented } from "@/components/ui";
import { fmtBpsPct, fmtLeverage, fmtPrice, fmtProb, fmtScaled, fmtSigned, fmtSize, fmtUsdc, parseDecimal } from "@/lib/format";
import { useMarket, useMarkPrice } from "@/lib/hooks";
import { useSelectedMarket } from "@/lib/prefs";
import { liquidationPrice, takerFee } from "../trade/math";

const SIDES = [
  { value: "LONG" as const, label: "Long", tone: "pos" as const },
  { value: "SHORT" as const, label: "Short", tone: "neg" as const },
];

/** Decimal input bound to a string; `value` is the parsed 1e6 bigint (null when invalid). */
function useNum(initial: string, decimals = 6): [string, (s: string) => void, bigint | null] {
  const [s, set] = useState(initial);
  return [s, set, useMemo(() => parseDecimal(s, decimals), [s, decimals])];
}

function Out({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return <KeyValues rows={rows} />;
}

/** `mark` (decimal string) times pct/100, as a 2-decimal string (bigint math, no float noise). */
function scaled(mark: string, pct: bigint): string {
  const m = parseDecimal(mark);
  return m === null ? "" : fmtScaled((m * pct) / 100n, 1_000_000n, 2, false);
}

const pctToProb = (pct: bigint | null): bigint | null => (pct === null ? null : pct / 100n); // "2.5" (1e6) → 25_000 (1e6 = 100%)

// ------------------------------------------------------------------ 1. PnL at a target price

function PnlCalc({ mark, feeBps }: { mark: string; feeBps: bigint }) {
  const [side, setSide] = useState<Side>("LONG");
  const [entryS, setEntry, entry] = useNum(mark);
  const [sizeS, setSize, size] = useNum("1");
  const [targetS, setTarget, target] = useNum(mark);
  const [marginS, setMargin, margin] = useNum("100");
  const ok = entry !== null && size !== null && target !== null && entry > 0n && size > 0n && target > 0n;
  const pnl = ok ? unrealizedPnl(side, size, entry, target) : null;
  const fees = ok ? takerFee(size, entry, feeBps) + takerFee(size, target, feeBps) : null;
  const net = pnl !== null && fees !== null ? pnl - fees : null;
  return (
    <Card title="PnL at a target price">
      <Segmented value={side} options={SIDES} onChange={setSide} />
      <div className="grid-2" style={{ gap: 10, marginTop: 10 }}>
        <Field label="Entry price" inputMode="decimal" value={entryS} onChange={(e) => setEntry(e.target.value)} />
        <Field label="Size" inputMode="decimal" value={sizeS} onChange={(e) => setSize(e.target.value)} />
        <Field label="Target price" inputMode="decimal" value={targetS} onChange={(e) => setTarget(e.target.value)} />
        <Field label="Margin" suffix="USDC" inputMode="decimal" value={marginS} onChange={(e) => setMargin(e.target.value)} />
      </div>
      {ok ? (
        <Out
          rows={[
            ["Gross PnL", fmtSigned(pnl!)],
            [`Taker fees (open + close, ${fmtBpsPct(feeBps)})`, fmtUsdc(fees!)],
            ["Net PnL", fmtSigned(net!)],
            ["Return on margin", margin && margin > 0n ? `${fmtScaled((net! * 100_000_000n) / margin, 1_000_000n, 2)}%` : ""],
            ["Price move", `${fmtScaled(((target! - entry!) * 100_000_000n) / entry!, 1_000_000n, 2)}%`],
          ]}
        />
      ) : (
        <Notice>Enter positive entry, size and target.</Notice>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ 2. Liquidation price

function LiqCalc({ mark, mmBps }: { mark: string; mmBps: bigint }) {
  const [side, setSide] = useState<Side>("LONG");
  const [entryS, setEntry, entry] = useNum(mark);
  const [sizeS, setSize, size] = useNum("1");
  const [levS, setLev, lev] = useNum("5");
  const ok = entry !== null && size !== null && lev !== null && entry > 0n && size > 0n && lev >= 1_000_000n;
  const notional = ok ? notionalOf(size, entry) : 0n;
  const margin = ok ? (notional * 1_000_000n) / lev : 0n;
  const at = (bps: bigint) => (ok ? liquidationPrice(side, size, entry, margin, bps) : null);
  const worst = MM_BASE_BPS + MM_ADDON_MAX_BPS;
  const show = (p: bigint | null) => (p === null ? "" : p === 0n ? "none (cannot be liquidated by price)" : fmtPrice(p, 4));
  const dist = (p: bigint | null) => (p && entry ? `${fmtScaled(((p - entry) * 100_000_000n) / entry, 1_000_000n, 2)}%` : "");
  return (
    <Card title="Liquidation price">
      <Segmented value={side} options={SIDES} onChange={setSide} />
      <div className="grid-2" style={{ gap: 10, marginTop: 10 }}>
        <Field label="Entry price" inputMode="decimal" value={entryS} onChange={(e) => setEntry(e.target.value)} />
        <Field label="Size" inputMode="decimal" value={sizeS} onChange={(e) => setSize(e.target.value)} />
        <Field label="Leverage" suffix="x" inputMode="decimal" value={levS} onChange={(e) => setLev(e.target.value)} hint={`max ${(10_000 / Number(IM_BASE_BPS)).toFixed(0)}x at the default initial margin`} />
      </div>
      {ok ? (
        <Out
          rows={[
            ["Margin", fmtUsdc(margin)],
            [`At base maintenance (${fmtBpsPct(MM_BASE_BPS)})`, `${show(at(MM_BASE_BPS))} (${dist(at(MM_BASE_BPS))})`],
            [`At today's maintenance (${fmtBpsPct(mmBps)})`, `${show(at(mmBps))} (${dist(at(mmBps))})`],
            [`At the maximum risk add-on (${fmtBpsPct(worst)})`, `${show(at(worst))} (${dist(at(worst))})`],
          ]}
        />
      ) : (
        <Notice>Enter positive entry and size, and leverage of at least 1x.</Notice>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ 3. ADL score

function AdlScoreCalc({ mark }: { mark: string }) {
  const [side, setSide] = useState<Side>("LONG");
  const [entryS, setEntry, entry] = useNum(mark);
  const [markS, setMark, markP] = useNum(scaled(mark, 110n));
  const [sizeS, setSize, size] = useNum("1");
  const [marginS, setMargin, margin] = useNum("20");
  const ok = entry !== null && markP !== null && size !== null && margin !== null && entry > 0n && markP > 0n && size > 0n && margin > 0n;
  const pnl = ok ? unrealizedPnl(side, size, entry, markP) : 0n;
  const cand = ok && pnl > 0n ? { key: "00", pnl, margin, equity: margin + pnl, notional: notionalOf(size, markP) } : null;
  return (
    <Card title="ADL score of a position">
      <Segmented value={side} options={SIDES} onChange={setSide} />
      <div className="grid-2" style={{ gap: 10, marginTop: 10 }}>
        <Field label="Entry price" inputMode="decimal" value={entryS} onChange={(e) => setEntry(e.target.value)} />
        <Field label="Mark price" inputMode="decimal" value={markS} onChange={(e) => setMark(e.target.value)} />
        <Field label="Size" inputMode="decimal" value={sizeS} onChange={(e) => setSize(e.target.value)} />
        <Field label="Margin" suffix="USDC" inputMode="decimal" value={marginS} onChange={(e) => setMargin(e.target.value)} />
      </div>
      {!ok ? (
        <Notice>Enter positive prices, size and margin.</Notice>
      ) : !cand ? (
        <Notice tone="ok">This position is not in profit, so ADL cannot touch it.</Notice>
      ) : (
        <Out
          rows={[
            ["Unrealised PnL", fmtSigned(cand.pnl)],
            ["Effective leverage (notional / equity)", fmtLeverage(candidateLeverage1e6(cand))],
            ["Queue score = (PnL / margin) × leverage", fmtScaled(queueScore(cand), 1_000_000n, 4)],
            ["Pro-rata weight = PnL × leverage", fmtScaled(proRataWeight(cand), 1_000_000n, 4)],
          ]}
        />
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>
        Higher score = earlier in the Queue; higher weight = larger share of the shortfall under pro-rata. Compare with the live order on the ledger.
      </p>
    </Card>
  );
}

// ------------------------------------------------------------------ 4. Funding

function FundingCalc({ mark, oiLong, oiShort }: { mark: string; oiLong: string; oiShort: string }) {
  const [side, setSide] = useState<Side>("LONG");
  const [longS, setLong, long] = useNum(oiLong);
  const [shortS, setShort, short] = useNum(oiShort);
  const [notS, setNot, notional] = useNum(scaled(mark, 100n) || "100");
  const [hoursS, setHours, hours] = useNum("24", 0);
  const ok = long !== null && short !== null && notional !== null && hours !== null && long >= 0n && short >= 0n && notional > 0n && hours > 0n;
  const ratePpm = ok ? fundingRatePpmPerHour(long, short) : 0n;
  // positive rate = longs pay; cost for this side (positive = you pay)
  const cost = ok ? ((side === "LONG" ? 1n : -1n) * notional * ratePpm * hours) / 1_000_000n : 0n;
  return (
    <Card title="Funding over a holding period">
      <Segmented value={side} options={SIDES} onChange={setSide} />
      <div className="grid-2" style={{ gap: 10, marginTop: 10 }}>
        <Field label="Open interest, long" inputMode="decimal" value={longS} onChange={(e) => setLong(e.target.value)} />
        <Field label="Open interest, short" inputMode="decimal" value={shortS} onChange={(e) => setShort(e.target.value)} />
        <Field label="Your notional" suffix="USDC" inputMode="decimal" value={notS} onChange={(e) => setNot(e.target.value)} />
        <Field label="Hours held" inputMode="numeric" value={hoursS} onChange={(e) => setHours(e.target.value)} />
      </div>
      {ok ? (
        <Out
          rows={[
            ["Rate per hour", ratePpm === 0n ? "0% (balanced)" : `${ratePpm > 0n ? "longs" : "shorts"} pay ${fmtScaled((ratePpm < 0n ? -ratePpm : ratePpm) * 100n, 1_000_000n, 4)}%`],
            [cost >= 0n ? "You pay" : "You receive", fmtUsdc(cost < 0n ? -cost : cost)],
            ["Annualised (APR)", `${fmtScaled(fundingAprPpm(long!, short!) * 100n, 1_000_000n, 2)}%`],
          ]}
        />
      ) : (
        <Notice>Enter open interest, a positive notional and whole hours.</Notice>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Assumes the skew stays the same; the heavier side pays the lighter side, at most 0.01% per hour at full skew.</p>
    </Card>
  );
}

// ------------------------------------------------------------------ 4b. Margin rescue

function RescueCalc({ mark, mmBps }: { mark: string; mmBps: bigint }) {
  const [side, setSide] = useState<Side>("LONG");
  const [entryS, setEntry, entry] = useNum(mark);
  const [sizeS, setSize, size] = useNum("1");
  const [marginS, setMargin, margin] = useNum(scaled(mark, 15n) || "15");
  const [markS, setMark, markP] = useNum(scaled(mark, 94n) || "94");
  const ok = entry !== null && size !== null && margin !== null && markP !== null && entry > 0n && size > 0n && margin >= 0n && markP > 0n;
  const pnl = ok ? unrealizedPnl(side, size, entry, markP) : 0n;
  const eq = ok ? equityOf(margin, pnl, 0n) : 0n;
  const maint = ok ? maintenanceMargin(size, markP, mmBps) : 0n;
  const liq = ok ? liquidationPrice(side, size, entry, margin, mmBps) : null;
  const dist = ok ? liquidationDistanceBps(side, markP, liq) : null;
  const need = (bps: bigint) => {
    const n = ok ? marginToReachHealth(eq, maint, bps) : null;
    return n === null ? "" : n === 0n ? "already there" : `+${fmtUsdc(n)}`;
  };
  return (
    <Card title="Margin rescue: how much to add">
      <Segmented value={side} options={SIDES} onChange={setSide} />
      <div className="grid-2" style={{ gap: 10, marginTop: 10 }}>
        <Field label="Entry price" inputMode="decimal" value={entryS} onChange={(e) => setEntry(e.target.value)} />
        <Field label="Size" inputMode="decimal" value={sizeS} onChange={(e) => setSize(e.target.value)} />
        <Field label="Margin" suffix="USDC" inputMode="decimal" value={marginS} onChange={(e) => setMargin(e.target.value)} />
        <Field label="Mark price now" inputMode="decimal" value={markS} onChange={(e) => setMark(e.target.value)} />
      </div>
      {ok ? (
        <Out
          rows={[
            ["Equity / maintenance", `${fmtUsdc(eq)} / ${fmtUsdc(maint)}${maint > 0n ? ` (health ${(Number((eq * 100n) / maint) / 100).toFixed(2)}x)` : ""}`],
            ["Liquidation price", liq === null || liq === 0n ? "none" : fmtPrice(liq, 4)],
            ["Distance from mark", dist === null ? "" : dist <= 0n ? "at or past liquidation" : `${fmtScaled(dist, 100n, 2)}%`],
            ["Add for 1.5x health", need(15_000n)],
            ["Add for 2x health", need(20_000n)],
            ["Add for 3x health", need(30_000n)],
          ]}
        />
      ) : (
        <Notice>Enter positive prices and size, and a margin of 0 or more.</Notice>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Uses today&apos;s maintenance rate ({fmtBpsPct(mmBps)}) and ignores funding owed. On /trade the same buttons deposit for you.</p>
    </Card>
  );
}

// ------------------------------------------------------------------ 5. Risk engine curve

function RiskCurve() {
  const [pS, setP, pPct] = useNum("5");
  const p = pctToProb(pPct);
  const ok = p !== null && p >= 0n && p <= 1_000_000n;
  const addon = ok ? targetAddonBps(p, P0, MM_ADDON_MAX_BPS) : 0n;
  const share = ok ? insuranceFeeShareBps(p, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS) : 0n;
  const W = 300;
  const H = 110;
  const pts = Array.from({ length: 51 }, (_, i) => {
    const prob = BigInt(i) * 20_000n; // 0..100%
    return { x: (i / 50) * W, y: H - (Number(targetAddonBps(prob, P0, MM_ADDON_MAX_BPS)) / Number(MM_ADDON_MAX_BPS)) * (H - 10) - 5 };
  });
  const cx = ok ? (Number(p) / 1_000_000) * W : 0;
  const cy = ok ? H - (Number(addon) / Number(MM_ADDON_MAX_BPS)) * (H - 10) - 5 : 0;
  return (
    <Card title="Risk engine: probability → margin">
      <Field label="Implied ADL probability (TWAP)" suffix="%" inputMode="decimal" value={pS} onChange={(e) => setP(e.target.value)} />
      <svg viewBox={`0 0 ${W} ${H}`} className="spark" style={{ height: 120, marginTop: 10 }} role="img" aria-label="Maintenance add-on as a function of probability">
        <line x1={0} y1={H - 5} x2={W} y2={H - 5} stroke="var(--border)" />
        <line x1={(Number(P0) / 1_000_000) * W} y1={0} x2={(Number(P0) / 1_000_000) * W} y2={H} stroke="var(--border-strong)" strokeDasharray="3 3" />
        <polyline fill="none" stroke="var(--gold)" strokeWidth={2} points={pts.map((q) => `${q.x},${q.y}`).join(" ")} />
        {ok && <circle cx={cx} cy={cy} r={4} fill="var(--accent)" />}
      </svg>
      {ok ? (
        <Out
          rows={[
            ["Target maintenance add-on", `${fmtBpsPct(addon)} (cap ${fmtBpsPct(MM_ADDON_MAX_BPS)})`],
            ["Maintenance margin after ramp-up", fmtBpsPct(MM_BASE_BPS + addon)],
            ["Share of fees to insurance", fmtBpsPct(share)],
            ["Time to reach it from 0", `${((Number(addon) + Number(DEFAULT_RISK_PARAMS.maxAddonStepBps) - 1) / Number(DEFAULT_RISK_PARAMS.maxAddonStepBps)) | 0} step(s) of 5 min`],
          ]}
        />
      ) : (
        <Notice>Enter a probability from 0 to 100.</Notice>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>No surcharge below {fmtProb(P0)} (dashed line); linear up to the cap at 100%.</p>
    </Card>
  );
}

// ------------------------------------------------------------------ 6. ADL insurance (YES)

function InsuranceCalc() {
  const [coverS, setCover, cover] = useNum("100");
  const [pS, setP, pPct] = useNum("3");
  const [qS, setQ, qPct] = useNum("5");
  const p = pctToProb(pPct);
  const q = pctToProb(qPct);
  const ok = cover !== null && p !== null && q !== null && cover > 0n && p > 0n && p < 1_000_000n && q >= 0n && q <= 1_000_000n;
  const n = ok ? yesHedgeSize(cover, p) : null;
  const v = ok && n !== null ? yesValue(n, p, q) : null;
  return (
    <Card title="ADL insurance: how much YES">
      <div className="grid-2" style={{ gap: 10 }}>
        <Field label="Profit to protect" suffix="USDC" inputMode="decimal" value={coverS} onChange={(e) => setCover(e.target.value)} />
        <Field label="YES price (market)" suffix="%" inputMode="decimal" value={pS} onChange={(e) => setP(e.target.value)} />
        <Field label="Your own estimate" suffix="%" inputMode="decimal" value={qS} onChange={(e) => setQ(e.target.value)} />
      </div>
      {ok && n !== null && v ? (
        <Out
          rows={[
            ["YES tokens to buy", fmtSize(n, 2)],
            ["Premium (cost)", fmtUsdc(v.cost)],
            ["If ADL triggers: net", fmtSigned(v.netIfYes)],
            ["If not: net", fmtSigned(v.netIfNo)],
            ["Expected value at your estimate", fmtSigned(v.expected)],
          ]}
        />
      ) : (
        <Notice>Enter a positive amount and a YES price between 0 and 100%.</Notice>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Each YES token pays 1 USDC if ADL triggers in the window. Pool fees and price impact are not included; /risk quotes the real swap.</p>
    </Card>
  );
}

// ------------------------------------------------------------------ 7. Sizing by risk

function SizingCalc({ mark, imBps }: { mark: string; imBps: bigint }) {
  const [riskS, setRisk, risk] = useNum("20");
  const [entryS, setEntry, entry] = useNum(mark);
  const [stopS, setStop, stop] = useNum(scaled(mark, 95n));
  const [marginS, setMargin, margin] = useNum("100");
  const ok = risk !== null && entry !== null && stop !== null && margin !== null && entry > 0n && stop > 0n && margin > 0n;
  const size = ok ? sizeForRisk(risk, entry, stop) : null;
  const lev = size !== null && ok ? leverageOf(size, entry, margin) : null;
  const im = size !== null && ok ? initialMargin(size, entry, imBps) : null;
  return (
    <Card title="Position size from risk">
      <div className="grid-2" style={{ gap: 10 }}>
        <Field label="Max loss at stop" suffix="USDC" inputMode="decimal" value={riskS} onChange={(e) => setRisk(e.target.value)} />
        <Field label="Margin to post" suffix="USDC" inputMode="decimal" value={marginS} onChange={(e) => setMargin(e.target.value)} />
        <Field label="Entry price" inputMode="decimal" value={entryS} onChange={(e) => setEntry(e.target.value)} />
        <Field label="Stop price" inputMode="decimal" value={stopS} onChange={(e) => setStop(e.target.value)} hint="Astraea has no on-chain stop orders; this sizes a manual exit" />
      </div>
      {ok && size !== null ? (
        <Out
          rows={[
            ["Direction", stop! < entry! ? "long (stop below entry)" : "short (stop above entry)"],
            ["Size", fmtSize(size)],
            ["Notional", fmtUsdc(notionalOf(size, entry!))],
            ["Leverage on that margin", lev !== null ? fmtLeverage(lev) : ""],
            ["Initial margin required", im !== null ? `${fmtUsdc(im)}${margin! < im ? " (more than your margin)" : ""}` : ""],
          ]}
        />
      ) : (
        <Notice>Enter a loss amount, margin, and different entry and stop prices.</Notice>
      )}
    </Card>
  );
}

export function ToolsView() {
  const [symbol, setSymbol] = useSelectedMarket();
  const market = useMarket(symbol);
  const mark = useMarkPrice(market.data ?? null);
  const m = market.data;
  // Prefill strings (inputs keep the user's edits once typed; the key resets them on market change).
  const markStr = mark.data ? fmtScaled(mark.data.price, 1_000_000n, 2, false) : "100";
  const key = `${symbol}:${mark.data ? "live" : "default"}`;
  return (
    <div className="stack">
      <PageHeader title="Calculators">
        Work out PnL, liquidation price, ADL exposure, funding, the margin surcharge and ADL insurance before you trade. Prefilled from the live {symbol} market when it is readable.
      </PageHeader>
      <div className="row">
        <MarketPicker value={symbol} onChange={setSymbol} />
        <span className="muted" style={{ fontSize: 13 }}>
          {mark.data ? `mark ${fmtPrice(mark.data.price, 2)}` : "no live price: using 100"}
          {m ? ` · maintenance ${fmtBpsPct(m.mmEffectiveBps)} · fee ${fmtBpsPct(m.takerFeeBps)}` : ""}
        </span>
      </div>
      <div className="grid-2" key={key}>
        <PnlCalc mark={markStr} feeBps={m?.takerFeeBps ?? TAKER_FEE_BPS} />
        <LiqCalc mark={markStr} mmBps={m?.mmEffectiveBps ?? MM_BASE_BPS} />
        <AdlScoreCalc mark={markStr} />
        <FundingCalc mark={markStr} oiLong={m ? fmtScaled(m.openInterestLong, 1_000_000n, 4, false) : "10"} oiShort={m ? fmtScaled(m.openInterestShort, 1_000_000n, 4, false) : "6"} />
        <RiskCurve />
        <InsuranceCalc />
        <SizingCalc mark={markStr} imBps={m?.imBps ?? IM_BASE_BPS} />
        <RescueCalc mark={markStr} mmBps={m?.mmEffectiveBps ?? MM_BASE_BPS} />
      </div>
    </div>
  );
}
