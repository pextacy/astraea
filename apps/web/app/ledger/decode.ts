// Read-only decoders for the Astraea accounts and events the ADL ledger needs.
// Layouts follow programs/astraea/src/state.rs + events.rs (Borsh, little-endian) and the
// discriminators come straight from target/idl/astraea.json, so a rebuilt IDL stays in sync.
// Every numeric field is a bigint; no floats touch any money value.
import { PublicKey } from "@solana/web3.js";
import type { AdlRule, Side } from "@astraea/core";
import astraeaIdl from "../../../../target/idl/astraea.json";

export const ASTRAEA_PROGRAM_ID = new PublicKey(astraeaIdl.address);

type Named = { name: string; discriminator: number[] };

function disc(list: readonly Named[], match: (name: string) => boolean, what: string): Uint8Array {
  const found = list.find((x) => match(x.name));
  if (!found) throw new Error(`IDL is missing the ${what} discriminator`);
  return Uint8Array.from(found.discriminator);
}

const accounts = astraeaIdl.accounts as readonly Named[];
const events = astraeaIdl.events as readonly Named[];

/** Anchor names the Market account by its full path when another crate also has a Market. */
export const MARKET_DISC = disc(accounts, (n) => n === "Market" || n.endsWith("::Market"), "Market");
export const POSITION_DISC = disc(accounts, (n) => n === "Position", "Position");
export const ADL_CURSOR_DISC = disc(accounts, (n) => n === "AdlCursor", "AdlCursor");
export const ADL_EXECUTED_DISC = disc(events, (n) => n === "AdlExecuted", "AdlExecuted event");
export const SOCIALIZED_LOSS_DISC = disc(events, (n) => n === "SocializedLoss", "SocializedLoss event");

// ------------------------------------------------------------------------------------ base58

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 encode (used for getProgramAccounts memcmp filters). */
export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

// ------------------------------------------------------------------------------------ reader

class Reader {
  private off = 0;
  constructor(private readonly buf: Uint8Array) {}

  private need(n: number): void {
    if (this.off + n > this.buf.length) throw new Error(`account data too short (need ${this.off + n}, have ${this.buf.length})`);
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return out;
  }
  skip(n: number): void {
    this.need(n);
    this.off += n;
  }
  u8(): number {
    this.need(1);
    return this.buf[this.off++]!;
  }
  bool(): boolean {
    return this.u8() !== 0;
  }
  private uint(n: number): bigint {
    const b = this.bytes(n);
    let v = 0n;
    for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]!);
    return v;
  }
  private int(n: number): bigint {
    const u = this.uint(n);
    const bits = BigInt(n * 8);
    return u >= 1n << (bits - 1n) ? u - (1n << bits) : u;
  }
  u16(): bigint {
    return this.uint(2);
  }
  u32(): bigint {
    return this.uint(4);
  }
  u64(): bigint {
    return this.uint(8);
  }
  i64(): bigint {
    return this.int(8);
  }
  u128(): bigint {
    return this.uint(16);
  }
  i128(): bigint {
    return this.int(16);
  }
  pubkey(): PublicKey {
    return new PublicKey(this.bytes(32));
  }
  string(): string {
    const len = Number(this.u32());
    if (len > 1024) throw new Error(`string length ${len} is implausible`);
    return new TextDecoder().decode(this.bytes(len));
  }
}

function startsWith(data: Uint8Array, prefix: Uint8Array): boolean {
  if (data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix[i]) return false;
  return true;
}

function readerAfter(data: Uint8Array, prefix: Uint8Array, what: string): Reader {
  if (!startsWith(data, prefix)) throw new Error(`not a ${what} account`);
  const r = new Reader(data);
  r.skip(8);
  return r;
}

function side(v: number): Side {
  if (v === 0) return "LONG";
  if (v === 1) return "SHORT";
  throw new Error(`invalid Side variant ${v}`);
}

function rule(v: number): AdlRule {
  if (v === 0) return "QUEUE";
  if (v === 1) return "PRO_RATA_RISK";
  throw new Error(`invalid AdlRule variant ${v}`);
}

// ------------------------------------------------------------------------------------ accounts

