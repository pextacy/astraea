/**
 * Keeper duty 2: liquidations (PLAN section 6, instruction `liquidate`).
 *
 * Flow per market:
 *   1. read Market, chain clock and the market's oracle account; mirror the program's oracle
 *      hygiene (age <= MAX_PRICE_AGE, conf * 1e4 <= price * MAX_CONF_BPS, Full verification for
 *      Pyth). A rejected price means NO liquidations this pass (never liquidate on a bad price).
 *   2. scan every Position of the market (getProgramAccounts, discriminator + market memcmp),
 *      value each with @astraea/core exactly like `liquidate.rs` does on-chain
 *      (unrealizedPnl, fundingOwed against market.funding_index, equity, maintenanceMargin with
 *      mm_base_bps + mm_addon_bps, isLiquidatable strict <).
 *   3. send `liquidate` for each liquidatable position, most under-water first
 *      (equity - maintenance ascending, then pubkey bytes ascending: deterministic across
 *      instances). Market state is re-read after every attempt; the loop stops as soon as an ADL
 *      event is opened (the program rejects `liquidate` while `adl_in_progress`).
 *
 * Safe with multiple instances: every instruction is permissionless and idempotent on-chain
 * (a second liquidation of the same position fails with NotLiquidatable / PositionFlat; a race
 * on the AdlCursor PDA fails the seeds constraint). Such failures are classified as benign races,
 * logged, and the state is re-read; nothing is retried blindly.
 *
 * All money math is bigint fixed-point (price/quote/base 1e6, bps 1e4). No floats.
 *
 * This module also exports the shared chain helpers (account decoders, PDA derivation, oracle
 * reader, transaction sender) used by ./adl.ts.
 */
import { readFileSync } from "node:fs";
import { DEFAULT_IDL_PATH } from "./config.js";
import { confirmByPolling } from "./client.js";
import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  Transaction,
  TransactionInstruction,
  type AccountMeta,
  type Commitment,
} from "@solana/web3.js";
import {
  equity as positionEquity,
  fundingIndexDelta,
  fundingOwed,
  isLiquidatable,
  maintenanceMargin,
  unrealizedPnl,
  BPS_SCALE,
  MAX_CONF_BPS,
  MAX_PRICE_AGE,
  PRICE_SCALE,
  type AdlRule,
  type KeyHex,
  type OracleMode,
  type Side,
} from "@astraea/core";

// =============================================================================================
// Program constants (mirror programs/astraea/src/constants.rs)
// =============================================================================================

export const ASTRAEA_PROGRAM_ID = new PublicKey("BscgHPBcPdy1rSqAFxo3z8fv5UBWXGmQRpHqqit94tvh");
export const PYTH_RECEIVER_PROGRAM_ID = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

const MARKET_SEED = Buffer.from("market");
const POSITION_SEED = Buffer.from("pos");
const INSURANCE_SEED = Buffer.from("insurance");
const ADL_SEED = Buffer.from("adl");
const MOCK_ORACLE_SEED = Buffer.from("mock_oracle");

/** Anchor discriminators: sha256("account:<Name>")[..8] / sha256("global:<ix>")[..8]. */
function discriminator(preimage: string): Buffer {
  return createHash("sha256").update(preimage).digest().subarray(0, 8);
}
export const DISC = {
  market: discriminator("account:Market"),
  position: discriminator("account:Position"),
  insuranceFund: discriminator("account:InsuranceFund"),
  adlCursor: discriminator("account:AdlCursor"),
  mockOracle: discriminator("account:MockOracle"),
  ixLiquidate: discriminator("global:liquidate"),
  ixAdlStep: discriminator("global:adl_step"),
} as const;

/** Pyth PriceUpdateV2 account discriminator. */
const PRICE_UPDATE_V2_DISC = Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]);

// =============================================================================================
// Context
// =============================================================================================

export interface KeeperContext {
  connection: Connection;
  /** Fee payer and signer of every keeper instruction (loaded from --keypair at runtime). */
  payer: Keypair;
  /** Astraea program id (defaults to ASTRAEA_PROGRAM_ID). */
  programId?: PublicKey;
  commitment?: Commitment;
  /** Build and simulate only, never send. */
  dryRun?: boolean;
  /** Optional priority fee (micro-lamports per CU). */
  priorityFeeMicroLamports?: number;
  log?: (msg: string) => void;
}

