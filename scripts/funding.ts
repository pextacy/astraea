/**
 * Read-only funding overview per market: open interest, skew, hourly rate, APR, the live funding
 * index (stored index + accrual since last_funding_ts at the current mark, exactly what the program
 * accrues on its next touch) and the projected index drift over 1 h / 24 h if OI stays put.
 * With --owner, also that wallet's position funding owed now (positive = the trader pays).
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm funding [--market SOL-PERP] [--owner <pubkey>] [--json] [--config <path>] [--rpc <url>]
 * Exit code 0 = read ok, 1 = RPC/decode failure or program not deployed.
 */
import { parseArgs } from "node:util";
import { fundingIndexDelta, fundingOwed, fundingRatePpmPerHour, oiSkewPpm } from "@astraea/core";
import { fetchMarkets } from "./lib/markets.js";
import { CHAIN_FLAGS, marksOf, openChain, pubkeyArg } from "./lib/chain.js";
import { fmt, getAccountsChunked, runCli, toJson } from "./lib/accounts.js";
import { decodePosition, positionPda } from "../apps/keeper/src/liquidator.js";

const HOURS_PER_YEAR = 8_760n;

export interface FundingRow {
  symbol: string;
  market: string;
  mark1e6: string | null;
  markSource: string | null;
  openInterestLong: string;
  openInterestShort: string;
  skewPpm: string;
  ratePpmPerHour: string;
  /** Annualised rate in parts per million of price (rate/h * 8760). */
  aprPpm: string;
  fundingIndex: string;
  lastFundingTs: string;
  liveFundingIndex: string | null;
  drift1h: string | null;
  drift24h: string | null;
  owner?: { position: string; side: string; size: string; fundingOwedStored: string; fundingOwedLive: string | null } | null;
}

/** "longs pay 0.0100%" from a ppm value with 4 decimals of percent. */
function payer(ppm: bigint, unit: string): string {
  if (ppm === 0n) return `0%${unit}`;
  return `${ppm > 0n ? "longs" : "shorts"} pay ${fmt(ppm < 0n ? -ppm : ppm, 4, 10_000n)}%${unit}`;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { market: { type: "string", multiple: true }, owner: { type: "string" }, ...CHAIN_FLAGS },
    allowPositionals: false,
  });
  const owner = values.owner ? pubkeyArg(values.owner, "--owner") : null;
  const chain = await openChain(values);
  const markets = await fetchMarkets(chain.connection, chain.programId, values.market ?? []);
  const marks = await marksOf(chain, markets);
  const ownerKeys = owner ? markets.map((x) => positionPda(chain.programId, x.address, owner)) : [];
  const ownerInfos = owner ? await getAccountsChunked(chain.connection, ownerKeys) : [];
  const rows: FundingRow[] = [];
  for (const [i, { address, m }] of markets.entries()) {
    const mark = marks[i] ?? null;
    const rate = fundingRatePpmPerHour(m.openInterestLong, m.openInterestShort);
    const delta = (dt: bigint) => (mark ? fundingIndexDelta(mark.price, m.openInterestLong, m.openInterestShort, dt) : null);
    const sinceLast = delta(chain.now - m.lastFundingTs);
    const live = sinceLast === null ? null : m.fundingIndex + sinceLast;
    const row: FundingRow = {
      symbol: m.symbol,
      market: address.toBase58(),
      mark1e6: mark?.price.toString() ?? null,
      markSource: mark?.source ?? null,
      openInterestLong: m.openInterestLong.toString(),
      openInterestShort: m.openInterestShort.toString(),
      skewPpm: oiSkewPpm(m.openInterestLong, m.openInterestShort).toString(),
      ratePpmPerHour: rate.toString(),
      aprPpm: (rate * HOURS_PER_YEAR).toString(),
      fundingIndex: m.fundingIndex.toString(),
      lastFundingTs: m.lastFundingTs.toString(),
      liveFundingIndex: live?.toString() ?? null,
      drift1h: delta(3_600n)?.toString() ?? null,
      drift24h: delta(86_400n)?.toString() ?? null,
    };
    if (owner) {
      const pa = ownerKeys[i]!;
      const ai = ownerInfos[i] ?? null;
      const p = ai ? decodePosition(pa, ai.data) : null;
      row.owner =
        p && p.size > 0n
          ? {
              position: pa.toBase58(),
              side: p.side,
              size: p.size.toString(),
              fundingOwedStored: fundingOwed(p.side, p.size, p.lastFundingIndex, m.fundingIndex).toString(),
              fundingOwedLive: live === null ? null : fundingOwed(p.side, p.size, p.lastFundingIndex, live).toString(),
            }
          : null;
    }
    rows.push(row);
  }
  if (values.json) {
    console.log(toJson(rows));
    return 0;
  }
  if (rows.length === 0) {
    console.log("No Astraea markets on this cluster yet (pnpm bootstrap-devnet).");
    return 0;
  }
  for (const r of rows) {
    const skew = BigInt(r.skewPpm);
    console.log(`\n${r.symbol}  ${r.market}`);
    console.log(`  mark        ${r.mark1e6 ? `$${fmt(BigInt(r.mark1e6), 4)} (${r.markSource})` : "unavailable"}`);
    console.log(`  OI          long ${fmt(BigInt(r.openInterestLong), 4)} / short ${fmt(BigInt(r.openInterestShort), 4)}  skew ${fmt(skew * 100n, 2)}%`);
    console.log(`  rate        ${payer(BigInt(r.ratePpmPerHour), "/h")}  ·  APR ${payer(BigInt(r.aprPpm), "")}`);
    console.log(`  index       stored ${r.fundingIndex} (last accrual ${chainAge(BigInt(r.lastFundingTs))})  live ${r.liveFundingIndex ?? "-"}`);
    console.log(`  drift       +1h ${r.drift1h ?? "-"}  +24h ${r.drift24h ?? "-"} (index units: quote 1e6 per base unit, FUNDING_SCALE 1e6)`);
    if (r.owner !== undefined) {
      if (r.owner === null) console.log(`  owner       no open position`);
      else {
        const live = r.owner.fundingOwedLive === null ? "-" : `${fmt(BigInt(r.owner.fundingOwedLive), 4)} USDC`;
        console.log(`  owner       ${r.owner.side} ${fmt(BigInt(r.owner.size), 4)}: funding owed ${fmt(BigInt(r.owner.fundingOwedStored), 4)} USDC at stored index, ${live} live (positive = pays)`);
      }
    }
  }
  return 0;

  function chainAge(ts: bigint): string {
    return ts === 0n ? "never" : `${(chain.now - ts).toString()}s ago`;
  }
}

if (process.argv[1] && /funding\.[jt]s$/.test(process.argv[1])) runCli("funding", main);
