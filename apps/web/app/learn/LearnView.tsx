"use client";
// /learn: plain-language guide (glossary, how a cascade flows, FAQ) plus a live example that runs
// the real allocation code (@astraea/core `allocate`) on five sample winners.
import { useMemo, useState } from "react";
import Link from "next/link";
import { allocate, queueScore, proRataWeight, type AdlRule, type Candidate } from "@astraea/core";
import { Card, Field, Notice, PageHeader, Segmented } from "@/components/ui";
import { fmtScaled, fmtUsdc, parseDecimal } from "@/lib/format";
import { FundingExplainer } from "./FundingExplainer";

const U = 1_000_000n;

/** Five sample profitable positions (quote 1e6). Keys are fixed hex so ties break deterministically. */
const SAMPLE: { name: string; c: Candidate }[] = [
  { name: "Whale, 2x", c: { key: "01".padEnd(64, "0"), pnl: 4_000n * U, margin: 10_000n * U, equity: 14_000n * U, notional: 28_000n * U } },
  { name: "Degen, 20x", c: { key: "02".padEnd(64, "0"), pnl: 900n * U, margin: 150n * U, equity: 1_050n * U, notional: 21_000n * U } },
  { name: "Swing, 5x", c: { key: "03".padEnd(64, "0"), pnl: 1_500n * U, margin: 2_000n * U, equity: 3_500n * U, notional: 17_500n * U } },
  { name: "Small, 10x", c: { key: "04".padEnd(64, "0"), pnl: 120n * U, margin: 100n * U, equity: 220n * U, notional: 2_200n * U } },
  { name: "Hedged, 1x", c: { key: "05".padEnd(64, "0"), pnl: 300n * U, margin: 5_000n * U, equity: 5_300n * U, notional: 5_300n * U } },
];

const GLOSSARY: [string, string][] = [
  ["Perpetual future (perp)", "A futures contract without expiry. You post margin and hold a long or short position; gains and losses settle against other traders."],
  ["Isolated margin", "Each position has its own margin. A loss on one market cannot drain another."],
  ["Maintenance margin", "The equity a position must keep. Below it the position can be liquidated by anyone. On Astraea it is a base 5% plus a risk add-on of up to 3%."],
  ["Liquidation", "Closing an under-margined position at the oracle price. What is left of its margin goes to the insurance fund."],
  ["Bad debt / shortfall", "When a position is closed below its bankruptcy price, its loss exceeds its margin. The missing amount must come from somewhere."],
  ["Insurance fund", "A per-market pool that pays bad debt first. It is fed by liquidations and a share of trading fees."],
  ["Auto-deleveraging (ADL)", "If the insurance fund cannot cover the shortfall, profitable traders on the other side give up part of their profit, in an order set by the market's ADL rule."],
  ["Queue rule", "The industry baseline: rank winners by (PnL / margin) × leverage and take from the top until the shortfall is covered."],
  ["Pro-rata (risk-aware) rule", "Spread the shortfall over all winners in proportion to PnL × leverage, never taking more than a winner's profit."],
  ["Socialised loss", "If all winners together do not have enough profit, the rest is written off explicitly and logged on chain."],
  ["ADL-risk market", "A 24-hour YES/NO market on the pm-AMM: will ADL trigger on this perp before the window ends? It resolves from program state only."],
  ["TWAP", "Time-weighted average of the YES price over 30 minutes. A short spike barely moves it, so it is hard to manipulate."],
  ["Risk add-on", "Extra maintenance margin derived from the TWAP: zero below 2%, rising linearly to 3% at 100%, moving at most 0.25% every 5 minutes."],
  ["Funding", "A small hourly payment from the heavier side of open interest to the lighter side, at most 0.01% per hour at full skew."],
];

const FAQ: [string, string][] = [
  ["Is this real money?", "No. Astraea uses test USDC from the built-in faucet. Nothing here is financial advice."],
  ["Who decides whether a risk market resolves YES?", "Nobody. The program records the time of the first ADL event in each window and resolves YES only if it falls inside the window. The market authority is a program address, so no person can pick the outcome."],
  ["Can the margin surcharge jump suddenly?", "No. It follows a 30-minute TWAP, is capped at 3%, and moves at most 0.25 percentage points every 5 minutes."],
  ["Why would I buy YES?", "If you hold a large profitable position, you are first in line to be deleveraged in a crash. YES pays 1 USDC per token if ADL happens, which offsets what ADL takes from you."],
  ["What happens when the oracle is stale?", "Prices older than 30 s or with confidence wider than 0.5% are rejected. No liquidation or ADL can run on a rejected price; an ADL event keeps the price frozen when it started."],
  ["Where do prices come from?", "Every market is priced by the keeper from free public spot prices: Coinbase, or Kraken for JUP. Each price is checked against the other exchange and is not published when they disagree by more than 5%. The program rejects any price older than 30 seconds, so nothing trades or liquidates on a stale mark."],
];

