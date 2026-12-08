/**
 * Read-only health check of one wallet's positions across markets: equity, maintenance, health
 * ratio (equity / maintenance), liquidation price, distance to it from the mark, and funding owed
 * accrued to now. --watch re-reads every N seconds until Ctrl-C (a terminal "position monitor").
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm health --owner <pubkey> [--market SOL-PERP] [--watch <secs>] [--json] [--config <path>] [--rpc <url>]
 * Exit code 0 = read ok and nothing liquidatable, 2 = a position is liquidatable, 1 = RPC/decode
 * failure or an open position that cannot be priced (named on stderr).
 * --watch: markets are discovered once, then re-read by address each tick (getMultipleAccounts, not
 * getProgramAccounts); a failed tick is reported on stderr and the monitor keeps going; --json
 * prints one compact JSON array per line (NDJSON) so the stream can be piped line by line.
 */
import { parseArgs } from "node:util";
import { equity, maintenanceMargin, unrealizedPnl, type Side } from "@astraea/core";
import { fetchMarkets } from "./lib/markets.js";
import { CHAIN_FLAGS, marksOf, openChain, pubkeyArg, type Chain } from "./lib/chain.js";
import { chainNow, fmt, getAccountsChunked, jsonReplacer, runCli, toJson, utc } from "./lib/accounts.js";
import { decodePosition, positionHealth, positionPda } from "../apps/keeper/src/liquidator.js";

const U64_MAX = (1n << 64n) - 1n;

/**
 * Mark price at which the position first becomes liquidatable (equity < maintenance), with funding
 * held at `funding`; binary search over integer prices with the exact core predicate.
 * LONG: highest such price at or below `mark`; SHORT: lowest at or above. Null when none.
 */