export function programIdOf(ctx: KeeperContext): PublicKey {
  return ctx.programId ?? ASTRAEA_PROGRAM_ID;
}

export function logOf(ctx: KeeperContext): (msg: string) => void {
  return ctx.log ?? ((m: string) => console.log(m));
}

// =============================================================================================
// PDAs
// =============================================================================================

export function u64Le(x: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
}

export function marketPda(programId: PublicKey, symbol: string): PublicKey {
  return PublicKey.findProgramAddressSync([MARKET_SEED, Buffer.from(symbol)], programId)[0];
}

export function positionPda(programId: PublicKey, market: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([POSITION_SEED, market.toBuffer(), owner.toBuffer()], programId)[0];
}

export function insurancePda(programId: PublicKey, market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([INSURANCE_SEED, market.toBuffer()], programId)[0];
}

export function adlCursorPda(programId: PublicKey, market: PublicKey, eventId: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([ADL_SEED, market.toBuffer(), u64Le(eventId)], programId)[0];
}

export function mockOraclePda(programId: PublicKey, market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([MOCK_ORACLE_SEED, market.toBuffer()], programId)[0];
}

/** 32-byte pubkey -> 64 lowercase hex (byte order == string order; @astraea/core KeyHex). */
export function keyHex(k: PublicKey): KeyHex {
  return Buffer.from(k.toBytes()).toString("hex");
}

// =============================================================================================
// Borsh decoding (layouts mirror programs/astraea/src/state.rs field by field)
// =============================================================================================

class Reader {
  private off: number;
  constructor(
    private readonly buf: Buffer,
    start = 8,
  ) {
    this.off = start;
  }
  private need(n: number): void {
    if (this.off + n > this.buf.length) throw new Error(`account data too short at offset ${this.off}`);
  }
  u8(): number {
    this.need(1);
    return this.buf.readUInt8(this.off++);
  }
  bool(): boolean {
    return this.u8() !== 0;
  }
  u16(): bigint {
    this.need(2);
    const v = this.buf.readUInt16LE(this.off);
    this.off += 2;
    return BigInt(v);
  }
  u32(): bigint {
    this.need(4);
    const v = this.buf.readUInt32LE(this.off);
    this.off += 4;
    return BigInt(v);
  }
  u64(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.off);
    this.off += 8;
    return v;
  }
  i64(): bigint {
    this.need(8);
    const v = this.buf.readBigInt64LE(this.off);
    this.off += 8;
    return v;
  }
  u128(): bigint {
    const lo = this.u64();
    const hi = this.u64();
    return (hi << 64n) | lo;
  }
  i128(): bigint {
    const u = this.u128();
    return u >= 1n << 127n ? u - (1n << 128n) : u;
  }
  pubkey(): PublicKey {
    this.need(32);
    const k = new PublicKey(this.buf.subarray(this.off, this.off + 32));
    this.off += 32;
    return k;
  }
  bytes32(): Buffer {
    this.need(32);
    const b = Buffer.from(this.buf.subarray(this.off, this.off + 32));
    this.off += 32;
    return b;
  }
  string(): string {
    const len = Number(this.u32());
    this.need(len);
    const s = this.buf.subarray(this.off, this.off + len).toString("utf8");
    this.off += len;
    return s;
  }
}

function checkDisc(data: Buffer, disc: Buffer, what: string): void {
  if (data.length < 8 || !data.subarray(0, 8).equals(disc)) throw new Error(`${what}: wrong account discriminator`);
}

function sideOf(tag: number): Side {
  if (tag === 0) return "LONG";
  if (tag === 1) return "SHORT";
  throw new Error(`invalid Side tag ${tag}`);
}
function adlRuleOf(tag: number): AdlRule {
  if (tag === 0) return "QUEUE";
  if (tag === 1) return "PRO_RATA_RISK";
  throw new Error(`invalid AdlRule tag ${tag}`);
}
function oracleModeOf(tag: number): OracleMode {
  if (tag === 0) return "PYTH";
  if (tag === 1) return "MOCK";
  throw new Error(`invalid OracleMode tag ${tag}`);
}

