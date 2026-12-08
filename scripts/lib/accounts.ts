/**
 * Read-only account helpers for the inspection CLIs (windows, adl-events, preflight, wallet, snapshot).
 * Deliberately free of @astraea/core and keeper imports so that `pnpm preflight` can load it before
 * packages/core is built. Market / Position / AdlCursor decoding lives in
 * apps/keeper/src/liquidator.ts; this file adds the remaining layouts from
 * programs/astraea/src/state.rs (RiskWindow, InsuranceFund, MockOracle, FaucetClaim, AdlRanking
 * header) plus PDAs, formatting and a "program deployed?" guard. Integers only (bigint).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Connection, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";

/** Same value as ASTRAEA_PROGRAM_ID in apps/keeper/src/liquidator.ts (declare_id!). */
export const DEFAULT_ASTRAEA_PROGRAM_ID = "BscgHPBcPdy1rSqAFxo3z8fv5UBWXGmQRpHqqit94tvh";
/** FAUCET_COOLDOWN_SECS in programs/astraea/src/constants.rs. */
export const FAUCET_COOLDOWN_SECS = 43_200n;
/** TWAP_SAMPLES in programs/astraea/src/constants.rs. */
export const TWAP_SAMPLES = 32;

/** Program id: config "astraeaProgramId" if set, else the declared id. */
export function astraeaProgramId(config: Record<string, unknown>): PublicKey {
  const v = config.astraeaProgramId;
  return new PublicKey(typeof v === "string" && v.length > 0 ? v : DEFAULT_ASTRAEA_PROGRAM_ID);
}

/** Configured market symbols (config "markets": strings or { symbol }). */
export function configuredMarkets(config: Record<string, unknown>): string[] {
  const m = config.markets;
  if (!Array.isArray(m)) return [];
  return m
    .map((x: unknown) => (typeof x === "string" ? x : x && typeof x === "object" && typeof (x as { symbol?: unknown }).symbol === "string" ? (x as { symbol: string }).symbol : null))
    .filter((s): s is string => !!s);
}

/**
 * Public key of a Solana CLI keypair file. Error messages never echo file content (JSON parse
 * errors can quote the input, i.e. secret bytes); the secret key is dropped immediately.
 */
export function publicKeyFromKeypairFile(path: string): PublicKey {
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch (e) {
    throw new Error(`cannot read keypair file ${path} (${(e as NodeJS.ErrnoException).code ?? "read error"})`);
  }
  let bytes: unknown;
  try {
    bytes = JSON.parse(text);
  } catch {
    throw new Error(`keypair file ${path} is not valid JSON (expected an array of 64 numbers)`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error(`keypair file ${path} is not a Solana keypair (expected an array of 64 bytes)`);
  }
  try {
    return Keypair.fromSecretKey(Uint8Array.from(bytes as number[])).publicKey;
  } catch {
    throw new Error(`keypair file ${path} holds an invalid secret key`);
  }
}

// ------------------------------------------------------------------ discriminators

function disc(name: string): Buffer {
  return createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
}
export const ACCOUNT_DISC = {
  Market: disc("Market"),
  Position: disc("Position"),
  InsuranceFund: disc("InsuranceFund"),
  RiskWindow: disc("RiskWindow"),
  AdlCursor: disc("AdlCursor"),
  AdlRanking: disc("AdlRanking"),
  MockOracle: disc("MockOracle"),
  FaucetClaim: disc("FaucetClaim"),
} as const;
export type AccountType = keyof typeof ACCOUNT_DISC;

export function accountTypeOf(data: Buffer): AccountType | null {
  if (data.length < 8) return null;
  const head = data.subarray(0, 8);
  for (const [k, d] of Object.entries(ACCOUNT_DISC)) if (head.equals(d)) return k as AccountType;
  return null;
}

// ------------------------------------------------------------------ PDAs

const u64Le = (x: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
};
export function windowPda(programId: PublicKey, market: PublicKey, windowId: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("window"), market.toBuffer(), u64Le(windowId)], programId)[0];
}
export function marketPdaOf(programId: PublicKey, symbol: string): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("market"), Buffer.from(symbol, "utf8")], programId)[0];
}
export function faucetClaimPda(programId: PublicKey, mint: PublicKey, claimer: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("faucet_claim"), mint.toBuffer(), claimer.toBuffer()], programId)[0];
}

