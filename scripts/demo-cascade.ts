/**
 * Scripted ADL-cascade demo (target: under 60 s on a local validator).
 *
 *   1. fresh test-USDC mint + a fresh mock-oracle market (unique symbol), small insurance fund,
 *      protocol pm_pool funded; ADL-risk window 1 opened on pm-AMM (adl_count_at_start = 0);
 *   2. several in-memory trader keypairs open longs (over-levered) and shorts (mixed leverage);
 *   3. the mock price crashes; one update with a too-wide confidence is shown being REJECTED;
 *   4. underwater longs are liquidated; bad debt beyond the insurance fund opens an ADL event;
 *   5. adl_step runs (two-pass snapshot + apply), printing predicted (@astraea/core) vs on-chain
 *      takes per profitable short;
 *   6. a TWAP sample is taken, then the risk window resolves YES (needs the window end: surfpool
 *      --time-travel; otherwise the resolve command for later is printed).
 *
 * Usage:
 *   pnpm tsx scripts/demo-cascade.ts --keypair <path> [--rpc http://127.0.0.1:8899]
 *     [--rule QUEUE|PRO_RATA_RISK] [--crash <USDC>] [--insurance <USDC>] [--save-keys]
 *     [--skip-window] [--time-travel] [--allow-remote]
 *
 * Local validator by default. Non-local RPCs need --allow-remote; mainnet is always refused.
 * Trader keypairs live in memory only (--save-keys writes them to the gitignored keys/ folder).
 * All amounts are fixed-point bigints: price/quote/base 1e6, probability 1e6, bps 1e4.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMint,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  type AccountMeta,
  type Connection,
} from "@solana/web3.js";
import {
  ADL_BATCH,
  allocate,
  allocateProRataSequential,
  compareKeys,
  equity as equityOf,
  formatScaled,
  fundingOwed,
  isLiquidatable,
  keyToHex,
  maintenanceMargin,
  notional as notionalOf,
  rankQueue,
  unrealizedPnl,
  type AdlRule,
  type Candidate,
  type Side,
} from "@astraea/core";
import { connection as makeConnection, parseCommonArgs, REPO_ROOT } from "./lib/common.js";
import { assertNotMainnet, assertUpgradeAuthority } from "./lib.js";
import {
  PM_AMM_PROGRAM_ID,
  TOKEN_METADATA_PROGRAM_ID,
  assertProgramsDeployed,
  clusterNow,
  computeLimitIx,
  ensurePmAuthorityFunded,
  fmtProb,
  guardedRpc,
  isLocalRpc,
  isU128Max,
  makeProgram,
  marketPda,
  mustFetchMarket,
  openRiskWindow,
  pmAuthorityPda,
  pmYesProbability,
  resolveRiskWindow,
  timeTravelTo,
  u64Le,
  waitForClusterTime,
  BN,
  EventParser,
  type AstraeaProgram,
  type MarketView,
  type OpenedWindow,
} from "./open-window.js";

// ------------------------------------------------------------------------------------ scenario

const ONE = 1_000_000n; // 1e6: 1 USDC, 1 base unit, price 1.0
const usdc = (x: bigint) => `${formatScaled(x)} USDC`;
const base = (x: bigint) => formatScaled(x);

/** Entry price 100 USDC; conf 0.01% (1 bp, well inside MAX_CONF_BPS = 50). */
const ENTRY_PRICE = 100n * ONE;
const TIGHT_CONF_BPS = 1n;
/** Confidence used to demonstrate a REJECTED oracle update: 2% > MAX_CONF_BPS. */
const WIDE_CONF_BPS = 200n;

interface TraderSpec {
  label: string;
  side: Side;
  /** base units, 1e6 */
  size: bigint;
  /** quote, 1e6 (taker fee is paid out of it) */
  margin: bigint;
}

/**
 * IM = 10%, MM = 5% (market defaults). At a crash to 80: longs lose 20% of notional.
 *  - L1/L2 are ~10x: equity < 0 (bad debt) -> insurance, then ADL for the rest.
 *  - L3 is ~4.5x: equity stays > 0 but under maintenance -> liquidated, residual feeds insurance.
 *  - shorts gain 20 USDC per base unit; their leverage differs so QUEUE and PRO_RATA_RISK rank differently.
 */
