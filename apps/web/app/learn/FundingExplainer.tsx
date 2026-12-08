"use client";
// /learn: funding explained with a live slider. Uses @astraea/core (the program's formula):
// rate per hour = 1 bps of price x skew, skew = (long - short) / (long + short).
import { useState } from "react";
import { fundingAprPpm, fundingRatePpmPerHour, oiSkewPpm, projectedFunding } from "@astraea/core";
import { Card, KeyValues } from "@/components/ui";
import { fmtScaled, fmtSigned } from "@/lib/format";

const OI_TOTAL = 1_000_000_000n; // 1,000 units of open interest (1e6 base)
const PRICE = 100_000_000n; // $100
const SIZE = 10_000_000n; // a 10-unit (1,000 USDC) position

const pct = (ppm: bigint, d = 4) => `${ppm < 0n ? "-" : ""}${fmtScaled((ppm < 0n ? -ppm : ppm) * 100n, 1_000_000n, d)}%`;

export function FundingExplainer() {
  const [longPct, setLongPct] = useState(70);
  const oiLong = (OI_TOTAL * BigInt(longPct)) / 100n;
  const oiShort = OI_TOTAL - oiLong;
  const skew = oiSkewPpm(oiLong, oiShort);
  const rate = fundingRatePpmPerHour(oiLong, oiShort);
  const dayLong = projectedFunding("LONG", SIZE, PRICE, oiLong, oiShort, 86_400n);
  const dayShort = projectedFunding("SHORT", SIZE, PRICE, oiLong, oiShort, 86_400n);
  return (
    <Card title="Funding, explained">
      <p className="prose" style={{ marginTop: 0 }}>
        Perps have no expiry, so a small hourly payment keeps longs and shorts in balance: the heavier side pays the lighter side. On Astraea the rate is
        1 basis point of price per hour times the open-interest skew, so it is zero when both sides are equal and at most 0.01% per hour (87.6% a year)
        when everyone is on one side. It accrues every second and is settled when the position is next touched.
      </p>
      <label style={{ display: "grid", gap: 6, margin: "12px 0" }}>
        <span>
          Open interest that is long: <strong>{longPct}%</strong> (short {100 - longPct}%)
        </span>
        <input type="range" min={0} max={100} value={longPct} onChange={(e) => setLongPct(Number(e.target.value))} aria-label="Share of open interest that is long" />
      </label>
      <KeyValues
        rows={[
          ["Skew", pct(skew, 2)],
          ["Rate per hour", rate === 0n ? "0% (balanced)" : `${rate > 0n ? "longs" : "shorts"} pay ${pct(rate > 0n ? rate : -rate)}`],
          ["Annualised", pct(fundingAprPpm(oiLong, oiShort), 2)],
          ["1,000 USDC long, per day", `${fmtSigned(-dayLong, 4)} USDC`],
          ["1,000 USDC short, per day", `${fmtSigned(-dayShort, 4)} USDC`],
        ]}
      />
      <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Negative = you pay. Price fixed at $100 for the example; rounding always goes against the trader by at most 0.000001 USDC.</p>
    </Card>
  );
}
