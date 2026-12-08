/**
 * Roll the ADL-risk window of an Astraea market: resolve the current window if it has ended, then
 * open the next one (pm-AMM market created by CPI with the ["pm_authority"] PDA as authority).
 *
 * Usage:
 *   pnpm tsx scripts/open-window.ts --keypair <path> --market <SYMBOL> [--rpc <url>] [--no-open]
 *     [--resolve-only] [--pm-sol <SOL>] [--time-travel] [--allow-remote]
 *
 * Defaults to a LOCAL validator (http://127.0.0.1:8899). Any non-local RPC needs --allow-remote;
 * mainnet is always refused. --time-travel (surfpool only) jumps the clock past the window end.
 *
 * Also used as a library by scripts/demo-cascade.ts (main() only runs when executed directly).
 */
import { randomBytes } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
// @coral-xyz/anchor is CommonJS: Node ESM cannot see its named exports, so destructure the default.
import anchorPkg from "@coral-xyz/anchor";
import type { BN as AnchorBN, EventParser as AnchorEventParser, Idl, Program as AnchorProgram } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
  sendAndConfirmTransaction,
  type Connection,
} from "@solana/web3.js";
import { formatScaled, pmYesProbability1e6, i80f48ToProb1e6, PROB_SCALE } from "@astraea/core";
import type { Astraea } from "../target/types/astraea.js";
import { connection as makeConnection, loadAstraeaIdl, parseCommonArgs } from "./lib/common.js";
import { assertNotMainnet } from "./lib.js";

// ------------------------------------------------------------------------------------ constants

export const LOCAL_RPC = "http://127.0.0.1:8899";
export const PM_AMM_PROGRAM_ID = new PublicKey("8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj");
export const TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/** open_risk_window does initialize_market + deposit_liquidity CPIs: request the max. */
export const MAX_CU = 1_400_000;
/** Lamports kept on the pm_authority PDA (it pays rent for pm-AMM / Metaplex / ATA inits). */
export const DEFAULT_PM_AUTHORITY_SOL = 0.2;
const U128_MAX = (1n << 128n) - 1n;

export const { AnchorProvider, BN, EventParser, Program } = anchorPkg;
export type BN = AnchorBN;
export type EventParser = AnchorEventParser;
export type AstraeaProgram = AnchorProgram<Astraea>;

// ------------------------------------------------------------------------------------ cluster guard

export function isLocalRpc(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Pick the RPC (explicit --rpc, else local validator) and refuse anything unsafe:
 * mainnet always, any other non-local cluster unless `allowRemote`. URL check only: callers must
 * also run `assertNotMainnet(conn)` (genesis hash) once connected.
 */
export function guardedRpc(values: Record<string, unknown>): string {
  const rpc = typeof values.rpc === "string" ? values.rpc : LOCAL_RPC;
  if (/mainnet/i.test(rpc)) throw new Error(`refusing to run against mainnet RPC ${rpc}`);
  if (!isLocalRpc(rpc) && values["allow-remote"] !== true) {
    throw new Error(
      `refusing non-local RPC ${rpc}: this script spends SOL and creates accounts. ` +
        `Start a local validator (anchor localnet / surfpool) or pass --allow-remote explicitly.`,
    );
  }
  return rpc;
}

// ------------------------------------------------------------------------------------ program setup

/** Minimal Anchor wallet backed by a Keypair (avoids the Node-only NodeWallet export). */
export function keypairWallet(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    payer: kp,
    async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
      if (tx instanceof VersionedTransaction) tx.sign([kp]);
      else tx.partialSign(kp);
      return tx;
    },
    async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
      for (const tx of txs) {
        if (tx instanceof VersionedTransaction) tx.sign([kp]);
        else tx.partialSign(kp);
      }
      return txs;
    },
  };
}

export function makeProgram(conn: Connection, payer: Keypair): AstraeaProgram {
  const provider = new AnchorProvider(conn, keypairWallet(payer), { commitment: "confirmed", preflightCommitment: "confirmed" });
  return new Program(loadAstraeaIdl() as Idl, provider) as unknown as AstraeaProgram;
}

