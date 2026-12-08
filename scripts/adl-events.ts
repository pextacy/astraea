/**
 * Read-only list of ADL events per market from their AdlCursor PDAs ["adl", market, u64 LE event_id]
 * for event ids 0..next_adl_event_id-1: rule, bankrupt position and side, frozen mark, shortfall
 * total / remaining, taken, socialised, steps, done, created time; per-market totals; and the
 * invariant total_taken + socialized + shortfall_remaining == shortfall_total for every cursor.
 * (Market.total_socialized_loss may exceed the cursor sum: unpaid funding during ADL is socialised
 * on the market only.) Sends nothing and needs no keypair.
 *
 * Usage: pnpm adl-events [--market SOL-PERP] [--json|--csv] [--config <path>] [--rpc <url>]
 *   --market  repeatable; default every market of the program
 * Exit code 0 = read ok and every invariant holds, 1 = RPC/decode failure, program not deployed,
 * a cursor PDA missing or an invariant mismatch.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { Connection } from "@solana/web3.js";
import { loadConfig } from "./lib/common.js";
import { programIdFrom } from "./status.js";
import { fetchMarkets } from "./lib/markets.js";
import { adlCursorPda, decodeAdlCursor } from "../apps/keeper/src/liquidator.js";
import { csvLine, fmt, getAccountsChunked, requireProgram, runCli, toJson, utc } from "./lib/accounts.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";

interface EventRow {
  market: string;
  eventId: string;
  address: string;
  rule: string;
  bankruptPosition: string;
  bankruptSide: string;
  markPrice1e6: string;
  shortfallTotal1e6: string;
  shortfallRemaining1e6: string;
  totalTaken1e6: string;
  socialized1e6: string;
  candidates: string;
  rankedUntil: string;
  steps: string;
  done: boolean;
  createdTs: string;
  invariantOk: boolean;
}

interface MarketTotals {
  market: string;
  events: number;
  inProgress: boolean;
  shortfallTotal1e6: string;
  shortfallRemaining1e6: string;
  totalTaken1e6: string;
  socialized1e6: string;
  marketTotalAdlTaken1e6: string;
  marketTotalSocialized1e6: string;
  mismatches: number;
  missing: string[];
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      market: { type: "string", multiple: true },
      json: { type: "boolean", default: false },
      csv: { type: "boolean", default: false },
      config: { type: "string" },
      rpc: { type: "string" },
    },
    allowPositionals: false,
  });
  if (values.json && values.csv) throw new Error("--json and --csv are exclusive");
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const programId = programIdFrom(config);
  await requireProgram(connection, programId);
  const markets = await fetchMarkets(connection, programId, values.market ?? []);

  const events: EventRow[] = [];
  const totals: MarketTotals[] = [];
  for (const { address, m } of markets) {
    const ids: bigint[] = [];
    for (let id = 0n; id < m.nextAdlEventId; id++) ids.push(id);
    const keys = ids.map((id) => adlCursorPda(programId, address, id));
    const infos = await getAccountsChunked(connection, keys);
    let sTot = 0n, sRem = 0n, taken = 0n, soc = 0n, mismatches = 0;
    const missing: string[] = [];
    infos.forEach((ai, i) => {
      if (!ai) {
        missing.push(`#${ids[i]} ${keys[i]!.toBase58()}`);
        return;
      }
      const c = decodeAdlCursor(keys[i]!, ai.data);
      const ok = c.totalTaken + c.socialized + c.shortfallRemaining === c.shortfallTotal;
      if (!ok) mismatches++;
      sTot += c.shortfallTotal;
      sRem += c.shortfallRemaining;
      taken += c.totalTaken;
      soc += c.socialized;
      events.push({
        market: m.symbol,
        eventId: c.eventId.toString(),
        address: keys[i]!.toBase58(),
        rule: c.rule,
        bankruptPosition: c.bankruptPosition.toBase58(),
        bankruptSide: c.bankruptSide,
        markPrice1e6: c.markPrice.toString(),
        shortfallTotal1e6: c.shortfallTotal.toString(),
        shortfallRemaining1e6: c.shortfallRemaining.toString(),
        totalTaken1e6: c.totalTaken.toString(),
        socialized1e6: c.socialized.toString(),
        candidates: c.candidateCount.toString(),
        rankedUntil: c.rankedUntil.toString(),
        steps: c.steps.toString(),
        done: c.done,
        createdTs: c.createdTs.toString(),
        invariantOk: ok,
      });
    });
    totals.push({
      market: m.symbol,
      events: ids.length,
      inProgress: m.adlInProgress,
      shortfallTotal1e6: sTot.toString(),
      shortfallRemaining1e6: sRem.toString(),
      totalTaken1e6: taken.toString(),
      socialized1e6: soc.toString(),
      marketTotalAdlTaken1e6: m.totalAdlTaken.toString(),
      marketTotalSocialized1e6: m.totalSocializedLoss.toString(),
      mismatches,
      missing,
    });
  }
  const bad = totals.some((t) => t.mismatches > 0 || t.missing.length > 0);

  if (values.json) {
    console.log(toJson({ events, totals, ok: !bad }));
    return bad ? 1 : 0;
  }
  if (values.csv) {
    const header = ["market", "event_id", "address", "rule", "bankrupt_position", "bankrupt_side", "mark_1e6", "shortfall_total_1e6", "shortfall_remaining_1e6", "total_taken_1e6", "socialized_1e6", "candidates", "ranked_until", "steps", "done", "created_utc", "invariant_ok"];
    console.log(header.join(","));
    for (const e of events) {
      console.log(csvLine([e.market, e.eventId, e.address, e.rule, e.bankruptPosition, e.bankruptSide, e.markPrice1e6, e.shortfallTotal1e6, e.shortfallRemaining1e6, e.totalTaken1e6, e.socialized1e6, e.candidates, e.rankedUntil, e.steps, e.done, utc(BigInt(e.createdTs)), e.invariantOk]));
    }
    if (bad) console.error("adl-events: invariant mismatch or missing cursor (see --json for details)");
    return bad ? 1 : 0;
  }
  if (markets.length === 0) {
    console.log("No Astraea markets on this cluster yet (pnpm bootstrap-devnet).");
    return 0;
  }
  const u = (s: string) => fmt(BigInt(s));
  for (const t of totals) {
    console.log(`\n${t.market}  ${t.events} ADL event(s)${t.inProgress ? "  (IN PROGRESS)" : ""}`);
    for (const e of events.filter((x) => x.market === t.market)) {
      console.log(
        `  #${e.eventId.padEnd(3)} ${e.rule.padEnd(13)} ${e.done ? "done   " : "running"}  ${utc(BigInt(e.createdTs))}  bankrupt ${e.bankruptSide} ${e.bankruptPosition}  mark $${fmt(BigInt(e.markPrice1e6), 4)}`,
      );
      console.log(
        `        shortfall ${u(e.shortfallTotal1e6)} (remaining ${u(e.shortfallRemaining1e6)})  taken ${u(e.totalTaken1e6)}  socialised ${u(e.socialized1e6)}  ` +
          `steps ${e.steps}  ranked ${e.rankedUntil}/${e.candidates}  ${e.invariantOk ? "check ok" : "CHECK MISMATCH: taken+socialised+remaining != shortfall"}`,
      );
    }
    console.log(
      `  totals: shortfall ${u(t.shortfallTotal1e6)} USDC, taken ${u(t.totalTaken1e6)}, socialised ${u(t.socialized1e6)}, remaining ${u(t.shortfallRemaining1e6)}` +
        ` | market counters: taken ${u(t.marketTotalAdlTaken1e6)}, socialised ${u(t.marketTotalSocialized1e6)} (incl. unpaid funding)`,
    );
    if (t.mismatches > 0) console.log(`  MISMATCH in ${t.mismatches} cursor(s)`);
    if (t.missing.length > 0) console.log(`  MISSING cursor PDA(s): ${t.missing.join(", ")}`);
  }
  console.log(bad ? "\nFAIL: see MISMATCH / MISSING above" : "\nall cursors satisfy taken + socialised + remaining == shortfall");
  return bad ? 1 : 0;
}

runCli("adl-events", main);
