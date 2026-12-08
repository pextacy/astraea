/**
 * Read-only list of ADL risk windows per market: id, address, start/end (UTC), status
 * (open / ended-unresolved / resolved YES|NO), adl_event_ts, last TWAP, sample count, seed
 * liquidity, pm-AMM market and oracle mode (Mock windows are labelled "admin-controlled").
 * Windows are the PDAs ["window", market, u64 LE id] for ids 1..current_window_id.
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm windows [--market SOL-PERP] [--limit N] [--json|--csv] [--config <path>] [--rpc <url>]
 *   --market  repeatable; default every market of the program
 *   --limit   newest N windows per market (default all)
 * Exit code 0 = read ok, 1 = RPC/decode failure or program not deployed.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { Connection } from "@solana/web3.js";
import { loadConfig } from "./lib/common.js";
import { programIdFrom } from "./status.js";
import { fetchMarkets } from "./lib/markets.js";
import { chainNow, csvLine, decodeRiskWindow, fmt, getAccountsChunked, pct, requireProgram, runCli, toJson, utc, windowPda } from "./lib/accounts.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";

export interface WindowRow {
  market: string;
  windowId: string;
  address: string;
  startTs: string;
  endTs: string;
  status: string;
  adlEventTs: string | null;
  lastTwap1e6: string;
  sampleCount: number;
  lastSampleTs: string;
  seedLiquidity1e6: string;
  pmMarket: string;
  pmMarketId: string;
  oracleMode: string;
  oracleLabel: string;
  resolvedTs: string;
  current: boolean;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      market: { type: "string", multiple: true },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
      csv: { type: "boolean", default: false },
      config: { type: "string" },
      rpc: { type: "string" },
    },
    allowPositionals: false,
  });
  if (values.json && values.csv) throw new Error("--json and --csv are exclusive");
  if (values.limit !== undefined && !/^\d+$/.test(values.limit)) throw new Error(`--limit must be a whole number, got ${JSON.stringify(values.limit)}`);
  const limit = values.limit === undefined ? null : BigInt(values.limit);
  if (limit !== null && limit <= 0n) throw new Error("--limit must be > 0");
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const programId = programIdFrom(config);
  await requireProgram(connection, programId);
  const markets = await fetchMarkets(connection, programId, values.market ?? []);
  const now = await chainNow(connection);

  const rows: WindowRow[] = [];
  const missing: string[] = [];
  for (const { address, m } of markets) {
    const last = m.currentWindowId;
    const first = limit !== null && last - limit + 1n > 1n ? last - limit + 1n : 1n;
    const ids: bigint[] = [];
    for (let id = last; id >= first && id >= 1n; id--) ids.push(id);
    const keys = ids.map((id) => windowPda(programId, address, id));
    const infos = await getAccountsChunked(connection, keys);
    infos.forEach((ai, i) => {
      if (!ai) {
        missing.push(`${m.symbol} #${ids[i]} (${keys[i]!.toBase58()})`);
        return;
      }
      const w = decodeRiskWindow(ai.data);
      const status = w.resolved ? `resolved ${w.outcomeYes ? "YES" : "NO"}` : now < w.endTs ? "open" : "ended-unresolved";
      const mode = w.oracleMode ?? m.oracleMode;
      rows.push({
        market: m.symbol,
        windowId: w.windowId.toString(),
        address: keys[i]!.toBase58(),
        startTs: w.startTs.toString(),
        endTs: w.endTs.toString(),
        status,
        adlEventTs: w.adlEventTs === null ? null : w.adlEventTs.toString(),
        lastTwap1e6: w.lastTwap.toString(),
        sampleCount: w.sampleCount,
        lastSampleTs: w.lastSampleTs.toString(),
        seedLiquidity1e6: w.seedLiquidity.toString(),
        pmMarket: w.pmMarket.toBase58(),
        pmMarketId: w.pmMarketId.toString(),
        oracleMode: mode,
        oracleLabel: mode === "MOCK" ? "admin-controlled" : "pyth",
        resolvedTs: w.resolvedTs.toString(),
        current: w.windowId === m.currentWindowId,
      });
    });
  }

  if (values.json) {
    console.log(toJson({ chainTs: now, windows: rows, missing }));
    return 0;
  }
  if (values.csv) {
    const header = ["market", "window_id", "address", "start_utc", "end_utc", "status", "adl_event_utc", "last_twap_1e6", "sample_count", "seed_liquidity_1e6", "pm_market", "pm_market_id", "oracle_mode", "oracle_label"];
    console.log(header.join(","));
    for (const r of rows) {
      console.log(csvLine([r.market, r.windowId, r.address, utc(BigInt(r.startTs)), utc(BigInt(r.endTs)), r.status, r.adlEventTs === null ? "" : utc(BigInt(r.adlEventTs)), r.lastTwap1e6, r.sampleCount, r.seedLiquidity1e6, r.pmMarket, r.pmMarketId, r.oracleMode, r.oracleLabel]));
    }
    return 0;
  }
  if (markets.length === 0) {
    console.log("No Astraea markets on this cluster yet (pnpm bootstrap-devnet).");
    return 0;
  }
  console.log(`chain time ${utc(now)}`);
  for (const { m } of markets) {
    const mine = rows.filter((r) => r.market === m.symbol);
    console.log(`\n${m.symbol}  current window #${m.currentWindowId}  oracle ${m.oracleMode}${m.oracleMode === "MOCK" ? " (admin-controlled)" : ""}  ${mine.length} window(s) shown`);
    if (mine.length === 0) console.log("  (no risk windows opened yet; pnpm open-window)");
    for (const r of mine) {
      const adl = r.adlEventTs === null ? "n/a" : r.adlEventTs === "0" ? "-" : utc(BigInt(r.adlEventTs));
      console.log(`  #${r.windowId.padEnd(4)} ${r.status.padEnd(16)} ${utc(BigInt(r.startTs))} -> ${utc(BigInt(r.endTs))}${r.current ? "  [current]" : ""}`);
      console.log(
        `        twap ${pct(BigInt(r.lastTwap1e6))} (${r.sampleCount} samples)  seed ${fmt(BigInt(r.seedLiquidity1e6))} USDC  adl_event ${adl}  oracle ${r.oracleLabel}`,
      );
      console.log(`        window ${r.address}  pm ${r.pmMarket} (id ${r.pmMarketId})`);
    }
  }
  if (missing.length > 0) console.log(`\nWARNING: ${missing.length} window PDA(s) missing: ${missing.join(", ")}`);
  return 0;
}

runCli("windows", main);
