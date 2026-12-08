/**
 * Read-only insurance-fund overview per market: balance, the insurance share of taker fees (bps,
 * moves with the ADL-risk TWAP), open-interest notional at the mark, coverage ratio
 * (insurance / notional) and the ADL totals the fund did not cover (taken from winners, socialised).
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm insurance [--market SOL-PERP] [--json] [--config <path>] [--rpc <url>]
 * Exit code 0 = read ok, 1 = RPC/decode failure or program not deployed.
 */
import { parseArgs } from "node:util";
import { notional } from "@astraea/core";
import { fetchMarkets } from "./lib/markets.js";
import { CHAIN_FLAGS, marksOf, openChain } from "./lib/chain.js";
import { decodeInsuranceFund, fmt, getAccountsChunked, runCli, toJson } from "./lib/accounts.js";
import { insurancePda } from "../apps/keeper/src/liquidator.js";

export interface InsuranceRow {
  symbol: string;
  market: string;
  insuranceFund: string;
  balance1e6: string | null;
  /** Lifetime flows into / out of the fund (quote 1e6); null when the account is unreadable. */
  flows: { deposits: string; fees: string; liquidations: string; paidOut: string } | null;
  feeInsBps: string;
  takerFeeBps: string;
  mark1e6: string | null;
  oiNotional1e6: string | null;
  /** balance / OI notional in bps (10_000 = fully covers the open notional); null if no OI or price. */
  coverageBps: string | null;
  adlCount: string;
  totalAdlTaken1e6: string;
  totalSocialized1e6: string;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { market: { type: "string", multiple: true }, ...CHAIN_FLAGS },
    allowPositionals: false,
  });
  const chain = await openChain(values);
  const markets = await fetchMarkets(chain.connection, chain.programId, values.market ?? []);
  const funds = await getAccountsChunked(chain.connection, markets.map((x) => insurancePda(chain.programId, x.address)));
  const marks = await marksOf(chain, markets);
  const rows: InsuranceRow[] = [];
  for (let i = 0; i < markets.length; i++) {
    const { address, m } = markets[i]!;
    const ai = funds[i];
    let fund: ReturnType<typeof decodeInsuranceFund> | null = null;
    if (ai) {
      try {
        fund = decodeInsuranceFund(ai.data);
      } catch {
        fund = null;
      }
    }
    const balance = fund?.balance ?? null;
    const mark = marks[i] ?? null;
    const oi = mark ? notional(m.openInterestLong + m.openInterestShort, mark.price) : null;
    rows.push({
      symbol: m.symbol,
      market: address.toBase58(),
      insuranceFund: insurancePda(chain.programId, address).toBase58(),
      balance1e6: balance?.toString() ?? null,
      flows: fund
        ? { deposits: fund.totalDeposits.toString(), fees: fund.totalFeesIn.toString(), liquidations: fund.totalLiquidationIn.toString(), paidOut: fund.totalPaidOut.toString() }
        : null,
      feeInsBps: m.feeInsBps.toString(),
      takerFeeBps: m.takerFeeBps.toString(),
      mark1e6: mark?.price.toString() ?? null,
      oiNotional1e6: oi?.toString() ?? null,
      coverageBps: balance !== null && oi !== null && oi > 0n ? ((balance * 10_000n) / oi).toString() : null,
      adlCount: m.adlCount.toString(),
      totalAdlTaken1e6: m.totalAdlTaken.toString(),
      totalSocialized1e6: m.totalSocializedLoss.toString(),
    });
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
    console.log(`\n${r.symbol}  insurance fund ${r.insuranceFund}`);
    console.log(`  balance     ${r.balance1e6 === null ? "unreadable" : `${fmt(BigInt(r.balance1e6))} USDC`}`);
    if (r.flows) {
      const f = r.flows;
      console.log(`  lifetime    in: deposits ${fmt(BigInt(f.deposits))}, fees ${fmt(BigInt(f.fees))}, liquidations ${fmt(BigInt(f.liquidations))}; out: ${fmt(BigInt(f.paidOut))} USDC`);
    }
    console.log(`  fee share   ${r.feeInsBps} bps of the ${r.takerFeeBps} bps taker fee goes to insurance`);
    console.log(`  OI notional ${r.oiNotional1e6 === null ? "n/a (no price)" : `${fmt(BigInt(r.oiNotional1e6))} USDC`}`);
    console.log(`  coverage    ${r.coverageBps === null ? "n/a" : `${fmt(BigInt(r.coverageBps), 2, 100n)}% of open notional`}`);
    console.log(`  ADL         ${r.adlCount} event(s); taken ${fmt(BigInt(r.totalAdlTaken1e6))} USDC, socialised ${fmt(BigInt(r.totalSocialized1e6))} USDC`);
  }
  return 0;
}

if (process.argv[1] && /insurance\.[jt]s$/.test(process.argv[1])) runCli("insurance", main);