// ------------------------------------------------------------------ borsh reader

class Reader {
  off = 8;
  constructor(readonly buf: Buffer) {}
  left(): number {
    return this.buf.length - this.off;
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
  u16(): number {
    this.need(2);
    const v = this.buf.readUInt16LE(this.off);
    this.off += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.off);
    this.off += 4;
    return v;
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
  pubkey(): PublicKey {
    this.need(32);
    const k = new PublicKey(this.buf.subarray(this.off, this.off + 32));
    this.off += 32;
    return k;
  }
}

function expect(data: Buffer, t: AccountType): Reader {
  if (accountTypeOf(data) !== t) throw new Error(`${t}: wrong account discriminator`);
  return new Reader(data);
}

const oracleMode = (tag: number): "PYTH" | "MOCK" => (tag === 0 ? "PYTH" : tag === 1 ? "MOCK" : (() => { throw new Error(`invalid OracleMode tag ${tag}`); })());

export interface RiskWindowView {
  market: PublicKey;
  windowId: bigint;
  bump: number;
  startTs: bigint;
  endTs: bigint;
  adlCountAtStart: bigint;
  pmMarket: PublicKey;
  pmMarketId: bigint;
  resolved: boolean;
  outcomeYes: boolean;
  resolvedTs: bigint;
  seedLiquidity: bigint;
  /** Samples are skipped (32 x {ts i64, prob u64}); only head/count/last values are kept. */
  sampleHead: number;
  sampleCount: number;
  lastSampleTs: bigint;
  lastTwap: bigint;
  /** null on accounts created by an older layout without the trailing field. */
  oracleMode: "PYTH" | "MOCK" | null;
  adlEventTs: bigint | null;
}

export function decodeRiskWindow(data: Buffer): RiskWindowView {
  const r = expect(data, "RiskWindow");
  const head = {
    market: r.pubkey(),
    windowId: r.u64(),
    bump: r.u8(),
    startTs: r.i64(),
    endTs: r.i64(),
    adlCountAtStart: r.u64(),
    pmMarket: r.pubkey(),
    pmMarketId: r.u64(),
    resolved: r.bool(),
    outcomeYes: r.bool(),
    resolvedTs: r.i64(),
    seedLiquidity: r.u64(),
  };
  r.off += TWAP_SAMPLES * 16;
  const tail = { sampleHead: r.u16(), sampleCount: r.u16(), lastSampleTs: r.i64(), lastTwap: r.u64() };
  const mode = r.left() >= 1 ? oracleMode(r.u8()) : null;
  const adlEventTs = r.left() >= 8 ? r.i64() : null;
  return { ...head, ...tail, oracleMode: mode, adlEventTs };
}

export interface InsuranceFundView {
  market: PublicKey;
  bump: number;
  balance: bigint;
  totalDeposits: bigint;
  totalFeesIn: bigint;
  totalLiquidationIn: bigint;
  totalPaidOut: bigint;
}
export function decodeInsuranceFund(data: Buffer): InsuranceFundView {
  const r = expect(data, "InsuranceFund");
  return { market: r.pubkey(), bump: r.u8(), balance: r.u64(), totalDeposits: r.u64(), totalFeesIn: r.u64(), totalLiquidationIn: r.u64(), totalPaidOut: r.u64() };
}

export interface MockOracleView {
  market: PublicKey;
  authority: PublicKey;
  bump: number;
  price: bigint;
  conf: bigint;
  publishTs: bigint;
}
export function decodeMockOracle(data: Buffer): MockOracleView {
  const r = expect(data, "MockOracle");
  return { market: r.pubkey(), authority: r.pubkey(), bump: r.u8(), price: r.u64(), conf: r.u64(), publishTs: r.i64() };
}

export interface FaucetClaimView {
  claimer: PublicKey;
  mint: PublicKey;
  bump: number;
  lastClaimTs: bigint;
  claims: number;
  totalClaimed: bigint;
}
export function decodeFaucetClaim(data: Buffer): FaucetClaimView {
  const r = expect(data, "FaucetClaim");
  return { claimer: r.pubkey(), mint: r.pubkey(), bump: r.u8(), lastClaimTs: r.i64(), claims: r.u32(), totalClaimed: r.u64() };
}

/** AdlRanking header only (entries of 48 bytes follow). */
export function decodeAdlRankingHeader(data: Buffer): { cursor: PublicKey; bump: number; len: number } {
  const r = expect(data, "AdlRanking");
  return { cursor: r.pubkey(), bump: r.u8(), len: r.u32() };
}

// ------------------------------------------------------------------ chain helpers

/**
 * Throw a readable error when the Astraea program is not deployed on the RPC's cluster (the
 * read-only CLIs print it instead of a stack trace).
 */
export async function requireProgram(connection: Connection, programId: PublicKey): Promise<void> {
  const ai = await connection.getAccountInfo(programId, "confirmed");
  if (!ai) {
    throw new Error(
      `Astraea program ${programId.toBase58()} is not deployed on ${connection.rpcEndpoint} (no account at that address). ` +
        `Deploy it first (pnpm bootstrap-devnet) or pass --rpc / --config for the right cluster.`,
    );
  }
  if (!ai.executable) throw new Error(`account ${programId.toBase58()} exists on ${connection.rpcEndpoint} but is not an executable program`);
}

/** Cluster unix time from the Clock sysvar; local clock if unreadable. */
export async function chainNow(connection: Connection): Promise<bigint> {
  try {
    const ai = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
    if (ai && ai.data.length >= 40) return ai.data.readBigInt64LE(32);
  } catch {
    /* fall through */
  }
  return BigInt(Math.floor(Date.now() / 1000));
}

/** getMultipleAccountsInfo in chunks of 100 (RPC limit). */
export async function getAccountsChunked(connection: Connection, keys: PublicKey[]) {
  const out: Awaited<ReturnType<Connection["getMultipleAccountsInfo"]>> = [];
  for (let i = 0; i < keys.length; i += 100) out.push(...(await connection.getMultipleAccountsInfo(keys.slice(i, i + 100), "confirmed")));
  return out;
}

// ------------------------------------------------------------------ formatting

/** Unix seconds -> "YYYY-MM-DD HH:MM:SSZ" (UTC); "-" for 0. */
export function utc(ts: bigint | number | null | undefined): string {
  if (ts === null || ts === undefined) return "-";
  const n = Number(ts);
  if (n === 0) return "-";
  return new Date(n * 1000).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

/** Fixed-point bigint -> decimal string with `d` digits (truncated), thousands separators. */
export function fmt(x: bigint, d = 2, scale = 1_000_000n): string {
  const neg = x < 0n;
  const a = neg ? -x : x;
  const frac = (a % scale).toString().padStart(scale.toString().length - 1, "0").slice(0, d);
  return `${neg ? "-" : ""}${(a / scale).toLocaleString("en-US")}${d > 0 ? `.${frac}` : ""}`;
}

/** Probability 1e6 -> "12.34%". */
export const pct = (p: bigint): string => `${fmt(p * 100n, 2)}%`;

/** JSON.stringify replacer: bigint -> string, PublicKey -> base58, Buffer -> hex. */
export function jsonReplacer(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof PublicKey) return v.toBase58();
  if (v && typeof v === "object" && (v as { type?: unknown }).type === "Buffer" && Array.isArray((v as { data?: unknown }).data)) {
    return Buffer.from((v as { data: number[] }).data).toString("hex");
  }
  return v;
}
export const toJson = (v: unknown): string => JSON.stringify(v, jsonReplacer, 2);

/** One CSV line (quotes fields containing , " or newline). */
export function csvLine(fields: unknown[]): string {
  return fields
    .map((f) => {
      const s = f === null || f === undefined ? "" : typeof f === "bigint" ? f.toString() : f instanceof PublicKey ? f.toBase58() : String(f);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(",");
}

/** Standard CLI runner: prints `<name>: <message>` (no stack trace) and exits 1 on error. */
export function runCli(name: string, main: () => Promise<number>): void {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