export interface MarketAccount {
  address: PublicKey;
  symbol: string;
  oracleMode: "PYTH" | "MOCK";
  /** Oracle account (MockOracle PDA in MOCK mode). */
  oracle: PublicKey;
  /** Last accepted oracle price, 1e6 (0 = never priced). */
  lastPrice: bigint;
  lastPriceTs: bigint;
  mmBaseBps: bigint;
  mmAddonBps: bigint;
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
  positionCount: bigint;
}

/** Anchor discriminator of MockOracle (target/idl/astraea.json). */
export const MOCK_ORACLE_DISC = Uint8Array.from([208, 74, 71, 99, 160, 22, 158, 240]);

/**
 * MockOracle price and publish time: disc(8) market(32) authority(32) bump(1) price u64 conf u64
 * publish_ts i64 (programs/astraea/src/state.rs). null when the bytes are not a MockOracle.
 */
export function decodeMockOraclePrice(data: Uint8Array): { price: bigint; publishTs: bigint } | null {
  if (data.length < 97 || !MOCK_ORACLE_DISC.every((b, i) => data[i] === b)) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { price: v.getBigUint64(73, true), publishTs: v.getBigInt64(89, true) };
}

export function decodeMarket(address: PublicKey, data: Uint8Array): MarketAccount {
  const r = readerAfter(data, MARKET_DISC, "Market");
  r.pubkey(); // authority
  const symbol = r.string();
  r.u8(); // bump
  r.pubkey(); // collateral_mint
  r.pubkey(); // vault
  r.u8(); // vault_bump
  r.pubkey(); // insurance_fund
  const om = r.u8();
  r.skip(32); // pyth_feed
  const oracle = r.pubkey();
  const lastPrice = r.u64();
  const lastPriceTs = r.i64();
  r.u16(); // im_bps
  const mmBaseBps = r.u16();
  const mmAddonBps = r.u16();
  r.u16(); // mm_addon_target_bps
  r.i64(); // last_addon_update_ts
  r.u16(); // taker_fee_bps
  r.u16(); // fee_ins_bps
  const adlRule = rule(r.u8());
  const adlCount = r.u64();
  const nextAdlEventId = r.u64();
  const adlInProgress = r.bool();
  const activeAdlCursor = r.pubkey();
  const totalAdlTaken = r.u64();
  const totalSocializedLoss = r.u64();
  const openInterestLong = r.u64();
  const openInterestShort = r.u64();
  const fundingIndex = r.i128();
  r.i64(); // last_funding_ts
  r.u64(); // total_margin
  const positionCount = r.u64();
  return {
    address,
    symbol,
    oracleMode: om === 1 ? "MOCK" : "PYTH",
    oracle,
    lastPrice,
    lastPriceTs,
    mmBaseBps,
    mmAddonBps,
    adlRule,
    adlCount,
    nextAdlEventId,
    adlInProgress,
    activeAdlCursor,
    totalAdlTaken,
    totalSocializedLoss,
    openInterestLong,
    openInterestShort,
    fundingIndex,
    positionCount,
  };
}

export interface PositionAccount {
  address: PublicKey;
  market: PublicKey;
  owner: PublicKey;
  side: Side;
  size: bigint;
  entryPrice: bigint;
  margin: bigint;
  lastFundingIndex: bigint;
  realizedPnl: bigint;
  adlTakenTotal: bigint;
  lastAdlEventId: bigint;
  openTs: bigint;
}

export function decodePosition(address: PublicKey, data: Uint8Array): PositionAccount {
  const r = readerAfter(data, POSITION_DISC, "Position");
  const market = r.pubkey();
  const owner = r.pubkey();
  r.u8(); // bump
  const s = side(r.u8());
  const size = r.u64();
  const entryPrice = r.u64();
  const margin = r.u64();
  const lastFundingIndex = r.i128();
  const realizedPnl = r.i64();
  const adlTakenTotal = r.u64();
  const lastAdlEventId = r.u64();
  const openTs = r.i64();
  return { address, market, owner, side: s, size, entryPrice, margin, lastFundingIndex, realizedPnl, adlTakenTotal, lastAdlEventId, openTs };
}

/** Byte offset of `Position.market` (right after the discriminator), for memcmp filters. */
export const POSITION_MARKET_OFFSET = 8;

