/**
 * Read-only devnet overview: every Astraea market (or --market ones) with oracle price and age,
 * open interest, funding rate, margin add-on, insurance, ADL counters and the current risk window.
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm status [--market SOL-PERP] [--config config/devnet.json] [--rpc <url>] [--json]
 * Exit code 0 = read ok, 1 = RPC or decode failure.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { fundingRatePpmPerHour } from "@astraea/core";
import { loadConfig } from "./lib/common.js";
import {
  ASTRAEA_PROGRAM_ID,
  DISC,
  decodeMarket,
  insurancePda,
  marketPda,
  readOracle,
  type KeeperContext,
  type MarketAccount,
} from "../apps/keeper/src/liquidator.js";
import { chainNow, getAccountsChunked } from "./lib/accounts.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";

export function encodeBase58(bytes: Uint8Array): string {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

const fmt = (x: bigint, d = 2, scale = 1_000_000n): string => {
  const neg = x < 0n;
  const a = neg ? -x : x;
  const frac = (a % scale).toString().padStart(scale.toString().length - 1, "0").slice(0, d);
  return `${neg ? "-" : ""}${(a / scale).toLocaleString("en-US")}${d > 0 ? `.${frac}` : ""}`;
};

export interface MarketStatus {
  symbol: string;
  address: string;
  rule: string;
  oracleMode: string;
  price1e6: string | null;
  priceAgeSecs: string | null;
  oracleIssue: string | null;
  openInterestLong: string;
  openInterestShort: string;
  fundingPpmPerHour: string;
  mmBaseBps: string;
  mmAddonBps: string;
  mmAddonTargetBps: string;
  feeInsBps: string;
  insurance1e6: string | null;
  positions: string;
  adlCount: string;
  adlInProgress: boolean;
  totalAdlTaken1e6: string;
  totalSocialized1e6: string;
  currentWindowId: string;
}

export async function readStatus(connection: Connection, programId: PublicKey, symbols: string[]): Promise<MarketStatus[]> {
  const ctx: KeeperContext = { connection, payer: Keypair.generate(), programId, commitment: "confirmed" };
  let markets: { address: PublicKey; m: MarketAccount }[];
  if (symbols.length > 0) {
    const keys = symbols.map((s) => marketPda(programId, s));
    const infos = await getAccountsChunked(connection, keys);
    markets = [];
    infos.forEach((ai, i) => {
      if (!ai) throw new Error(`market ${symbols[i]} not found at ${keys[i]!.toBase58()}`);
      markets.push({ address: keys[i]!, m: decodeMarket(ai.data) });
    });
  } else {
    const all = await connection.getProgramAccounts(programId, { commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: encodeBase58(DISC.market) } }] });
    markets = all.map((a) => ({ address: a.pubkey, m: decodeMarket(a.account.data) })).sort((a, b) => a.m.symbol.localeCompare(b.m.symbol));
  }
  // Cluster time (the program judges oracle staleness against it, MAX_PRICE_AGE is only 30 s), and
  // every oracle read in parallel instead of one round trip per market.
  const now = await chainNow(connection);
  const [insInfos, oracles] = await Promise.all([
    getAccountsChunked(connection, markets.map((x) => insurancePda(programId, x.address))),
    Promise.all(markets.map(({ address, m }) => readOracle(ctx, address, m, now))),
  ]);
  const out: MarketStatus[] = [];
  for (let i = 0; i < markets.length; i++) {
    const { address, m } = markets[i]!;
    const o = oracles[i]!;
    // InsuranceFund: disc 8 | market 32 | bump 1 | balance u64
    const ins = insInfos[i];
    const insurance = ins && ins.data.length >= 49 ? ins.data.readBigUInt64LE(41) : null;
    out.push({
      symbol: m.symbol,
      address: address.toBase58(),
      rule: m.adlRule,
      oracleMode: m.oracleMode,
      price1e6: o.ok ? o.reading.price.toString() : null,
      priceAgeSecs: o.ok ? (now - o.reading.publishTs).toString() : null,
      oracleIssue: o.ok ? null : o.reason,
      openInterestLong: m.openInterestLong.toString(),
      openInterestShort: m.openInterestShort.toString(),
      fundingPpmPerHour: fundingRatePpmPerHour(m.openInterestLong, m.openInterestShort).toString(),
      mmBaseBps: m.mmBaseBps.toString(),
      mmAddonBps: m.mmAddonBps.toString(),
      mmAddonTargetBps: m.mmAddonTargetBps.toString(),
      feeInsBps: m.feeInsBps.toString(),
      insurance1e6: insurance?.toString() ?? null,
      positions: m.positionCount.toString(),
      adlCount: m.adlCount.toString(),
      adlInProgress: m.adlInProgress,
      totalAdlTaken1e6: m.totalAdlTaken.toString(),
      totalSocialized1e6: m.totalSocializedLoss.toString(),
      currentWindowId: m.currentWindowId.toString(),
    });
  }
  return out;
}

export function programIdFrom(config: Record<string, unknown>): PublicKey {
  const v = config.astraeaProgramId;
  return typeof v === "string" && v.length > 0 ? new PublicKey(v) : ASTRAEA_PROGRAM_ID;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { market: { type: "string", multiple: true }, config: { type: "string" }, rpc: { type: "string" }, json: { type: "boolean", default: false } },
    allowPositionals: false,
  });
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const rows = await readStatus(connection, programIdFrom(config), values.market ?? []);
  if (values.json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    console.log("No Astraea markets on this cluster yet (pnpm bootstrap-devnet).");
    return 0;
  }
  for (const r of rows) {
    const ppm = BigInt(r.fundingPpmPerHour);
    console.log(`\n${r.symbol}  ${r.address}  rule ${r.rule}  oracle ${r.oracleMode}`);
    console.log(`  price      ${r.price1e6 ? `$${fmt(BigInt(r.price1e6), 4)} (${r.priceAgeSecs}s old)` : `unavailable: ${r.oracleIssue}`}`);
    console.log(`  OI         long ${fmt(BigInt(r.openInterestLong), 4)} / short ${fmt(BigInt(r.openInterestShort), 4)}  (${r.positions} open positions)`);
    console.log(`  funding    ${ppm === 0n ? "0" : `${ppm > 0n ? "longs" : "shorts"} pay ${fmt(ppm < 0n ? -ppm : ppm, 4, 10_000n)}%`}/h`);
    console.log(`  margin     MM ${r.mmBaseBps} + add-on ${r.mmAddonBps} bps (target ${r.mmAddonTargetBps}); insurance fee share ${r.feeInsBps} bps`);
    console.log(`  insurance  ${r.insurance1e6 === null ? "n/a" : `${fmt(BigInt(r.insurance1e6))} USDC`}`);
    console.log(
      `  ADL        ${r.adlCount} event(s)${r.adlInProgress ? " (IN PROGRESS)" : ""}; taken ${fmt(BigInt(r.totalAdlTaken1e6))} USDC, socialised ${fmt(BigInt(r.totalSocialized1e6))} USDC`,
    );
    console.log(`  window     #${r.currentWindowId}`);
  }
  return 0;
}

if (process.argv[1] && /status\.[jt]s$/.test(process.argv[1])) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`status: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