/** Fail early with a clear message when the program (or pm-AMM) is not on this cluster. */
export async function assertProgramsDeployed(conn: Connection, program: AstraeaProgram, needPmAmm: boolean): Promise<void> {
  const ids: [string, PublicKey][] = [["astraea", program.programId]];
  if (needPmAmm) ids.push(["pm-AMM", PM_AMM_PROGRAM_ID], ["Metaplex token-metadata", TOKEN_METADATA_PROGRAM_ID]);
  for (const [name, id] of ids) {
    const info = await conn.getAccountInfo(id);
    if (!info || !info.executable) {
      throw new Error(
        `${name} program ${id.toBase58()} is not deployed on this cluster. ` +
          `Run \`anchor localnet\` (Anchor.toml clones pm-AMM, Metaplex and the Pyth receiver) or surfpool first.`,
      );
    }
  }
}

/** Fields of the Astraea `Market` account used by the scripts (anchor decodes them camelCase). */
export interface MarketView {
  authority: PublicKey;
  symbol: string;
  collateralMint: PublicKey;
  vault: PublicKey;
  insuranceFund: PublicKey;
  oracle: PublicKey;
  pmPool: PublicKey;
  lastPrice: BN;
  imBps: number;
  mmBaseBps: number;
  mmAddonBps: number;
  feeInsBps: number;
  adlRule: { queue?: object; proRataRisk?: object };
  adlCount: BN;
  nextAdlEventId: BN;
  adlInProgress: boolean;
  activeAdlCursor: PublicKey;
  totalAdlTaken: BN;
  totalSocializedLoss: BN;
  openInterestLong: BN;
  openInterestShort: BN;
  fundingIndex: BN;
  totalMargin: BN;
  positionCount: BN;
  currentWindowId: BN;
  currentRiskWindow: PublicKey;
}

/**
 * Fetch an Astraea Market. The IDL names this account `Market` (older IDLs used
 * `astraea::state::Market`, exposed as `astraeaStateMarket`); accept either.
 */
export async function fetchMarket(program: AstraeaProgram, pk: PublicKey): Promise<MarketView | null> {
  const ns = program.account as unknown as Record<string, { fetchNullable(pk: PublicKey): Promise<unknown> } | undefined>;
  const client = ns.market ?? ns.astraeaStateMarket;
  if (!client) throw new Error("Market account not found in the Astraea IDL");
  return (await client.fetchNullable(pk)) as MarketView | null;
}

export async function mustFetchMarket(program: AstraeaProgram, pk: PublicKey): Promise<MarketView> {
  const m = await fetchMarket(program, pk);
  if (!m) throw new Error(`Astraea market ${pk.toBase58()} not found`);
  return m;
}

export function computeLimitIx(units = MAX_CU) {
  return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

// ------------------------------------------------------------------------------------ PDAs

export function u64Le(x: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
}

export function pmAuthorityPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("pm_authority")], programId)[0];
}

export function marketPda(programId: PublicKey, symbol: string): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("market"), Buffer.from(symbol)], programId)[0];
}

export function windowPda(programId: PublicKey, market: PublicKey, windowId: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("window"), market.toBuffer(), u64Le(windowId)], programId)[0];
}

export interface PmPdas {
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  yesMetadata: PublicKey;
  noMetadata: PublicKey;
}

/** pm-AMM PDAs for a market id (seeds per config/devnet.json pmAmm.seeds). */
export function pmPdas(pmMarketId: bigint): PmPdas {
  const find = (seeds: Buffer[], pid = PM_AMM_PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds, pid)[0];
  const market = find([Buffer.from("market"), u64Le(pmMarketId)]);
  const yesMint = find([Buffer.from("yes_mint"), market.toBuffer()]);
  const noMint = find([Buffer.from("no_mint"), market.toBuffer()]);
  const meta = (mint: PublicKey) =>
    find([Buffer.from("metadata"), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], TOKEN_METADATA_PROGRAM_ID);
  return {
    market,
    yesMint,
    noMint,
    vault: find([Buffer.from("vault"), market.toBuffer()]),
    poolYes: find([Buffer.from("pool_yes"), market.toBuffer()]),
    poolNo: find([Buffer.from("pool_no"), market.toBuffer()]),
    yesMetadata: meta(yesMint),
    noMetadata: meta(noMint),
  };
}

export function pmLpPosition(pmMarket: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("lp"), pmMarket.toBuffer(), owner.toBuffer()], PM_AMM_PROGRAM_ID)[0];
}