export interface MarketAccount {
  authority: PublicKey;
  symbol: string;
  bump: number;
  collateralMint: PublicKey;
  vault: PublicKey;
  vaultBump: number;
  insuranceFund: PublicKey;
  oracleMode: OracleMode;
  pythFeed: Buffer;
  oracle: PublicKey;
  lastPrice: bigint;
  lastPriceTs: bigint;
  imBps: bigint;
  mmBaseBps: bigint;
  mmAddonBps: bigint;
  mmAddonTargetBps: bigint;
  lastAddonUpdateTs: bigint;
  takerFeeBps: bigint;
  feeInsBps: bigint;
  adlRule: AdlRule;
  adlCount: bigint;
  nextAdlEventId: bigint;
  adlInProgress: boolean;
  activeAdlCursor: PublicKey;
  totalAdlTaken: bigint;
  totalSocializedLoss: bigint;
  openInterestLong: bigint;
  openInterestShort: bigint;
  fundingIndex: bigint;
  lastFundingTs: bigint;
  totalMargin: bigint;
  positionCount: bigint;
  currentWindowId: bigint;
  currentRiskWindow: PublicKey;
  pmPool: PublicKey;
  createdTs: bigint;
}

export function decodeMarket(data: Buffer): MarketAccount {
  checkDisc(data, DISC.market, "Market");
  const r = new Reader(data);
  return {
    authority: r.pubkey(),
    symbol: r.string(),
    bump: r.u8(),
    collateralMint: r.pubkey(),
    vault: r.pubkey(),
    vaultBump: r.u8(),
    insuranceFund: r.pubkey(),
    oracleMode: oracleModeOf(r.u8()),
    pythFeed: r.bytes32(),
    oracle: r.pubkey(),
    lastPrice: r.u64(),
    lastPriceTs: r.i64(),
    imBps: r.u16(),
    mmBaseBps: r.u16(),
    mmAddonBps: r.u16(),
    mmAddonTargetBps: r.u16(),
    lastAddonUpdateTs: r.i64(),
    takerFeeBps: r.u16(),
    feeInsBps: r.u16(),
    adlRule: adlRuleOf(r.u8()),
    adlCount: r.u64(),
    nextAdlEventId: r.u64(),
    adlInProgress: r.bool(),
    activeAdlCursor: r.pubkey(),
    totalAdlTaken: r.u64(),
    totalSocializedLoss: r.u64(),
    openInterestLong: r.u64(),
    openInterestShort: r.u64(),
    fundingIndex: r.i128(),
    lastFundingTs: r.i64(),
    totalMargin: r.u64(),
    positionCount: r.u64(),
    currentWindowId: r.u64(),
    currentRiskWindow: r.pubkey(),
    pmPool: r.pubkey(),
    createdTs: r.i64(),
  };
}

export interface PositionAccount {
  /** Account address. */
  address: PublicKey;
  market: PublicKey;
  owner: PublicKey;
  bump: number;
  side: Side;
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
  lastFundingIndex: bigint;
  realizedPnl: bigint;
  adlTakenTotal: bigint;
  lastAdlEventId: bigint;
  openTs: bigint;
  lastUpdateTs: bigint;
}

export function decodePosition(address: PublicKey, data: Buffer): PositionAccount {
  checkDisc(data, DISC.position, "Position");
  const r = new Reader(data);
  return {
    address,
    market: r.pubkey(),
    owner: r.pubkey(),
    bump: r.u8(),
    side: sideOf(r.u8()),
    size: r.u64(),
    entryPrice: r.u64(),
    margin: r.u64(),
    lastFundingIndex: r.i128(),
    realizedPnl: r.i64(),
    adlTakenTotal: r.u64(),
    lastAdlEventId: r.u64(),
    openTs: r.i64(),
    lastUpdateTs: r.i64(),
  };
}