export function LearnView() {
  const [rule, setRule] = useState<AdlRule>("QUEUE");
  const [shortS, setShortS] = useState("2000");
  const shortfall = parseDecimal(shortS) ?? 0n;
  const result = useMemo(() => {
    if (shortfall <= 0n) return null;
    try {
      return { queue: allocate("QUEUE", SAMPLE.map((s) => s.c), shortfall), pro: allocate("PRO_RATA_RISK", SAMPLE.map((s) => s.c), shortfall) };
    } catch {
      return null;
    }
  }, [shortfall]);
  const shown = result ? (rule === "QUEUE" ? result.queue : result.pro) : null;
  const totalPnl = SAMPLE.reduce((a, s) => a + s.c.pnl, 0n);

  return (
    <div className="stack">
      <PageHeader title="How ADL works on Astraea">
        A short guide to auto-deleveraging, the two allocation rules, the ADL-risk markets and the risk engine. The example below runs the same code as the program.
      </PageHeader>

      <Card title="A cascade, step by step">
        <div className="prose">
          <ol>
            <li>The price gaps. A levered position falls below maintenance and anyone can call <code>liquidate</code>.</li>
            <li>Closed past its bankruptcy price, it leaves bad debt. The insurance fund pays what it can.</li>
            <li>If the fund runs dry, <code>liquidate</code> opens an ADL event with the price frozen, and the market&apos;s ADL counter goes up.</li>
            <li>
              Batched <code>adl_step</code> calls take profit from winners on the other side, in the order of the market&apos;s rule, until exactly the shortfall is covered (or
              socialised if winners do not have enough).
            </li>
            <li>The ADL-risk window for that market now resolves YES: insurance buyers are paid.</li>
          </ol>
          <p>
            Before any of this, if traders think ADL is getting likely they bid up YES. The TWAP of that price raises maintenance margin and the insurance share of fees, so the
            venue de-risks ahead of the cascade.
          </p>
        </div>
      </Card>

      <Card title="Interactive example: who pays for a shortfall?">
        <div className="row" style={{ marginBottom: 12 }}>
          <Segmented
            value={rule}
            options={[
              { value: "QUEUE", label: "Queue" },
              { value: "PRO_RATA_RISK", label: "Pro-rata" },
            ]}
            onChange={setRule}
          />
          <div style={{ width: 220 }}>
            <Field label="Shortfall to cover" suffix="USDC" inputMode="decimal" value={shortS} onChange={(e) => setShortS(e.target.value)} />
          </div>
          <span className="muted" style={{ fontSize: 13 }}>Winners hold {fmtUsdc(totalPnl, 0)} of profit in total.</span>
        </div>
        {!shown ? (
          <Notice>Enter a positive shortfall.</Notice>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Winner</th>
                  <th className="r">Profit</th>
                  <th className="r">Queue score</th>
                  <th className="r">Pro-rata weight</th>
                  <th className="r">Taken (Queue)</th>
                  <th className="r">Taken (pro-rata)</th>
                  <th className="r">Share of profit taken ({rule === "QUEUE" ? "Queue" : "pro-rata"})</th>
                </tr>
              </thead>
              <tbody>
                {SAMPLE.map((s, i) => {
                  const tq = result!.queue.allocations[i]!.take;
                  const tp = result!.pro.allocations[i]!.take;
                  const t = shown.allocations[i]!.take;
                  return (
                    <tr key={s.name} className={t > 0n ? "hl" : undefined}>
                      <td>{s.name}</td>
                      <td className="r num">{fmtUsdc(s.c.pnl, 0)}</td>
                      <td className="r num">{fmtScaled(queueScore(s.c), U, 2)}</td>
                      <td className="r num">{fmtScaled(proRataWeight(s.c), U, 0)}</td>
                      <td className="r num">{fmtUsdc(tq)}</td>
                      <td className="r num">{fmtUsdc(tp)}</td>
                      <td className="r num">{fmtScaled((t * 100n * U) / s.c.pnl, U, 1)}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="muted" style={{ fontSize: 13, marginTop: 8 }}>
              Taken: {fmtUsdc(shown.totalTaken)} · socialised: {fmtUsdc(shown.socialized)} · conservation holds: taken + socialised = shortfall ={" "}
              {fmtUsdc(shown.totalTaken + shown.socialized)}. Queue hits the most levered winners hardest; pro-rata spreads it. See a full cascade on{" "}
              <Link href="/replay">/replay</Link>.
            </p>
          </div>
        )}
      </Card>

      <FundingExplainer />

      <Card title="Glossary">
        <dl className="prose">
          {GLOSSARY.map(([t, d]) => (
            <div key={t}>
              <dt>{t}</dt>
              <dd>{d}</dd>
            </div>
          ))}
        </dl>
      </Card>

      <Card title="FAQ">
        <dl className="prose">
          {FAQ.map(([t, d]) => (
            <div key={t}>
              <dt>{t}</dt>
              <dd>{d}</dd>
            </div>
          ))}
        </dl>
        <p className="muted" style={{ fontSize: 13, marginTop: 12 }}>
          Try the numbers yourself on <Link href="/tools">the calculators</Link>.
        </p>
      </Card>
    </div>
  );
}