/** Hard-to-predict pm-AMM market id (global namespace; anyone can squat a predictable id). */
export function randomPmMarketId(): bigint {
  const id = randomBytes(8).readBigUInt64LE();
  return id === 0n ? 1n : id;
}

// ------------------------------------------------------------------------------------ pm-AMM market read

export interface PmMarketView {
  endTs: bigint;
  lZero: bigint;
  reserveYes: bigint;
  reserveNo: bigint;
  lastAccrualTs: bigint;
  resolved: boolean;
  /** on-chain: 0 = none, 1 = YES, 2 = NO */
  winningSide: number;
  initialPrice: bigint;
}

/** Decode the pm-AMM Market account by byte layout (layout of idl/pm_amm.json). */
export function decodePmMarket(data: Buffer): PmMarketView {
  // 8 disc + authority 32 + market_id 8 + 6 pubkeys (collateral, yes, no, vault, pool_yes, pool_no)
  let o = 8 + 32 + 8 + 6 * 32;
  const i64 = () => {
    const v = data.readBigInt64LE(o);
    o += 8;
    return v;
  };
  const u64 = () => {
    const v = data.readBigUInt64LE(o);
    o += 8;
    return v;
  };
  const u128 = () => {
    const lo = data.readBigUInt64LE(o);
    const hi = data.readBigUInt64LE(o + 8);
    o += 16;
    return (hi << 64n) | lo;
  };
  i64(); // start_ts
  const endTs = i64();
  const lZero = u128();
  const reserveYes = u128();
  const reserveNo = u128();
  const lastAccrualTs = i64();
  u128(); // cum_yes_per_share
  u128(); // cum_no_per_share
  u64(); // total_yes_distributed
  u64(); // total_no_distributed
  u128(); // total_lp_shares
  const resolved = data.readUInt8(o) !== 0;
  const winningSide = data.readUInt8(o + 1);
  o += 3; // resolved, winning_side, bump
  o += 64; // name
  const initialPrice = u128();
  return { endTs, lZero, reserveYes, reserveNo, lastAccrualTs, resolved, winningSide, initialPrice };
}

/** Implied YES probability (1e6 scale), fixed-point only; null if the account is missing. */
export async function pmYesProbability(conn: Connection, pmMarket: PublicKey): Promise<bigint | null> {
  const info = await conn.getAccountInfo(pmMarket, "confirmed");
  if (!info || !info.owner.equals(PM_AMM_PROGRAM_ID)) return null;
  const m = decodePmMarket(info.data);
  // Mirrors Rust implied_yes_probability: winning_side 1 = YES, 2 = NO, anything else = unknown.
  if (m.resolved) return m.winningSide === 1 ? PROB_SCALE : m.winningSide === 2 ? 0n : null;
  if (m.lZero === 0n) return i80f48ToProb1e6(m.initialPrice);
  return pmYesProbability1e6(m.lZero, m.reserveYes, m.reserveNo, m.endTs, m.lastAccrualTs);
}

export function fmtProb(p: bigint | null): string {
  return p === null ? "n/a" : `${formatScaled(p * 100n, PROB_SCALE, 2)}%`;
}

// ------------------------------------------------------------------------------------ actions

/** Top the ["pm_authority"] PDA up to `targetSol` (it must stay a data-less System account). */
export async function ensurePmAuthorityFunded(
  conn: Connection,
  program: AstraeaProgram,
  payer: Keypair,
  targetSol = DEFAULT_PM_AUTHORITY_SOL,
): Promise<PublicKey> {
  const pmAuthority = pmAuthorityPda(program.programId);
  const target = BigInt(Math.round(targetSol * LAMPORTS_PER_SOL));
  const have = BigInt(await conn.getBalance(pmAuthority, "confirmed"));
  if (have < target / 2n) {
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: pmAuthority, lamports: target - have }),
    );
    await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
    console.log(`  pm_authority ${pmAuthority.toBase58()} funded to ${formatScaled(target, BigInt(LAMPORTS_PER_SOL), 3)} SOL`);
  }
  return pmAuthority;
}