export interface AdlCursorAccount {
  address: PublicKey;
  eventId: bigint;
  rule: AdlRule;
  bankruptPosition: PublicKey;
  bankruptSide: Side;
  markPrice: bigint;
  shortfallTotal: bigint;
  shortfallRemaining: bigint;
  rankedUntil: bigint;
  candidateCount: bigint;
  totalTaken: bigint;
  socialized: bigint;
  steps: bigint;
  done: boolean;
}

export function decodeAdlCursor(address: PublicKey, data: Uint8Array): AdlCursorAccount {
  const r = readerAfter(data, ADL_CURSOR_DISC, "AdlCursor");
  r.pubkey(); // market
  const eventId = r.u64();
  r.u8(); // bump
  const ru = rule(r.u8());
  const bankruptPosition = r.pubkey();
  const bankruptSide = side(r.u8());
  const markPrice = r.u64();
  const shortfallTotal = r.u64();
  const shortfallRemaining = r.u64();
  const rankedUntil = r.u32();
  r.u128(); // last_score
  r.pubkey(); // last_key
  r.u128(); // total_weight
  r.u64(); // total_candidate_pnl
  const candidateCount = r.u32();
  const totalTaken = r.u64();
  const socialized = r.u64();
  const steps = r.u32();
  const done = r.bool();
  return {
    address,
    eventId,
    rule: ru,
    bankruptPosition,
    bankruptSide,
    markPrice,
    shortfallTotal,
    shortfallRemaining,
    rankedUntil,
    candidateCount,
    totalTaken,
    socialized,
    steps,
    done,
  };
}

// ------------------------------------------------------------------------------------ events

export interface AdlExecutedEvent {
  kind: "AdlExecuted";
  market: PublicKey;
  eventId: bigint;
  position: PublicKey;
  owner: PublicKey;
  rule: AdlRule;
  rank: bigint;
  taken: bigint;
  sizeReduced: bigint;
  markPrice: bigint;
  shortfallRemaining: bigint;
  ts: bigint;
}

export interface SocializedLossEvent {
  kind: "SocializedLoss";
  market: PublicKey;
  eventId: bigint;
  shortfallTotal: bigint;
  covered: bigint;
  socialized: bigint;
  ts: bigint;
}

export type LedgerEvent = AdlExecutedEvent | SocializedLossEvent;

function decodeEventBytes(data: Uint8Array): LedgerEvent | null {
  if (startsWith(data, ADL_EXECUTED_DISC)) {
    const r = new Reader(data);
    r.skip(8);
    return {
      kind: "AdlExecuted",
      market: r.pubkey(),
      eventId: r.u64(),
      position: r.pubkey(),
      owner: r.pubkey(),
      rule: rule(r.u8()),
      rank: r.u32(),
      taken: r.u64(),
      sizeReduced: r.u64(),
      markPrice: r.u64(),
      shortfallRemaining: r.u64(),
      ts: r.i64(),
    };
  }
  if (startsWith(data, SOCIALIZED_LOSS_DISC)) {
    const r = new Reader(data);
    r.skip(8);
    return {
      kind: "SocializedLoss",
      market: r.pubkey(),
      eventId: r.u64(),
      shortfallTotal: r.u64(),
      covered: r.u64(),
      socialized: r.u64(),
      ts: r.i64(),
    };
  }
  return null;
}

function base64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * Pull ADL events out of a transaction's log messages. Only `Program data:` lines emitted while
 * the Astraea program is the innermost executing program are considered (tracked via the
 * invoke / success / failed log stack), so a look-alike event from another program is ignored.
 */
export function parseLedgerEvents(logs: readonly string[]): LedgerEvent[] {
  const programId = ASTRAEA_PROGRAM_ID.toBase58();
  const stack: string[] = [];
  const out: LedgerEvent[] = [];
  for (const line of logs) {
    const invoke = /^Program (\S+) invoke \[\d+\]$/.exec(line);
    if (invoke) {
      stack.push(invoke[1]!);
      continue;
    }
    if (/^Program \S+ (success|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    if (line.startsWith("Program data: ") && stack[stack.length - 1] === programId) {
      const bytes = base64ToBytes(line.slice("Program data: ".length).trim());
      if (!bytes) continue;
      try {
        const ev = decodeEventBytes(bytes);
        if (ev) out.push(ev);
      } catch {
        // Truncated / foreign payload: skip it rather than break the whole feed.
      }
    }
  }
  return out;
}
