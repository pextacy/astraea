/**
 * Read-only JSON snapshot of every Astraea program account (one getProgramAccounts call), decoded
 * by discriminator: Market, Position, InsuranceFund, RiskWindow (TWAP sample array omitted; count,
 * head and last TWAP kept), AdlCursor, AdlRanking (header), MockOracle, FaucetClaim. Unknown
 * accounts are recorded as type "Unknown" with their size. Integers are written as decimal strings,
 * keys as base58. Also records slot, cluster (genesis hash), program id and counts per type.
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm snapshot [--out <file>] [--config <path>] [--rpc <url>] [--json]
 *   --out   output file (default snapshot-<UTC stamp>.json in the current directory)
 *   --json  print the summary as JSON instead of text
 * Exit code 0 = snapshot written, 1 = RPC failure, program not deployed or write error.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { Connection } from "@solana/web3.js";
import { loadConfig } from "./lib/common.js";
import { programIdFrom } from "./status.js";
import { decodeAdlCursor, decodeMarket, decodePosition } from "../apps/keeper/src/liquidator.js";
import {
  accountTypeOf,
  decodeAdlRankingHeader,
  decodeFaucetClaim,
  decodeInsuranceFund,
  decodeMockOracle,
  decodeRiskWindow,
  requireProgram,
  runCli,
  toJson,
} from "./lib/accounts.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";

const GENESIS: Record<string, string> = {
  "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d": "mainnet-beta",
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: "devnet",
  "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY": "testnet",
};

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { out: { type: "string" }, config: { type: "string" }, rpc: { type: "string" }, json: { type: "boolean", default: false } },
    allowPositionals: false,
  });
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const programId = programIdFrom(config);
  const genesis = await connection.getGenesisHash();
  await requireProgram(connection, programId);

  const { context, value } = await connection.getProgramAccounts(programId, { commitment: "confirmed", withContext: true });
  const counts: Record<string, number> = {};
  const accounts: Array<Record<string, unknown>> = [];
  let decodeErrors = 0;
  for (const { pubkey, account } of value) {
    const data = account.data;
    const type = accountTypeOf(data) ?? "Unknown";
    counts[type] = (counts[type] ?? 0) + 1;
    const base = { address: pubkey.toBase58(), type, size: data.length, lamports: account.lamports };
    if (type === "Unknown") {
      accounts.push({ ...base, discriminatorHex: data.subarray(0, 8).toString("hex") });
      continue;
    }
    try {
      let decoded: unknown;
      switch (type) {
        case "Market": {
          const m = decodeMarket(data);
          decoded = { ...m, pythFeed: m.pythFeed.toString("hex") };
          break;
        }
        case "Position": {
          const { address: _a, ...p } = decodePosition(pubkey, data);
          decoded = p;
          break;
        }
        case "AdlCursor": {
          const { address: _a, ...c } = decodeAdlCursor(pubkey, data);
          decoded = c;
          break;
        }
        case "InsuranceFund":
          decoded = decodeInsuranceFund(data);
          break;
        case "RiskWindow":
          decoded = decodeRiskWindow(data);
          break;
        case "AdlRanking":
          decoded = decodeAdlRankingHeader(data);
          break;
        case "MockOracle":
          decoded = decodeMockOracle(data);
          break;
        case "FaucetClaim":
          decoded = decodeFaucetClaim(data);
          break;
      }
      accounts.push({ ...base, data: decoded });
    } catch (e) {
      decodeErrors++;
      accounts.push({ ...base, decodeError: (e as Error).message });
    }
  }
  const order = ["Market", "InsuranceFund", "MockOracle", "RiskWindow", "AdlCursor", "AdlRanking", "Position", "FaucetClaim", "Unknown"];
  accounts.sort((a, b) => order.indexOf(String(a.type)) - order.indexOf(String(b.type)) || String(a.address).localeCompare(String(b.address)));

  const takenAt = new Date();
  const stamp = takenAt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const out = resolve(values.out ?? `snapshot-${stamp}.json`);
  const snapshot = {
    takenAt: takenAt.toISOString(),
    slot: context.slot,
    rpc: connection.rpcEndpoint,
    cluster: GENESIS[genesis] ?? "unknown",
    genesisHash: genesis,
    programId: programId.toBase58(),
    accountCount: value.length,
    counts,
    decodeErrors,
    accounts,
  };
  writeFileSync(out, toJson(snapshot) + "\n");

  const summary = { file: out, slot: context.slot, cluster: snapshot.cluster, programId: snapshot.programId, accountCount: value.length, counts, decodeErrors };
  if (values.json) console.log(toJson(summary));
  else {
    console.log(`snapshot of ${snapshot.programId} on ${snapshot.cluster} at slot ${context.slot}: ${value.length} account(s)`);
    for (const t of order) if (counts[t]) console.log(`  ${t.padEnd(14)} ${counts[t]}`);
    if (decodeErrors > 0) console.log(`  ${decodeErrors} account(s) failed to decode (see "decodeError" in the file)`);
    console.log(`written to ${out}`);
  }
  return 0;
}

runCli("snapshot", main);