export interface OpenedWindow {
  signature: string;
  windowId: bigint;
  riskWindow: PublicKey;
  pmMarketId: bigint;
  pmMarket: PublicKey;
  endTs: bigint;
  seedLiquidity: bigint;
}

/** Open window `current_window_id + 1`. Retries with a new pm-AMM id if one is already taken. */
export async function openRiskWindow(program: AstraeaProgram, payer: Keypair, market: PublicKey): Promise<OpenedWindow> {
  const conn = program.provider.connection;
  const m = await mustFetchMarket(program, market);
  const currentId = BigInt(m.currentWindowId.toString());
  const nextId = currentId + 1n;
  const riskWindow = windowPda(program.programId, market, nextId);
  const pmAuthority = pmAuthorityPda(program.programId);
  const previousWindow = currentId === 0n ? null : m.currentRiskWindow;

  for (let attempt = 0; attempt < 3; attempt++) {
    const pmMarketId = randomPmMarketId();
    const pda = pmPdas(pmMarketId);
    if (await conn.getAccountInfo(pda.market, "confirmed")) continue; // squatted id: pick another

    const signature = await program.methods
      .openRiskWindow(new BN(pmMarketId.toString()))
      .accountsPartial({
        caller: payer.publicKey,
        market,
        previousWindow,
        riskWindow,
        pmAuthority,
        pmPool: m.pmPool,
        collateralMint: m.collateralMint,
        pmMarket: pda.market,
        pmYesMint: pda.yesMint,
        pmNoMint: pda.noMint,
        pmVault: pda.vault,
        pmPoolYes: pda.poolYes,
        pmPoolNo: pda.poolNo,
        pmYesMetadata: pda.yesMetadata,
        pmNoMetadata: pda.noMetadata,
        pmLpPosition: pmLpPosition(pda.market, pmAuthority),
        pmAuthorityYes: getAssociatedTokenAddressSync(pda.yesMint, pmAuthority, true),
        pmAuthorityNo: getAssociatedTokenAddressSync(pda.noMint, pmAuthority, true),
      })
      .preInstructions([computeLimitIx()])
      .signers([payer])
      .rpc({ commitment: "confirmed" });

    const w = await program.account.riskWindow.fetch(riskWindow);
    return {
      signature,
      windowId: nextId,
      riskWindow,
      pmMarketId,
      pmMarket: pda.market,
      endTs: BigInt(w.endTs.toString()),
      seedLiquidity: BigInt(w.seedLiquidity.toString()),
    };
  }
  throw new Error("could not find a free pm-AMM market id after 3 attempts");
}

export interface ResolvedWindow {
  signature: string;
  outcomeYes: boolean;
  adlCountAtStart: bigint;
  adlCountAtEnd: bigint;
}

export async function resolveRiskWindow(
  program: AstraeaProgram,
  payer: Keypair,
  market: PublicKey,
  riskWindow: PublicKey,
): Promise<ResolvedWindow> {
  const w = await program.account.riskWindow.fetch(riskWindow);
  const signature = await program.methods
    .resolveRiskWindow()
    .accountsPartial({
      caller: payer.publicKey,
      market,
      riskWindow,
      pmAuthority: pmAuthorityPda(program.programId),
      pmMarket: w.pmMarket,
    })
    .signers([payer])
    .rpc({ commitment: "confirmed" });
  const after = await program.account.riskWindow.fetch(riskWindow);
  const m = await mustFetchMarket(program, market);
  return {
    signature,
    outcomeYes: after.outcomeYes,
    adlCountAtStart: BigInt(after.adlCountAtStart.toString()),
    adlCountAtEnd: BigInt(m.adlCount.toString()),
  };
}

/** Cluster time (unix seconds) from the Clock sysvar. */
export async function clusterNow(conn: Connection): Promise<bigint> {
  const info = await conn.getAccountInfo(new PublicKey("SysvarC1ock11111111111111111111111111111111"), "confirmed");
  if (!info) throw new Error("clock sysvar unavailable");
  // Clock: slot u64, epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64
  return info.data.readBigInt64LE(32);
}

/**
 * surfpool cheatcode: move the cluster clock to `unixSecs` (+ a small margin). Returns false if the
 * RPC does not support it (e.g. solana-test-validator) instead of throwing.
 */