const SCENARIO: TraderSpec[] = [
  { label: "L1 long 10x", side: "LONG", size: 10n * ONE, margin: 101n * ONE },
  { label: "L2 long 10x", side: "LONG", size: 5n * ONE, margin: 51n * ONE },
  { label: "L3 long 4.5x", side: "LONG", size: 2n * ONE, margin: 45n * ONE },
  { label: "S1 short 10x", side: "SHORT", size: 4n * ONE, margin: 41n * ONE },
  { label: "S2 short 2x", side: "SHORT", size: 4n * ONE, margin: 200n * ONE },
  { label: "S3 short 10x", side: "SHORT", size: 3n * ONE, margin: 31n * ONE },
  { label: "S4 short 2x", side: "SHORT", size: 2n * ONE, margin: 100n * ONE },
  { label: "S5 short 9x", side: "SHORT", size: 1n * ONE, margin: 11n * ONE },
];

// ------------------------------------------------------------------------------------ helpers

const t0 = Date.now();
function step(title: string): void {
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
  console.log(`\n[${s}s] ${title}`);
}

function b(x: BN | bigint | number): bigint {
  return typeof x === "bigint" ? x : BigInt(x.toString());
}
function bn(x: bigint): BN {
  return new BN(x.toString());
}

function sideEnum(side: Side) {
  return side === "LONG" ? { long: {} } : { short: {} };
}
function sideOf(e: { long?: object; short?: object }): Side {
  return e.long !== undefined ? "LONG" : "SHORT";
}
function ruleOf(e: { queue?: object; proRataRisk?: object }): AdlRule {
  return e.queue !== undefined ? "QUEUE" : "PRO_RATA_RISK";
}
function ruleEnum(rule: AdlRule) {
  return rule === "QUEUE" ? { queue: {} } : { proRataRisk: {} };
}
function bpsOf(price: bigint, bps: bigint): bigint {
  return (price * bps) / 10_000n;
}

function pda(programId: PublicKey, seeds: (Buffer | Uint8Array)[]): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}

function errText(e: unknown): string {
  const anyE = e as { message?: string; logs?: string[]; error?: { errorCode?: { code?: string } } };
  const code = anyE.error?.errorCode?.code;
  return [code, anyE.message, ...(anyE.logs ?? [])].filter(Boolean).join("\n");
}

interface ParsedEvent {
  name: string;
  data: Record<string, unknown>;
}

interface Ctx {
  conn: Connection;
  rpc: string;
  program: AstraeaProgram;
  payer: Keypair;
  parser: EventParser;
  market: PublicKey;
  mockOracle: PublicKey;
  insuranceFund: PublicKey;
  vault: PublicKey;
  collateralMint: PublicKey;
  labels: Map<string, string>; // owner base58 -> label
  lastPriceSetMs: number;
  lastPrice: bigint;
  lastConf: bigint;
}