export interface AdlCursorAccount {
  address: PublicKey;
  market: PublicKey;
  eventId: bigint;
  bump: number;
  rule: AdlRule;
  bankruptPosition: PublicKey;
  bankruptSide: Side;
  markPrice: bigint;
  shortfallTotal: bigint;
  shortfallRemaining: bigint;
  rankedUntil: bigint;
  lastScore: bigint;
  lastKey: PublicKey;
  totalWeight: bigint;
  totalCandidatePnl: bigint;
  candidateCount: bigint;
  totalTaken: bigint;
  socialized: bigint;
  steps: bigint;
  done: boolean;
  createdTs: bigint;
}

export function decodeAdlCursor(address: PublicKey, data: Buffer): AdlCursorAccount {
  checkDisc(data, DISC.adlCursor, "AdlCursor");
  const r = new Reader(data);
  return {
    address,
    market: r.pubkey(),
    eventId: r.u64(),
    bump: r.u8(),
    rule: adlRuleOf(r.u8()),
    bankruptPosition: r.pubkey(),
    bankruptSide: sideOf(r.u8()),
    markPrice: r.u64(),
    shortfallTotal: r.u64(),
    shortfallRemaining: r.u64(),
    rankedUntil: r.u32(),
    lastScore: r.u128(),
    lastKey: r.pubkey(),
    totalWeight: r.u128(),
    totalCandidatePnl: r.u64(),
    candidateCount: r.u32(),
    totalTaken: r.u64(),
    socialized: r.u64(),
    steps: r.u32(),
    done: r.bool(),
    createdTs: r.i64(),
  };
}

// =============================================================================================
// Chain reads
// =============================================================================================

export async function fetchMarket(ctx: KeeperContext, market: PublicKey): Promise<MarketAccount | null> {
  const ai = await ctx.connection.getAccountInfo(market, ctx.commitment ?? "confirmed");
  if (!ai) return null;
  if (!ai.owner.equals(programIdOf(ctx))) throw new Error(`market ${market.toBase58()} not owned by Astraea`);
  return decodeMarket(ai.data);
}

/** Every Position account of `market` (memcmp on discriminator + market field at offset 8). */
export async function fetchPositions(ctx: KeeperContext, market: PublicKey): Promise<PositionAccount[]> {
  const accounts = await ctx.connection.getProgramAccounts(programIdOf(ctx), {
    commitment: ctx.commitment ?? "confirmed",
    filters: [
      { memcmp: { offset: 0, bytes: bs58Encode(DISC.position) } },
      { memcmp: { offset: 8, bytes: market.toBase58() } },
    ],
  });
  const out: PositionAccount[] = [];
  for (const { pubkey, account } of accounts) {
    try {
      out.push(decodePosition(pubkey, account.data));
    } catch (e) {
      logOf(ctx)(`[keeper] skip undecodable position ${pubkey.toBase58()}: ${(e as Error).message}`);
    }
  }
  // Deterministic order (pubkey bytes ascending) regardless of RPC ordering.
  out.sort((a, b) => Buffer.compare(a.address.toBuffer(), b.address.toBuffer()));
  return out;
}

/** Cluster unix_timestamp from the Clock sysvar (what the program compares against). */
export async function fetchChainTime(ctx: KeeperContext): Promise<bigint> {
  const ai = await ctx.connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, ctx.commitment ?? "confirmed");
  if (!ai || ai.data.length < 40) throw new Error("cannot read Clock sysvar");
  // Clock { slot u64, epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64 }
  return ai.data.readBigInt64LE(32);
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)]! + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

// =============================================================================================
// Oracle (mirror programs/astraea/src/oracle.rs; integer only)
// =============================================================================================

export interface OracleReading {
  /** Price, 1e6. */
  price: bigint;
  /** Confidence, 1e6 (rounded up). */
  conf: bigint;
  publishTs: bigint;
}

export type OracleResult = { ok: true; reading: OracleReading } | { ok: false; reason: string };

function pow10(n: bigint): bigint {
  return 10n ** n;
}

/** Pyth (value, exponent) -> 1e6, floor. Mirrors oracle::scale_to_1e6. */
export function scaleTo1e6(value: bigint, exponent: bigint): bigint | null {
  if (value <= 0n) return null;
  const shift = 6n + exponent;
  const scaled = shift >= 0n ? value * pow10(shift) : value / pow10(-shift);
  if (scaled <= 0n || scaled >= 1n << 64n) return null;
  return scaled;
}