export async function timeTravelTo(rpcUrl: string, unixSecs: bigint): Promise<boolean> {
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "surfnet_timeTravel",
        params: [{ absoluteTimestamp: Number((unixSecs + 5n) * 1000n) }],
      }),
    });
    const body = (await res.json()) as { error?: { message?: string } };
    if (body.error) {
      console.log(`  time travel not supported by this RPC: ${body.error.message ?? "error"}`);
      return false;
    }
    return true;
  } catch (e) {
    console.log(`  time travel failed: ${(e as Error).message}`);
    return false;
  }
}

/** Wait (bounded) until the cluster clock passes `target`. */
export async function waitForClusterTime(conn: Connection, target: bigint, maxMs = 15_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if ((await clusterNow(conn)) >= target) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return (await clusterNow(conn)) >= target;
}

export function isU128Max(x: { toString(): string }): boolean {
  return BigInt(x.toString()) === U128_MAX;
}

// ------------------------------------------------------------------------------------ CLI

async function main(): Promise<void> {
  const { values, payer } = parseCommonArgs(process.argv.slice(2), {
    market: { type: "string" },
    "no-open": { type: "boolean", default: false },
    "resolve-only": { type: "boolean", default: false },
    "pm-sol": { type: "string", default: String(DEFAULT_PM_AUTHORITY_SOL) },
    "time-travel": { type: "boolean", default: false },
    "allow-remote": { type: "boolean", default: false },
  });
  const symbol = values.market;
  if (typeof symbol !== "string" || symbol.length === 0) throw new Error("missing --market <SYMBOL>");
  const rpc = guardedRpc(values);
  const conn = makeConnection(rpc);
  // The URL regex in guardedRpc misses custom mainnet endpoints: check the genesis hash too.
  await assertNotMainnet(conn);
  const program = makeProgram(conn, payer);
  await assertProgramsDeployed(conn, program, true);

  const market = marketPda(program.programId, symbol);
  const m = await fetchMarket(program, market);
  if (!m) throw new Error(`market ${symbol} (${market.toBase58()}) does not exist on ${rpc}`);
  console.log(`market ${symbol} ${market.toBase58()}  adl_count=${m.adlCount.toString()}  window=${m.currentWindowId.toString()}`);

  // ---- resolve the current window if needed
  const currentId = BigInt(m.currentWindowId.toString());
  let canOpen = true;
  if (currentId > 0n) {
    const w = await program.account.riskWindow.fetch(m.currentRiskWindow);
    const p = await pmYesProbability(conn, w.pmMarket);
    console.log(`window ${currentId} pm_market=${w.pmMarket.toBase58()}  P(ADL)=${fmtProb(p)}  resolved=${w.resolved}`);
    if (!w.resolved) {
      const endTs = BigInt(w.endTs.toString());
      let now = await clusterNow(conn);
      if (now < endTs && values["time-travel"] === true && (await timeTravelTo(rpc, endTs))) {
        await waitForClusterTime(conn, endTs);
        now = await clusterNow(conn);
      }
      if (now >= endTs) {
        const r = await resolveRiskWindow(program, payer, market, m.currentRiskWindow);
        console.log(
          `resolved window ${currentId}: ${r.outcomeYes ? "YES (ADL happened)" : "NO (no ADL)"}  ` +
            `adl_count ${r.adlCountAtStart} -> ${r.adlCountAtEnd}  tx ${r.signature}`,
        );
      } else {
        canOpen = false;
        console.log(`window ${currentId} ends in ${endTs - now}s (end_ts ${endTs}); cannot resolve or open the next one yet`);
      }
    }
  }

  if (values["resolve-only"] === true || values["no-open"] === true || !canOpen) return;

  // ---- open the next window
  await ensurePmAuthorityFunded(conn, program, payer, Number(values["pm-sol"]));
  const o = await openRiskWindow(program, payer, market);
  const p = await pmYesProbability(conn, o.pmMarket);
  console.log(
    `opened window ${o.windowId} ${o.riskWindow.toBase58()}  pm_market_id=${o.pmMarketId} (${o.pmMarket.toBase58()})  ` +
      `seed=${formatScaled(o.seedLiquidity)} USDC  end_ts=${o.endTs}  P(ADL)=${fmtProb(p)}  tx ${o.signature}`,
  );
}

const isDirect = process.argv[1] !== undefined && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