export function liquidationPrice(side: Side, size: bigint, entry: bigint, margin: bigint, funding: bigint, mmBps: bigint, mark: bigint): bigint | null {
  const liq = (p: bigint) => equity(margin, unrealizedPnl(side, size, entry, p), funding) < maintenanceMargin(size, p, mmBps);
  if (side === "LONG") {
    if (liq(mark)) return mark;
    if (!liq(1n)) return null;
    let lo = 1n; // liq
    let hi = mark; // not liq
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (liq(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  if (liq(mark)) return mark;
  let hi = mark * 2n > 0n ? mark * 2n : 2n;
  while (!liq(hi)) {
    if (hi >= U64_MAX / 2n) return null;
    hi *= 2n;
  }
  let lo = mark; // not liq
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (liq(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

interface HealthRow {
  market: string;
  position: string;
  side: Side;
  size: string;
  entry1e6: string;
  mark1e6: string;
  markSource: string;
  margin1e6: string;
  pnl1e6: string;
  fundingOwed1e6: string;
  equity1e6: string;
  maintenance1e6: string;
  /** equity / maintenance in bps (10_000 = at maintenance); null when maintenance is 0. */
  healthBps: string | null;
  liquidationPrice1e6: string | null;
  /** Signed move from the mark to the liquidation price, bps of the mark. */
  distanceBps: string | null;
  liquidatable: boolean;
}

interface HealthRead {
  rows: HealthRow[];
  /** Markets where an open position exists but no usable price (oracle rejected, never priced). */
  unpriced: string[];
}

async function readRows(chain: Chain, owner: ReturnType<typeof pubkeyArg>, symbols: string[]): Promise<HealthRead> {
  chain.now = await chainNow(chain.connection);
  const markets = await fetchMarkets(chain.connection, chain.programId, symbols);
  const keys = markets.map((x) => positionPda(chain.programId, x.address, owner));
  const infos = await getAccountsChunked(chain.connection, keys);
  const open = markets
    .map((x, i) => ({ ...x, ai: infos[i] ?? null, key: keys[i]! }))
    .filter((x) => x.ai !== null)
    .map((x) => ({ ...x, p: decodePosition(x.key, x.ai!.data) }))
    .filter((x) => x.p.size > 0n);
  const marks = await marksOf(chain, open);
  const rows: HealthRow[] = [];
  const unpriced: string[] = [];
  for (const [i, { m, p }] of open.entries()) {
    const mark = marks[i] ?? null;
    if (!mark) {
      unpriced.push(m.symbol);
      continue;
    }
    const h = positionHealth(p, m, mark.price, chain.now)!;
    const mmBps = m.mmBaseBps + m.mmAddonBps;
    const liqP = liquidationPrice(p.side, p.size, p.entryPrice, p.margin, h.funding, mmBps, mark.price);
    rows.push({
      market: m.symbol,
      position: p.address.toBase58(),
      side: p.side,
      size: p.size.toString(),
      entry1e6: p.entryPrice.toString(),
      mark1e6: mark.price.toString(),
      markSource: mark.source,
      margin1e6: p.margin.toString(),
      pnl1e6: h.pnl.toString(),
      fundingOwed1e6: h.funding.toString(),
      equity1e6: h.equity.toString(),
      maintenance1e6: h.maintenance.toString(),
      healthBps: h.maintenance > 0n ? ((h.equity * 10_000n) / h.maintenance).toString() : null,
      liquidationPrice1e6: liqP?.toString() ?? null,
      distanceBps: liqP === null ? null : (((liqP - mark.price) * 10_000n) / mark.price).toString(),
      liquidatable: h.liquidatable,
    });
  }
  return { rows, unpriced };
}

function print(rows: HealthRow[], owner: string, now: bigint): void {
  console.log(`${owner} at ${utc(now)}: ${rows.length} open position(s)`);
  for (const r of rows) {
    const health = r.healthBps === null ? "-" : `${fmt(BigInt(r.healthBps), 2, 10_000n)}x`;
    const liq = r.liquidationPrice1e6 === null ? "none" : `$${fmt(BigInt(r.liquidationPrice1e6), 4)} (${fmt(BigInt(r.distanceBps!), 2, 100n)}% from mark)`;
    console.log(
      `  ${r.market.padEnd(10)} ${r.side.padEnd(5)} ${fmt(BigInt(r.size), 4)} @ $${fmt(BigInt(r.entry1e6), 4)}  mark $${fmt(BigInt(r.mark1e6), 4)}${r.markSource === "last" ? " (last)" : ""}\n` +
        `             equity ${fmt(BigInt(r.equity1e6))}  maint ${fmt(BigInt(r.maintenance1e6))}  health ${health}${r.liquidatable ? "  LIQUIDATABLE" : ""}\n` +
        `             pnl ${fmt(BigInt(r.pnl1e6))}  funding owed ${fmt(BigInt(r.fundingOwed1e6), 4)}  liq ${liq}`,
    );
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { owner: { type: "string" }, market: { type: "string", multiple: true }, watch: { type: "string" }, ...CHAIN_FLAGS },
    allowPositionals: false,
  });
  if (!values.owner) throw new Error("missing --owner <pubkey>");
  const owner = pubkeyArg(values.owner, "--owner");
  let watchSecs = 0;
  if (values.watch !== undefined) {
    watchSecs = Number(values.watch);
    if (!Number.isInteger(watchSecs) || watchSecs < 2) throw new Error("--watch must be a whole number of seconds >= 2");
  }
  const chain = await openChain(values);
  const warnUnpriced = (u: string[]) => {
    for (const s of u) console.error(`health: open position on ${s} cannot be priced (oracle rejected and no stored price)`);
  };
  if (watchSecs === 0) {
    const { rows, unpriced } = await readRows(chain, owner, values.market ?? []);
    if (values.json) console.log(toJson(rows));
    else print(rows, owner.toBase58(), chain.now);
    warnUnpriced(unpriced);
    if (rows.some((r) => r.liquidatable)) return 2;
    return unpriced.length > 0 ? 1 : 0;
  }
  // Discover markets once; each tick then re-reads them by PDA (cheap) instead of scanning the program.
  const symbols = values.market ?? (await fetchMarkets(chain.connection, chain.programId, [])).map((x) => x.m.symbol);
  for (;;) {
    try {
      const { rows, unpriced } = await readRows(chain, owner, symbols);
      if (values.json) console.log(JSON.stringify(rows, jsonReplacer));
      else print(rows, owner.toBase58(), chain.now);
      warnUnpriced(unpriced);
    } catch (e) {
      console.error(`health: read failed, retrying in ${watchSecs}s: ${e instanceof Error ? e.message : String(e)}`);
    }
    await new Promise((r) => setTimeout(r, watchSecs * 1000));
    if (!values.json) console.log("");
  }
}

if (process.argv[1] && /health\.[jt]s$/.test(process.argv[1])) runCli("health", main);
