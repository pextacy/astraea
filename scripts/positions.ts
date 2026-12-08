/**
 * Read-only position list for one market: size, entry, PnL at the oracle price, equity, health,
 * liquidation flag and ADL rank under the market's rule (same math as the program and keeper).
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm positions --market SOL-PERP [--owner <pubkey>] [--csv] [--config <path>] [--rpc <url>]
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { rankQueue, type Candidate } from "@astraea/core";
import { loadConfig } from "./lib/common.js";
import { programIdFrom } from "./status.js";
import { chainNow } from "./lib/accounts.js";
import { decodeMarket, fetchPositions, keyHex, marketPda, positionHealth, readOracle, type KeeperContext } from "../apps/keeper/src/liquidator.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";


async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      market: { type: "string" },
      owner: { type: "string" },
      csv: { type: "boolean", default: false },
      config: { type: "string" },
      rpc: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!values.market) throw new Error("missing --market <SYMBOL>");
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const programId = programIdFrom(config);
  const ctx: KeeperContext = { connection, payer: Keypair.generate(), programId, commitment: "confirmed" };
  const address = marketPda(programId, values.market);
  const ai = await connection.getAccountInfo(address, "confirmed");
  if (!ai) throw new Error(`market ${values.market} not found at ${address.toBase58()}`);
  const market = decodeMarket(ai.data);
  const now = await chainNow(connection); // cluster time, as the program judges staleness
  const oracle = await readOracle(ctx, address, market, now);
  const mark = oracle.ok ? oracle.reading.price : market.lastPrice;
  if (mark <= 0n) throw new Error("no usable price (oracle rejected and the market has never been priced)");
  const owner = values.owner ? new PublicKey(values.owner) : null;
  const open = (await fetchPositions(ctx, address)).filter((p) => p.size > 0n);
  const positions = open.filter((p) => !owner || p.owner.equals(owner));

  // ADL rank: profitable positions per side, ranked like adl_step (QUEUE score order, pro-rata by key).
  const rankOf = new Map<string, number>();
  for (const side of ["LONG", "SHORT"] as const) {
    const all = open.filter((p) => p.side === side);
    const cands: Candidate[] = [];
    for (const p of all) {
      const h = positionHealth(p, market, mark, now);
      if (!h || h.pnl <= 0n) continue;
      const notional = (p.size * mark) / 1_000_000n;
      cands.push({ key: keyHex(p.address), pnl: h.pnl, margin: p.margin, equity: h.equity > 0n ? h.equity : 0n, notional });
    }
    const order = market.adlRule === "QUEUE" ? rankQueue(cands) : cands.map((_, i) => i).sort((a, b) => (cands[a]!.key < cands[b]!.key ? -1 : 1));
    order.forEach((ci, r) => rankOf.set(cands[ci]!.key, r + 1));
  }

  const rows = positions.map((p) => {
    const h = positionHealth(p, market, mark, now)!;
    const health = h.maintenance > 0n ? (h.equity * 10_000n) / h.maintenance : null;
    return {
      position: p.address.toBase58(),
      owner: p.owner.toBase58(),
      side: p.side,
      size: p.size,
      entry: p.entryPrice,
      pnl: h.pnl,
      equity: h.equity,
      maintenance: h.maintenance,
      health,
      liquidatable: h.liquidatable,
      adlRank: rankOf.get(keyHex(p.address)) ?? null,
    };
  });
  rows.sort((a, b) => (a.health ?? 0n) < (b.health ?? 0n) ? -1 : 1);

  const header = ["position", "owner", "side", "size_1e6", "entry_1e6", "pnl_1e6", "equity_1e6", "maintenance_1e6", "health_1e4", "liquidatable", "adl_rank"];
  if (values.csv) {
    console.log(header.join(","));
    for (const r of rows) console.log([r.position, r.owner, r.side, r.size, r.entry, r.pnl, r.equity, r.maintenance, r.health ?? "", r.liquidatable, r.adlRank ?? ""].join(","));
    return 0;
  }
  const f = (x: bigint, d = 2) => (Number(x) / 1e6).toFixed(d);
  console.log(`${market.symbol} at $${f(mark, 4)} (${oracle.ok ? "oracle" : `last price; oracle: ${oracle.reason}`}), rule ${market.adlRule}, ${rows.length} open position(s), riskiest first`);
  for (const r of rows) {
    console.log(
      `  ${r.side.padEnd(5)} ${f(r.size, 4).padStart(12)} @ ${f(r.entry, 4).padStart(10)}  pnl ${f(r.pnl).padStart(10)}  equity ${f(r.equity).padStart(10)}  ` +
        `health ${r.health === null ? "-" : (Number(r.health) / 1e4).toFixed(2) + "x"}${r.liquidatable ? " LIQUIDATABLE" : ""}  ` +
        `adl ${r.adlRank === null ? "-" : `#${r.adlRank}`}  ${r.owner}`,
    );
  }
  return 0;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`positions: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