function scaleConfCeil(conf: bigint, exponent: bigint): bigint {
  const shift = 6n + exponent;
  if (shift >= 0n) return conf * pow10(shift);
  const d = pow10(-shift);
  return (conf + d - 1n) / d;
}

/** conf * 1e4 <= price * maxConfBps (exact). */
export function confidenceOk(price: bigint, conf: bigint, maxConfBps: bigint = MAX_CONF_BPS): boolean {
  return conf * BPS_SCALE <= price * maxConfBps;
}

/** Read and validate the market's oracle exactly as the program will (age, confidence, feed). */
export async function readOracle(
  ctx: KeeperContext,
  marketKey: PublicKey,
  market: MarketAccount,
  now: bigint,
): Promise<OracleResult> {
  const ai = await ctx.connection.getAccountInfo(market.oracle, ctx.commitment ?? "confirmed");
  if (!ai) return { ok: false, reason: `oracle account ${market.oracle.toBase58()} missing` };
  const data = ai.data;

  if (market.oracleMode === "MOCK") {
    const pid = programIdOf(ctx);
    if (!ai.owner.equals(pid)) return { ok: false, reason: "mock oracle not owned by program" };
    if (!market.oracle.equals(mockOraclePda(pid, marketKey))) return { ok: false, reason: "mock oracle PDA mismatch" };
    try {
      checkDisc(data, DISC.mockOracle, "MockOracle");
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
    const r = new Reader(data);
    const m = r.pubkey();
    r.pubkey(); // authority
    r.u8(); // bump
    const price = r.u64();
    const conf = r.u64();
    const publishTs = r.i64();
    if (!m.equals(marketKey)) return { ok: false, reason: "mock oracle market mismatch" };
    if (publishTs + MAX_PRICE_AGE < now) return { ok: false, reason: `stale mock price (age ${now - publishTs}s)` };
    if (price <= 0n) return { ok: false, reason: "non-positive mock price" };
    if (!confidenceOk(price, conf)) return { ok: false, reason: "mock confidence too wide" };
    return { ok: true, reading: { price, conf, publishTs } };
  }

  // Pyth PriceUpdateV2.
  if (!ai.owner.equals(PYTH_RECEIVER_PROGRAM_ID)) return { ok: false, reason: "price update not owned by Pyth receiver" };
  if (data.length < 8 || !data.subarray(0, 8).equals(PRICE_UPDATE_V2_DISC)) {
    return { ok: false, reason: "not a PriceUpdateV2 account" };
  }
  let off = 8 + 32; // discriminator + write_authority
  const level = data.readUInt8(off);
  off += 1;
  if (level === 0) return { ok: false, reason: "price update only partially verified" };
  if (level !== 1) return { ok: false, reason: `unknown verification level ${level}` };
  if (data.length < off + 32 + 8 + 8 + 4 + 8) return { ok: false, reason: "price update too short" };
  const feedId = data.subarray(off, off + 32);
  off += 32;
  if (!Buffer.from(feedId).equals(market.pythFeed)) return { ok: false, reason: "pyth feed id mismatch" };
  const rawPrice = data.readBigInt64LE(off);
  off += 8;
  const rawConf = data.readBigUInt64LE(off);
  off += 8;
  const exponent = BigInt(data.readInt32LE(off));
  off += 4;
  const publishTs = data.readBigInt64LE(off);
  if (publishTs + MAX_PRICE_AGE < now) return { ok: false, reason: `stale pyth price (age ${now - publishTs}s)` };
  if (rawPrice <= 0n) return { ok: false, reason: "non-positive pyth price" };
  if (!confidenceOk(rawPrice, rawConf)) return { ok: false, reason: "pyth confidence too wide" };
  const price = scaleTo1e6(rawPrice, exponent);
  if (price === null) return { ok: false, reason: "pyth price out of range after scaling" };
  return { ok: true, reading: { price, conf: scaleConfCeil(rawConf, exponent), publishTs } };
}

// =============================================================================================
// Sending
// =============================================================================================

/** Program errors that just mean "someone else got there first / state moved on". */
export const BENIGN_ERRORS = new Set<string>([
  "NotLiquidatable",
  "PositionFlat",
  "AdlInProgress",
  "AdlCursorDone",
  "AdlOrderViolation",
  "InvalidAdlCandidate",
  "StalePrice",
  "ConstraintSeeds",
  "AccountNotInitialized",
  "AccountDidNotDeserialize",
]);

/** Astraea custom error names by code, read from the IDL so new errors resolve by name. */
const ASTRAEA_ERRORS: Map<number, string> = (() => {
  try {
    const idl = JSON.parse(readFileSync(DEFAULT_IDL_PATH, "utf8")) as { errors?: { code: number; name: string }[] };
    return new Map((idl.errors ?? []).map((e) => [e.code, e.name.charAt(0).toUpperCase() + e.name.slice(1)]));
  } catch {
    return new Map();
  }
})();
const ANCHOR_ERRORS: Record<number, string> = {
  2006: "ConstraintSeeds",
  3012: "AccountNotInitialized",
  3003: "AccountDidNotDeserialize",
};

export interface SendResult {
  ok: boolean;
  signature?: string;
  /** Program / anchor error name when known (e.g. "NotLiquidatable"). */
  error?: string;
  benign?: boolean;
  logs?: string[];
}

function errorNameFromLogsOrMessage(logs: string[] | undefined, message: string): string | undefined {
  for (const l of logs ?? []) {
    const m = /Error Code: (\w+)/.exec(l);
    if (m) return m[1];
  }
  const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(message + "\n" + (logs ?? []).join("\n"));
  if (hex) {
    const code = Number.parseInt(hex[1]!, 16);
    return ASTRAEA_ERRORS.get(code) ?? ANCHOR_ERRORS[code] ?? `Custom(${code})`;
  }
  const custom = /"Custom":\s*(\d+)/.exec(message);
  if (custom) {
    const code = Number(custom[1]);
    return ASTRAEA_ERRORS.get(code) ?? ANCHOR_ERRORS[code] ?? `Custom(${code})`;
  }
  return undefined;
}

/**
 * Sign and send one transaction with preflight simulation, wait for confirmation.
 * Never throws for program errors; returns a classified SendResult instead.
 */
export async function sendIxs(
  ctx: KeeperContext,
  ixs: TransactionInstruction[],
  computeUnits = 400_000,
): Promise<SendResult> {
  const commitment = ctx.commitment ?? "confirmed";
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }));
  if (ctx.priorityFeeMicroLamports && ctx.priorityFeeMicroLamports > 0) {
    tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: ctx.priorityFeeMicroLamports }));
  }
  tx.add(...ixs);
  tx.feePayer = ctx.payer.publicKey;
  const { blockhash, lastValidBlockHeight } = await ctx.connection.getLatestBlockhash(commitment);
  tx.recentBlockhash = blockhash;
  tx.sign(ctx.payer);

  try {
    if (ctx.dryRun) {
      const sim = await ctx.connection.simulateTransaction(tx);
      const logs = sim.value.logs ?? undefined;
      if (sim.value.err) {
        const error = errorNameFromLogsOrMessage(logs, JSON.stringify(sim.value.err));
        return { ok: false, error, benign: error !== undefined && BENIGN_ERRORS.has(error), logs };
      }
      return { ok: true, logs };
    }
    const signature = await ctx.connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      preflightCommitment: commitment,
    });
    const conf = await confirmByPolling(ctx.connection, signature, lastValidBlockHeight, commitment);
    if (conf.value.err) {
      const txInfo = await ctx.connection
        .getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
        .catch(() => null);
      const logs = txInfo?.meta?.logMessages ?? undefined;
      const error = errorNameFromLogsOrMessage(logs, JSON.stringify(conf.value.err));
      return { ok: false, signature, error, benign: error !== undefined && BENIGN_ERRORS.has(error), logs };
    }
    return { ok: true, signature };
  } catch (e) {
    let logs: string[] | undefined;
    if (e instanceof SendTransactionError) {
      logs = e.logs ?? undefined;
      if (!logs) logs = (await e.getLogs(ctx.connection).catch(() => undefined)) ?? undefined;
    }
    const message = e instanceof Error ? e.message : String(e);
    const error = errorNameFromLogsOrMessage(logs, message);
    return { ok: false, error: error ?? message, benign: error !== undefined && BENIGN_ERRORS.has(error), logs };
  }
}