/** Events emitted by a confirmed transaction (parsed from its logs). */
async function eventsOf(ctx: Ctx, signature: string): Promise<ParsedEvent[]> {
  for (let i = 0; i < 10; i++) {
    const tx = await ctx.conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    const logs = tx?.meta?.logMessages;
    if (logs) {
      const out: ParsedEvent[] = [];
      for (const ev of ctx.parser.parseLogs(logs)) out.push({ name: ev.name.toLowerCase(), data: ev.data as Record<string, unknown> });
      return out;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return [];
}

function labelOf(ctx: Ctx, owner: PublicKey | string): string {
  const k = typeof owner === "string" ? owner : owner.toBase58();
  return ctx.labels.get(k) ?? `${k.slice(0, 6)}…`;
}

// ------------------------------------------------------------------------------------ setup steps

async function fundSol(ctx: Ctx, to: PublicKey[], sol: number): Promise<void> {
  const lamports = Math.round(sol * LAMPORTS_PER_SOL);
  if (isLocalRpc(ctx.rpc)) {
    const sigs = await Promise.all(to.map((pk) => ctx.conn.requestAirdrop(pk, lamports)));
    const bh = await ctx.conn.getLatestBlockhash("confirmed");
    await Promise.all(sigs.map((signature) => ctx.conn.confirmTransaction({ signature, ...bh }, "confirmed")));
    return;
  }
  // Remote (explicitly allowed): pay from the --keypair wallet instead of the faucet.
  for (let i = 0; i < to.length; i += 10) {
    const tx = new Transaction();
    for (const pk of to.slice(i, i + 10)) tx.add(SystemProgram.transfer({ fromPubkey: ctx.payer.publicKey, toPubkey: pk, lamports }));
    await sendAndConfirmTransaction(ctx.conn, tx, [ctx.payer], { commitment: "confirmed" });
  }
}

/** Create ATAs and mint test USDC to each owner (payer = mint authority). */
async function mintUsdc(ctx: Ctx, grants: [PublicKey, bigint][]): Promise<void> {
  for (let i = 0; i < grants.length; i += 4) {
    const tx = new Transaction();
    for (const [owner, amount] of grants.slice(i, i + 4)) {
      const ata = getAssociatedTokenAddressSync(ctx.collateralMint, owner);
      tx.add(createAssociatedTokenAccountIdempotentInstruction(ctx.payer.publicKey, ata, owner, ctx.collateralMint));
      tx.add(createMintToInstruction(ctx.collateralMint, ata, ctx.payer.publicKey, amount));
    }
    await sendAndConfirmTransaction(ctx.conn, tx, [ctx.payer], { commitment: "confirmed" });
  }
}

async function setMockPrice(ctx: Ctx, price: bigint, conf: bigint): Promise<string> {
  const sig = await ctx.program.methods
    .setMockPrice(bn(price), bn(conf))
    .accountsPartial({ authority: ctx.payer.publicKey, market: ctx.market, mockOracle: ctx.mockOracle })
    .signers([ctx.payer])
    .rpc({ commitment: "confirmed" });
  ctx.lastPriceSetMs = Date.now();
  ctx.lastPrice = price;
  ctx.lastConf = conf;
  return sig;
}

/** Re-publish the current mock price well before MAX_PRICE_AGE (30 s): devnet confirmations and clock drift eat most of it. */
async function keepPriceFresh(ctx: Ctx): Promise<void> {
  if (Date.now() - ctx.lastPriceSetMs > 5_000) await setMockPrice(ctx, ctx.lastPrice, ctx.lastConf);
}

// ------------------------------------------------------------------------------------ positions

interface PositionRow {
  pubkey: PublicKey;
  owner: PublicKey;
  side: Side;
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
  lastFundingIndex: bigint;
  adlTakenTotal: bigint;
}

async function fetchPositions(ctx: Ctx): Promise<PositionRow[]> {
  const rows = await ctx.program.account.position.all([{ memcmp: { offset: 8, bytes: ctx.market.toBase58() } }]);
  return rows.map((r) => ({
    pubkey: r.publicKey,
    owner: r.account.owner,
    side: sideOf(r.account.side as { long?: object; short?: object }),
    size: b(r.account.size),
    entryPrice: b(r.account.entryPrice),
    margin: b(r.account.margin),
    lastFundingIndex: b(r.account.lastFundingIndex),
    adlTakenTotal: b(r.account.adlTakenTotal),
  }));
}

function positionPda(ctx: Ctx, owner: PublicKey): PublicKey {
  return pda(ctx.program.programId, [Buffer.from("pos"), ctx.market.toBuffer(), owner.toBuffer()]);
}

/** Equity / maintenance at `mark`, using the same core math as the program. */
function health(p: PositionRow, mark: bigint, fundingIndex: bigint, mmBps: bigint) {
  const pnl = unrealizedPnl(p.side, p.size, p.entryPrice, mark);
  const funding = fundingOwed(p.side, p.size, p.lastFundingIndex, fundingIndex);
  const eq = equityOf(p.margin, pnl, funding);
  const mm = maintenanceMargin(p.size, mark, mmBps);
  return { pnl, funding, eq, mm, liquidatable: isLiquidatable(eq, mm) };
}

async function openPositions(ctx: Ctx, traders: { spec: TraderSpec; kp: Keypair }[]): Promise<void> {
  for (const { spec, kp } of traders) {
    await keepPriceFresh(ctx);
    await ctx.program.methods
      .openPosition(sideEnum(spec.side), bn(spec.size), bn(spec.margin))
      .accountsPartial({
        owner: kp.publicKey,
        market: ctx.market,
        position: positionPda(ctx, kp.publicKey),
        insuranceFund: ctx.insuranceFund,
        vault: ctx.vault,
        userCollateral: getAssociatedTokenAddressSync(ctx.collateralMint, kp.publicKey),
        oracle: ctx.mockOracle,
      })
      .signers([kp])
      .rpc({ commitment: "confirmed" });
    const lev = (spec.size * ENTRY_PRICE) / spec.margin / ONE; // display only (integer x)
    console.log(
      `  ${spec.label.padEnd(14)} ${spec.side.padEnd(5)} size ${base(spec.size).padStart(12)}  margin ${usdc(spec.margin).padStart(18)}  ~${lev}x`,
    );
  }
}

// ------------------------------------------------------------------------------------ ADL

/** Drive one ADL event to completion: PASS 1 snapshot (key order), PASS 2 apply (rule order). */
async function runAdl(ctx: Ctx, cursorPk: PublicKey): Promise<void> {
  const program = ctx.program;
  let cursor = await program.account.adlCursor.fetch(cursorPk);
  const market = await mustFetchMarket(program, ctx.market);
  const rule = ruleOf(cursor.rule as { queue?: object; proRataRisk?: object });
  const bankruptSide = sideOf(cursor.bankruptSide as { long?: object; short?: object });
  const candSide: Side = bankruptSide === "LONG" ? "SHORT" : "LONG";
  const mark = b(cursor.markPrice);
  const fundingIndex = b(market.fundingIndex);

  // Every open candidate-side position, strictly ascending pubkey bytes (snapshot order).
  const side = (await fetchPositions(ctx))
    .filter((p) => p.side === candSide && p.size > 0n)
    .sort((x, y) => compareKeys(keyToHex(x.pubkey.toBase58()), keyToHex(y.pubkey.toBase58())));

  // Candidates (pnl > 0 at the frozen mark) and the reference allocation from @astraea/core.
  const cands: { row: PositionRow; c: Candidate }[] = [];
  for (const row of side) {
    const pnl = unrealizedPnl(row.side, row.size, row.entryPrice, mark);
    if (pnl <= 0n) continue;
    const funding = fundingOwed(row.side, row.size, row.lastFundingIndex, fundingIndex);
    const eq = equityOf(row.margin, pnl, funding);
    cands.push({
      row,
      c: {
        key: keyToHex(row.pubkey.toBase58()),
        pnl,
        margin: row.margin,
        equity: eq > 0n ? eq : 0n,
        notional: notionalOf(row.size, mark),
      },
    });
  }
  const shortfall = b(cursor.shortfallRemaining);
  // Mirror the on-chain path exactly: batched PRO_RATA_RISK (> ADL_BATCH candidates) runs the
  // sequential water-fill in key order (cands are key-sorted); everything else the one-shot allocate.
  const batchedProRata = rule === "PRO_RATA_RISK" && cands.length > ADL_BATCH;
  const predicted = batchedProRata
    ? allocateProRataSequential(
        cands.map((x) => x.c),
        shortfall,
      )
    : allocate(
        rule,
        cands.map((x) => x.c),
        shortfall,
      );
  const predictedByKey = new Map(predicted.allocations.map((a) => [a.key, a.take]));
  console.log(
    `  ADL event #${b(cursor.eventId)}  rule=${rule}  mark=${usdc(mark)}  shortfall=${usdc(shortfall)}  ` +
      `candidates=${cands.length}/${side.length} ${candSide.toLowerCase()}s  predicted socialized=${usdc(predicted.socialized)}`,
  );

  const events: ParsedEvent[] = [];
  const metas = (rows: PositionRow[]): AccountMeta[] => rows.map((r) => ({ pubkey: r.pubkey, isSigner: false, isWritable: true }));
  const send = async (rows: PositionRow[]) => {
    const sig = await program.methods
      .adlStep()
      .accountsPartial({
        caller: ctx.payer.publicKey,
        market: ctx.market,
        adlCursor: cursorPk,
        // On-chain processing order of the event (written by the snapshot, enforced in PASS 2).
        adlRanking: PublicKey.findProgramAddressSync([Buffer.from("adl_rank"), cursorPk.toBuffer()], program.programId)[0],
        systemProgram: SystemProgram.programId,
      })
      .remainingAccounts(metas(rows))
      .preInstructions([computeLimitIx()])
      .signers([ctx.payer])
      .rpc({ commitment: "confirmed" });
    events.push(...(await eventsOf(ctx, sig)));
    cursor = await program.account.adlCursor.fetch(cursorPk);
  };

  // PASS 1: snapshot in key order (if everything fits one batch, the program also applies it).
  let i = 0;
  let steps = 0;
  while (!cursor.done && cursor.rankedUntil === 0 && !isU128Max(cursor.lastScore)) {
    if (i > 0 && i >= side.length) throw new Error("ADL snapshot incomplete after listing every position (OI mismatch)");
    await send(side.slice(i, i + ADL_BATCH));
    i += ADL_BATCH;
    steps++;
  }

  // PASS 2: apply in canonical order (QUEUE: rank order; PRO_RATA_RISK: key order).
  if (!cursor.done) {
    const order = rule === "QUEUE" ? rankQueue(cands.map((x) => x.c)).map((k) => cands[k]!.row) : cands.map((x) => x.row);
    if (order.length <= ADL_BATCH) {
      await send(order);
      steps++;
    } else {
      for (let j = 0; j < order.length && !cursor.done; j += ADL_BATCH) {
        await send(order.slice(j, j + ADL_BATCH));
        steps++;
      }
    }
  }
  if (!cursor.done) throw new Error(`ADL event ${b(cursor.eventId)} not finished after ${steps} steps`);

  // Report: predicted vs on-chain, in processing order.
  console.log(`  adl_step x${steps}: taken ${usdc(b(cursor.totalTaken))}, socialized ${usdc(b(cursor.socialized))}`);
  console.log(`    ${"rank".padEnd(4)} ${"position".padEnd(14)} ${"predicted".padStart(16)} ${"on-chain".padStart(16)} ${"size cut".padStart(12)}`);
  let mismatch = false;
  for (const ev of events) {
    if (ev.name === "adlexecuted") {
      const d = ev.data as { owner: PublicKey; position: PublicKey; rank: number; taken: BN; sizeReduced: BN };
      const pred = predictedByKey.get(keyToHex(d.position.toBase58())) ?? 0n;
      const taken = b(d.taken);
      if (pred !== taken) mismatch = true;
      console.log(
        `    ${String(d.rank).padEnd(4)} ${labelOf(ctx, d.owner).padEnd(14)} ${usdc(pred).padStart(16)} ${usdc(taken).padStart(16)} ${base(b(d.sizeReduced)).padStart(12)}`,
      );
    } else if (ev.name === "socializedloss") {
      const d = ev.data as { socialized: BN };
      console.log(`    socialized loss: ${usdc(b(d.socialized))} (explicit SocializedLoss event)`);
    }
  }
  const refName = batchedProRata ? "allocateProRataSequential()" : "allocate()";
  if (mismatch) {
    console.log(`    WARNING: on-chain takes differ from @astraea/core ${refName} (Rust/TS parity broken)`);
  } else {
    console.log(`    on-chain takes == @astraea/core ${refName} (bit-identical)`);
  }
}

// ------------------------------------------------------------------------------------ liquidations

async function liquidateAll(ctx: Ctx): Promise<number> {
  const program = ctx.program;
  let adlEvents = 0;
  for (;;) {
    await keepPriceFresh(ctx);
    const market = await mustFetchMarket(program, ctx.market);
    const mmBps = BigInt(market.mmBaseBps) + BigInt(market.mmAddonBps);
    const mark = ctx.lastPrice;
    // Next target: the liquidatable position with the highest equity first (its residual feeds
    // insurance before the bankrupt ones draw on it).
    const targets = (await fetchPositions(ctx))
      .filter((p) => p.size > 0n)
      .map((p) => ({ p, h: health(p, mark, b(market.fundingIndex), mmBps) }))
      .filter((x) => x.h.liquidatable)
      .sort((x, y) => (x.h.eq === y.h.eq ? 0 : x.h.eq > y.h.eq ? -1 : 1));
    const next = targets[0];
    if (!next) return adlEvents;

    const nextEventId = b(market.nextAdlEventId);
    const adlCursor = pda(program.programId, [Buffer.from("adl"), ctx.market.toBuffer(), u64Le(nextEventId)]);
    const sig = await program.methods
      .liquidate()
      .accountsPartial({
        liquidator: ctx.payer.publicKey,
        market: ctx.market,
        position: next.p.pubkey,
        insuranceFund: ctx.insuranceFund,
        adlCursor,
        oracle: ctx.mockOracle,
      })
      .signers([ctx.payer])
      .rpc({ commitment: "confirmed" });
    const ev = (await eventsOf(ctx, sig)).find((e) => e.name === "liquidated");
    const d = ev?.data as { equity: BN; toInsurance: BN; insuranceUsed: BN; shortfall: BN } | undefined;
    const shortfall = d ? b(d.shortfall) : 0n;
    console.log(
      `  liquidated ${labelOf(ctx, next.p.owner).padEnd(14)} equity ${usdc(d ? b(d.equity) : next.h.eq).padStart(18)}  ` +
        `-> insurance +${usdc(d ? b(d.toInsurance) : 0n)} / -${usdc(d ? b(d.insuranceUsed) : 0n)}  shortfall ${usdc(shortfall)}`,
    );

    const after: MarketView = await mustFetchMarket(program, ctx.market);
    if (after.adlInProgress) {
      adlEvents++;
      await runAdl(ctx, after.activeAdlCursor.equals(PublicKey.default) ? adlCursor : after.activeAdlCursor);
    }
  }
}

// ------------------------------------------------------------------------------------ main

async function main(): Promise<void> {
  const { values, payer } = parseCommonArgs(process.argv.slice(2), {
    rule: { type: "string", default: "PRO_RATA_RISK" },
    crash: { type: "string", default: "80" },
    insurance: { type: "string", default: "5" },
    "save-keys": { type: "boolean", default: false },
    "skip-window": { type: "boolean", default: false },
    "time-travel": { type: "boolean", default: false },
    "allow-remote": { type: "boolean", default: false },
  });
  const rule = String(values.rule).toUpperCase();
  if (rule !== "QUEUE" && rule !== "PRO_RATA_RISK") throw new Error("--rule must be QUEUE or PRO_RATA_RISK");
  const parseUsdc = (s: unknown, what: string): bigint => {
    const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(s));
    if (!m) throw new Error(`--${what} must be a decimal USDC amount with at most 6 decimals`);
    return BigInt(m[1]!) * ONE + BigInt((m[2] ?? "").padEnd(6, "0"));
  };
  const crashPrice = parseUsdc(values.crash, "crash");
  const insuranceSeed = parseUsdc(values.insurance, "insurance");
  if (crashPrice === 0n || crashPrice >= ENTRY_PRICE) throw new Error("--crash must be > 0 and below the 100 USDC entry");

  const rpc = guardedRpc(values);
  const conn = makeConnection(rpc);
  // Genesis-hash check: the URL regex in guardedRpc misses custom mainnet endpoints.
  await assertNotMainnet(conn);
  const program = makeProgram(conn, payer);

  step(`Astraea ADL cascade demo on ${rpc}`);
  await assertProgramsDeployed(conn, program, false);
  let windowEnabled = values["skip-window"] !== true;
  if (windowEnabled) {
    const [pm, meta] = await Promise.all([conn.getAccountInfo(PM_AMM_PROGRAM_ID), conn.getAccountInfo(TOKEN_METADATA_PROGRAM_ID)]);
    if (!pm?.executable || !meta?.executable) {
      console.log("  pm-AMM / Metaplex not on this cluster: risk-window steps skipped (use anchor localnet to clone them)");
      windowEnabled = false;
    }
  }
  if (isLocalRpc(rpc) && (await conn.getBalance(payer.publicKey)) < 5 * LAMPORTS_PER_SOL) {
    const sig = await conn.requestAirdrop(payer.publicKey, 20 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction({ signature: sig, ...(await conn.getLatestBlockhash("confirmed")) }, "confirmed");
  }

  // ---- 1. mint, market, oracle, insurance, pm pool
  step("1. Fresh test-USDC mint and mock-oracle market");
  const symbol = `DEMO-${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const collateralMint = await createMint(conn, payer, payer.publicKey, null, 6, Keypair.generate(), { commitment: "confirmed" });
  const market = marketPda(program.programId, symbol);
  const pid = program.programId;
  const ctx: Ctx = {
    conn,
    rpc,
    program,
    payer,
    parser: new EventParser(pid, program.coder),
    market,
    mockOracle: pda(pid, [Buffer.from("mock_oracle"), market.toBuffer()]),
    insuranceFund: pda(pid, [Buffer.from("insurance"), market.toBuffer()]),
    vault: pda(pid, [Buffer.from("vault"), market.toBuffer()]),
    collateralMint,
    labels: new Map(),
    lastPriceSetMs: 0,
    lastPrice: ENTRY_PRICE,
    lastConf: bpsOf(ENTRY_PRICE, TIGHT_CONF_BPS),
  };
  const pmPool = pda(pid, [Buffer.from("pm_pool"), market.toBuffer()]);
  const payerUsdc = getAssociatedTokenAddressSync(collateralMint, payer.publicKey);

  await program.methods
    .initMarket({
      symbol,
      oracleMode: { mock: {} },
      pythFeed: Array<number>(32).fill(0),
      adlRule: ruleEnum(rule),
      imBps: 0,
      mmBaseBps: 0,
      takerFeeBps: 0,
    })
    .accountsPartial({
      authority: payer.publicKey,
      // init_market is admin-only: the payer must be the program's upgrade authority.
      programData: await assertUpgradeAuthority(program.provider.connection, pid, payer.publicKey),
      market,
      insuranceFund: ctx.insuranceFund,
      collateralMint,
      vault: ctx.vault,
      pmAuthority: pmAuthorityPda(pid),
      pmPool,
      oracle: ctx.mockOracle,
    })
    .signers([payer])
    .rpc({ commitment: "confirmed" });
  await program.methods
    .initMockOracle(bn(ENTRY_PRICE), bn(ctx.lastConf))
    .accountsPartial({ authority: payer.publicKey, market, mockOracle: ctx.mockOracle })
    .signers([payer])
    .rpc({ commitment: "confirmed" });
  await setMockPrice(ctx, ENTRY_PRICE, ctx.lastConf);
  console.log(`  market ${symbol} ${market.toBase58()}  rule=${rule}  mock price ${usdc(ENTRY_PRICE)}  mint ${collateralMint.toBase58()}`);

  // ---- traders
  const traders = SCENARIO.map((spec) => ({ spec, kp: Keypair.generate() }));
  for (const t of traders) ctx.labels.set(t.kp.publicKey.toBase58(), t.spec.label);
  if (values["save-keys"] === true) {
    const dir = resolve(REPO_ROOT, "keys", "demo-cascade", symbol);
    mkdirSync(dir, { recursive: true });
    for (const t of traders) {
      writeFileSync(resolve(dir, `${t.spec.label.split(" ")[0]}.json`), JSON.stringify(Array.from(t.kp.secretKey)), { mode: 0o600 });
    }
    console.log(`  trader keypairs saved to ${dir} (gitignored)`);
  }
  await fundSol(ctx, traders.map((t) => t.kp.publicKey), isLocalRpc(rpc) ? 1 : 0.02);
  await mintUsdc(ctx, [
    [payer.publicKey, 1_000n * ONE],
    ...traders.map((t): [PublicKey, bigint] => [t.kp.publicKey, t.spec.margin]),
  ]);

  await program.methods
    .topUpInsurance(bn(insuranceSeed))
    .accountsPartial({
      depositor: payer.publicKey,
      market,
      insuranceFund: ctx.insuranceFund,
      vault: ctx.vault,
      depositorCollateral: payerUsdc,
    })
    .signers([payer])
    .rpc({ commitment: "confirmed" });
  console.log(`  insurance fund seeded with ${usdc(insuranceSeed)} (deliberately thin)`);

  // ---- risk window 1 (before the cascade, so adl_count_at_start = 0)
  let window: OpenedWindow | null = null;
  if (windowEnabled) {
    step("2. ADL-risk window on pm-AMM (\"will ADL trigger in this window?\")");
    await program.methods
      .fundPmPool(bn(100n * ONE))
      .accountsPartial({ funder: payer.publicKey, market, pmPool, funderCollateral: payerUsdc })
      .signers([payer])
      .rpc({ commitment: "confirmed" });
    await ensurePmAuthorityFunded(conn, program, payer);
    window = await openRiskWindow(program, payer, market);
    console.log(
      `  window ${window.windowId} pm_market ${window.pmMarket.toBase58()}  seed ${usdc(window.seedLiquidity)}  ` +
        `P(ADL) ${fmtProb(await pmYesProbability(conn, window.pmMarket))}`,
    );
  }

  // ---- 2. positions
  step("3. Traders open positions at 100 USDC");
  await openPositions(ctx, traders);
  if (window) {
    try {
      await program.methods
        .sampleTwap()
        .accountsPartial({ caller: payer.publicKey, market, riskWindow: window.riskWindow, pmMarket: window.pmMarket })
        .signers([payer])
        .rpc({ commitment: "confirmed" });
      const w = await program.account.riskWindow.fetch(window.riskWindow);
      console.log(`  TWAP sample #${w.sampleCount}: P(ADL) twap ${fmtProb(b(w.lastTwap))}`);
    } catch (e) {
      console.log(`  sample_twap skipped: ${errText(e).split("\n")[0]}`);
    }
  }

  // ---- 3. crash (and a rejected update)
  step(`4. Price crash ${usdc(ENTRY_PRICE)} -> ${usdc(crashPrice)}`);
  await setMockPrice(ctx, crashPrice, bpsOf(crashPrice, WIDE_CONF_BPS));
  const victim = (await fetchPositions(ctx)).find((p) => p.side === "LONG" && p.size > 0n);
  if (victim) {
    const m = await mustFetchMarket(program, market);
    try {
      await program.methods
        .liquidate()
        .accountsPartial({
          liquidator: payer.publicKey,
          market,
          position: victim.pubkey,
          insuranceFund: ctx.insuranceFund,
          adlCursor: pda(pid, [Buffer.from("adl"), market.toBuffer(), u64Le(b(m.nextAdlEventId))]),
          oracle: ctx.mockOracle,
        })
        .signers([payer])
        .rpc({ commitment: "confirmed" });
      console.log("  WARNING: liquidation at a 2%-confidence price was accepted (expected ConfidenceTooWide)");
    } catch (e) {
      const t = errText(e);
      const why = /ConfidenceTooWide/.test(t) ? "ConfidenceTooWide" : t.split("\n")[0];
      console.log(`  conf ${WIDE_CONF_BPS} bps > MAX_CONF_BPS: liquidation REJECTED (${why}) - never liquidate on a bad price`);
    }
  }
  await setMockPrice(ctx, crashPrice, bpsOf(crashPrice, TIGHT_CONF_BPS));
  console.log(`  valid print: ${usdc(crashPrice)} conf ${TIGHT_CONF_BPS} bp`);

  // ---- 4/5. liquidations + ADL
  step("5. Liquidations -> insurance -> ADL");
  const adlEvents = await liquidateAll(ctx);

  // ---- summary
  step("6. Result");
  const m = await mustFetchMarket(program, market);
  const fund = await program.account.insuranceFund.fetch(ctx.insuranceFund);
  console.log(
    `  adl events ${adlEvents} (market.adl_count ${b(m.adlCount)})  total ADL taken ${usdc(b(m.totalAdlTaken))}  ` +
      `socialized ${usdc(b(m.totalSocializedLoss))}  insurance ${usdc(b(fund.balance))}`,
  );
  for (const p of (await fetchPositions(ctx)).sort((x, y) => labelOf(ctx, x.owner).localeCompare(labelOf(ctx, y.owner)))) {
    console.log(
      `  ${labelOf(ctx, p.owner).padEnd(14)} size ${base(p.size).padStart(12)}  margin ${usdc(p.margin).padStart(18)}  ADL taken ${usdc(p.adlTakenTotal)}`,
    );
  }

  // ---- 6. window resolution
  if (window) {
    step("7. Resolve the ADL-risk window (outcome derived from adl_count, no argument decides it)");
    try {
      await program.methods
        .sampleTwap()
        .accountsPartial({ caller: payer.publicKey, market, riskWindow: window.riskWindow, pmMarket: window.pmMarket })
        .signers([payer])
        .rpc({ commitment: "confirmed" });
    } catch {
      // MIN_SAMPLE_INTERVAL_SECS not elapsed yet: fine for the demo.
    }
    const w = await program.account.riskWindow.fetch(window.riskWindow);
    console.log(`  P(ADL) spot ${fmtProb(await pmYesProbability(conn, window.pmMarket))}  twap ${fmtProb(b(w.lastTwap))}`);
    let now = await clusterNow(conn);
    if (now < window.endTs && values["time-travel"] === true && (await timeTravelTo(rpc, window.endTs))) {
      await waitForClusterTime(conn, window.endTs);
      now = await clusterNow(conn);
    }
    if (now >= window.endTs) {
      const r = await resolveRiskWindow(program, payer, market, window.riskWindow);
      console.log(
        `  window ${window.windowId} resolved ${r.outcomeYes ? "YES: ADL happened, YES holders get paid" : "NO"}  ` +
          `(adl_count ${r.adlCountAtStart} -> ${r.adlCountAtEnd})  P(ADL) now ${fmtProb(await pmYesProbability(conn, window.pmMarket))}`,
      );
    } else {
      console.log(
        `  window ends in ${window.endTs - now}s; expected outcome: ${b(m.adlCount) > 0n ? "YES" : "NO"}. ` +
          `Re-run with --time-travel on surfpool, or later: pnpm tsx scripts/open-window.ts --keypair <path> --market ${symbol}` +
          (isLocalRpc(rpc) ? "" : " --rpc <url> --allow-remote"),
      );
    }
  }

  step(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => {
  console.error(errText(e) || e);
  process.exit(1);
});
