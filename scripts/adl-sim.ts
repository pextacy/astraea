/**
 * What-if ADL on live positions: for a hypothetical shortfall (bad debt beyond insurance), which
 * profitable positions would be deleveraged and by how much, under BOTH rules (QUEUE and
 * PRO_RATA_RISK) side by side, with the market's actual rule marked. Candidates are built like the
 * program does (pnl > 0 at the mark, equity clamped at 0, funding accrued to now) and allocated with
 * @astraea/core `allocate`; conservation (sum of takes + socialised == shortfall) is checked.
 * Sends nothing and needs no keypair.
 *
 * Usage: pnpm adl-sim --market SOL-PERP --shortfall 2500 [--side LONG|SHORT] [--json] [--config <path>] [--rpc <url>]
 *   --side  side of the WINNERS that would be deleveraged (default: both sides, one table each)
 * Exit code 0 = ok, 1 = RPC/decode failure, program not deployed or conservation violated.
 */
import { parseArgs } from "node:util";
import { allocate, keyToHex, notional as notionalOf, type AdlRule, type Candidate, type Side } from "@astraea/core";
import { fetchMarkets } from "./lib/markets.js";
import { CHAIN_FLAGS, markOf, openChain } from "./lib/chain.js";
import { fmt, runCli, toJson } from "./lib/accounts.js";
import { parseUsdc } from "./lib.js";
import { fetchPositions, positionHealth } from "../apps/keeper/src/liquidator.js";

const RULES: AdlRule[] = ["QUEUE", "PRO_RATA_RISK"];

interface SimRow {
  position: string;
  owner: string;
  pnl: string;
  equity: string;
  take: Record<AdlRule, string>;
}

interface SideSim {
  side: Side;
  candidates: number;
  totalPnl: string;
  rows: SimRow[];
  totals: Record<AdlRule, { taken: string; socialized: string; hit: number; conserved: boolean }>;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { market: { type: "string" }, shortfall: { type: "string" }, side: { type: "string" }, ...CHAIN_FLAGS },
    allowPositionals: false,
  });
  if (!values.market) throw new Error("missing --market <SYMBOL>");
  if (!values.shortfall) throw new Error("missing --shortfall <USDC>, e.g. --shortfall 2500");
  const shortfall = parseUsdc(values.shortfall, "--shortfall");
  if (shortfall <= 0n) throw new Error("--shortfall must be > 0");
  const sideArg = values.side?.toUpperCase();
  if (sideArg !== undefined && sideArg !== "LONG" && sideArg !== "SHORT") throw new Error("--side must be LONG or SHORT");
  const sides: Side[] = sideArg ? [sideArg as Side] : ["LONG", "SHORT"];

  const chain = await openChain(values);
  const ref = (await fetchMarkets(chain.connection, chain.programId, [values.market]))[0];
  if (!ref) throw new Error(`market ${values.market} not found`);
  const { address, m } = ref;
  const mark = await markOf(chain, address, m);
  if (!mark) throw new Error("no usable price (oracle rejected and the market has never been priced)");
  const open = (await fetchPositions(chain.ctx, address)).filter((p) => p.size > 0n);

  const sims: SideSim[] = [];
  let ok = true;
  for (const side of sides) {
    const pairs: { owner: string; position: string; c: Candidate }[] = [];
    for (const p of open) {
      if (p.side !== side) continue;
      const h = positionHealth(p, m, mark.price, chain.now);
      if (!h || h.pnl <= 0n) continue;
      pairs.push({
        owner: p.owner.toBase58(),
        position: p.address.toBase58(),
        c: { key: keyToHex(p.address.toBase58()), pnl: h.pnl, margin: p.margin, equity: h.equity > 0n ? h.equity : 0n, notional: notionalOf(p.size, mark.price) },
      });
    }
    const cands = pairs.map((x) => x.c);
    const results = Object.fromEntries(RULES.map((r) => [r, allocate(r, cands, shortfall)])) as Record<AdlRule, ReturnType<typeof allocate>>;
    const totals = {} as SideSim["totals"];
    for (const r of RULES) {
      const res = results[r];
      const sum = res.allocations.reduce((a, x) => a + x.take, 0n);
      const conserved = sum === res.totalTaken && res.totalTaken + res.socialized === shortfall;
      if (!conserved) ok = false;
      totals[r] = { taken: res.totalTaken.toString(), socialized: res.socialized.toString(), hit: res.allocations.filter((x) => x.take > 0n).length, conserved };
    }
    const rows: SimRow[] = pairs.map((x, i) => ({
      position: x.position,
      owner: x.owner,
      pnl: x.c.pnl.toString(),
      equity: x.c.equity.toString(),
      take: Object.fromEntries(RULES.map((r) => [r, results[r].allocations[i]!.take.toString()])) as Record<AdlRule, string>,
    }));
    rows.sort((a, b) => (BigInt(b.take[m.adlRule]) > BigInt(a.take[m.adlRule]) ? 1 : BigInt(b.take[m.adlRule]) < BigInt(a.take[m.adlRule]) ? -1 : 0));
    sims.push({ side, candidates: cands.length, totalPnl: cands.reduce((a, c) => a + c.pnl, 0n).toString(), rows, totals });
  }

  if (values.json) {
    console.log(toJson({ market: m.symbol, rule: m.adlRule, mark1e6: mark.price, markSource: mark.source, shortfall1e6: shortfall, sides: sims, conserved: ok }));
    return ok ? 0 : 1;
  }
  console.log(`${m.symbol} at $${fmt(mark.price, 4)} (${mark.source}); market rule ${m.adlRule}; hypothetical shortfall ${fmt(shortfall)} USDC`);
  for (const s of sims) {
    console.log(`\nWinners on the ${s.side} side: ${s.candidates} profitable position(s), total uPnL ${fmt(BigInt(s.totalPnl))} USDC`);
    for (const r of RULES) {
      const t = s.totals[r];
      console.log(`  ${(r + (r === m.adlRule ? " *" : "")).padEnd(16)} taken ${fmt(BigInt(t.taken)).padStart(12)}  socialised ${fmt(BigInt(t.socialized)).padStart(12)}  hit ${t.hit}  ${t.conserved ? "conserved" : "CONSERVATION VIOLATED"}`);
    }
    for (const row of s.rows) {
      console.log(`    ${row.position.slice(0, 8)}…  owner ${row.owner.slice(0, 8)}…  pnl ${fmt(BigInt(row.pnl)).padStart(11)}  queue ${fmt(BigInt(row.take.QUEUE)).padStart(11)}  pro-rata ${fmt(BigInt(row.take.PRO_RATA_RISK)).padStart(11)}`);
    }
  }
  console.log("\n* = the market's configured rule. Simulation only; nothing is sent.");
  return ok ? 0 : 1;
}

if (process.argv[1] && /adl-sim\.[jt]s$/.test(process.argv[1])) runCli("adl-sim", main);