// =============================================================================================
// Health (pure; @astraea/core only)
// =============================================================================================

export interface PositionHealth {
  position: PositionAccount;
  pnl: bigint;
  funding: bigint;
  equity: bigint;
  maintenance: bigint;
  liquidatable: boolean;
  /** equity - maintenance (negative = under water). */
  buffer: bigint;
}

/**
 * Value a position at `mark` exactly as `liquidate.rs` does. With `now`, funding accrued since
 * `market.lastFundingTs` is included, as the program accrues it before checking. Null when flat.
 */
export function positionHealth(pos: PositionAccount, market: MarketAccount, mark: bigint, now?: bigint): PositionHealth | null {
  if (pos.size === 0n) return null;
  const pnl = unrealizedPnl(pos.side, pos.size, pos.entryPrice, mark);
  const index =
    now === undefined ? market.fundingIndex : market.fundingIndex + fundingIndexDelta(mark, market.openInterestLong, market.openInterestShort, now - market.lastFundingTs);
  const funding = fundingOwed(pos.side, pos.size, pos.lastFundingIndex, index);
  const eq = positionEquity(pos.margin, pnl, funding);
  const mmBps = market.mmBaseBps + market.mmAddonBps;
  const maintenance = maintenanceMargin(pos.size, mark, mmBps);
  return {
    position: pos,
    pnl,
    funding,
    equity: eq,
    maintenance,
    liquidatable: isLiquidatable(eq, maintenance),
    buffer: eq - maintenance,
  };
}

/** Liquidatable positions, most under-water first, ties by pubkey bytes ascending. */
export function liquidationQueue(
  positions: PositionAccount[],
  market: MarketAccount,
  mark: bigint,
  onError?: (pos: PositionAccount, e: unknown) => void,
  now?: bigint,
): PositionHealth[] {
  const out: PositionHealth[] = [];
  for (const p of positions) {
    try {
      const h = positionHealth(p, market, mark, now);
      if (h && h.liquidatable) out.push(h);
    } catch (e) {
      onError?.(p, e);
    }
  }
  out.sort((a, b) => {
    if (a.buffer !== b.buffer) return a.buffer < b.buffer ? -1 : 1;
    return Buffer.compare(a.position.address.toBuffer(), b.position.address.toBuffer());
  });
  return out;
}

// =============================================================================================
// liquidate instruction
// =============================================================================================

export function buildLiquidateIx(
  programId: PublicKey,
  liquidator: PublicKey,
  marketKey: PublicKey,
  market: MarketAccount,
  position: PublicKey,
): TransactionInstruction {
  const keys: AccountMeta[] = [
    { pubkey: liquidator, isSigner: true, isWritable: true },
    { pubkey: marketKey, isSigner: false, isWritable: true },
    { pubkey: position, isSigner: false, isWritable: true },
    { pubkey: insurancePda(programId, marketKey), isSigner: false, isWritable: true },
    { pubkey: adlCursorPda(programId, marketKey, market.nextAdlEventId), isSigner: false, isWritable: true },
    { pubkey: market.oracle, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  return new TransactionInstruction({ programId, keys, data: Buffer.from(DISC.ixLiquidate) });
}

export interface LiquidationReport {
  market: PublicKey;
  scanned: number;
  candidates: number;
  liquidated: PublicKey[];
  skipped: { position: PublicKey; reason: string }[];
  /** True if a liquidation opened an ADL event (adl.ts takes over). */
  adlOpened: boolean;
  /** Set when the pass was skipped entirely (bad oracle, ADL in progress, ...). */
  halted?: string;
}

export interface LiquidationOptions {
  /** Max liquidations sent per pass (default 16). */
  maxPerPass?: number;
}

function formatPrice(p: bigint): string {
  const whole = p / PRICE_SCALE;
  const frac = (p % PRICE_SCALE).toString().padStart(6, "0");
  return `${whole}.${frac}`;
}

/**
 * One liquidation pass over `marketKey`. Idempotent; safe to run concurrently with other keepers.
 */
export async function runLiquidations(
  ctx: KeeperContext,
  marketKey: PublicKey,
  opts: LiquidationOptions = {},
): Promise<LiquidationReport> {
  const log = logOf(ctx);
  const programId = programIdOf(ctx);
  const maxPerPass = opts.maxPerPass ?? 16;
  const report: LiquidationReport = {
    market: marketKey,
    scanned: 0,
    candidates: 0,
    liquidated: [],
    skipped: [],
    adlOpened: false,
  };

  let market = await fetchMarket(ctx, marketKey);
  if (!market) {
    report.halted = "market not found";
    return report;
  }
  if (market.adlInProgress) {
    report.halted = "ADL in progress (liquidations resume after the cursor is done)";
    return report;
  }

  // position_count counts open positions only (open_position +1; close / liquidate / ADL -1): with
  // none there is nothing to liquidate, so skip the oracle read and the getProgramAccounts scan.
  if (market.positionCount === 0n) return report;

  const now = await fetchChainTime(ctx);
  const oracle = await readOracle(ctx, marketKey, market, now);
  if (!oracle.ok) {
    report.halted = `oracle rejected: ${oracle.reason}`;
    log(`[liquidator] ${market.symbol}: no liquidations, ${report.halted}`);
    return report;
  }
  const mark = oracle.reading.price;

  const positions = await fetchPositions(ctx, marketKey);
  report.scanned = positions.length;
  const queue = liquidationQueue(
    positions,
    market,
    mark,
    (p, e) => report.skipped.push({ position: p.address, reason: `math error: ${(e as Error).message}` }),
    BigInt(Math.floor(Date.now() / 1000)),
  );
  report.candidates = queue.length;
  if (queue.length === 0) return report;
  log(`[liquidator] ${market.symbol}: ${queue.length} liquidatable of ${positions.length} at mark ${formatPrice(mark)}`);

  for (const h of queue.slice(0, maxPerPass)) {
    // Re-read the market each time: next_adl_event_id / adl_in_progress / funding may have moved.
    market = await fetchMarket(ctx, marketKey);
    if (!market) break;
    if (market.adlInProgress) {
      report.adlOpened = true;
      break;
    }
    // Re-check the single position against fresh state (another keeper may have handled it).
    const ai = await ctx.connection.getAccountInfo(h.position.address, ctx.commitment ?? "confirmed");
    if (!ai) {
      report.skipped.push({ position: h.position.address, reason: "position account gone" });
      continue;
    }
    const fresh = positionHealth(decodePosition(h.position.address, ai.data), market, mark, BigInt(Math.floor(Date.now() / 1000)));
    if (!fresh || !fresh.liquidatable) {
      report.skipped.push({ position: h.position.address, reason: "no longer liquidatable" });
      continue;
    }

    const ix = buildLiquidateIx(programId, ctx.payer.publicKey, marketKey, market, h.position.address);
    const res = await sendIxs(ctx, [ix]);
    if (res.ok) {
      report.liquidated.push(h.position.address);
      log(
        `[liquidator] ${market.symbol}: liquidated ${h.position.address.toBase58()} ` +
          `(owner ${h.position.owner.toBase58()}, equity ${fresh.equity}, maint ${fresh.maintenance})` +
          (res.signature ? ` sig ${res.signature}` : " (dry run)"),
      );
      if (ctx.dryRun) continue;
      const after = await fetchMarket(ctx, marketKey);
      if (after?.adlInProgress) {
        report.adlOpened = true;
        log(`[liquidator] ${market.symbol}: shortfall opened ADL event ${market.nextAdlEventId}`);
        break;
      }
    } else {
      const reason = `${res.benign ? "race" : "error"}: ${res.error ?? "unknown"}`;
      report.skipped.push({ position: h.position.address, reason });
      log(`[liquidator] ${market.symbol}: liquidate ${h.position.address.toBase58()} failed (${reason})`);
      if (res.error === "AdlInProgress") {
        report.adlOpened = true;
        break;
      }
      if (res.error === "StalePrice" || res.error === "ConfidenceTooWide" || res.error === "InvalidPrice") {
        report.halted = `oracle rejected on-chain: ${res.error}`;
        break;
      }
    }
  }
  return report;
}
