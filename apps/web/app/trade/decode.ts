// Borsh decoders for the accounts /trade reads. Layouts mirror programs/astraea/src/state.rs
// (field order is append-only there) and the Pyth PriceUpdateV2 account. bigint only.
import { PublicKey } from "@solana/web3.js";
import type { Side } from "@astraea/core";

/** Anchor account discriminators (sha256("account:<Name>")[..8]), from target/idl/astraea.json. */
export const DISC = {
  market: [219, 190, 213, 55, 0, 227, 198, 154],
  position: [170, 188, 143, 228, 122, 64, 247, 208],
  riskWindow: [122, 97, 10, 79, 25, 216, 42, 141],
  mockOracle: [208, 74, 71, 99, 160, 22, 158, 240],
  insuranceFund: [43, 134, 170, 87, 102, 16, 142, 147],
  priceUpdateV2: [34, 241, 35, 99, 157, 126, 244, 205],
} as const;

export class DecodeError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "DecodeError";
  }
}

class Reader {
  private o = 0;
  constructor(private readonly b: Uint8Array) {}
  private need(n: number): void {
    if (this.o + n > this.b.length) throw new DecodeError(`account data too short (need ${this.o + n}, have ${this.b.length})`);
  }
  disc(expected: readonly number[], what: string): void {
    this.need(8);
    for (let i = 0; i < 8; i++) {
      if (this.b[i] !== expected[i]) throw new DecodeError(`not a ${what} account (discriminator mismatch)`);
    }
    this.o = 8;
  }
  skip(n: number): void {
    this.need(n);
    this.o += n;
  }
  u8(): number {
    this.need(1);
    return this.b[this.o++]!;
  }
  bool(): boolean {
    return this.u8() !== 0;
  }
  private uint(bytes: number): bigint {
    this.need(bytes);
    let v = 0n;
    for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(this.b[this.o + i]!);
    this.o += bytes;
    return v;
  }
  private int(bytes: number): bigint {
    const u = this.uint(bytes);
    const bits = BigInt(bytes * 8);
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
  i32(): bigint {
    return this.int(4);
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
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.b.slice(this.o, this.o + n);
    this.o += n;
    return out;
  }
  pubkey(): PublicKey {
    return new PublicKey(this.bytes(32));
  }
  string(): string {
    const len = Number(this.u32());
    return new TextDecoder().decode(this.bytes(len));
  }
}

const sideOf = (v: number): Side => {
  if (v === 0) return "LONG";
  if (v === 1) return "SHORT";
  throw new DecodeError(`invalid Side variant ${v}`);
};

export interface MarketAccount {
  authority: PublicKey;
  symbol: string;
  bump: number;
  collateralMint: PublicKey;
  vault: PublicKey;
  vaultBump: number;
  insuranceFund: PublicKey;
  oracleMode: "PYTH" | "MOCK";
  pythFeed: Uint8Array;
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
  adlRule: "QUEUE" | "PRO_RATA_RISK";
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

export function decodeMarket(data: Uint8Array): MarketAccount {
  const r = new Reader(data);
  r.disc(DISC.market, "Market");
  const authority = r.pubkey();
  const symbol = r.string();
  const bump = r.u8();
  const collateralMint = r.pubkey();
  const vault = r.pubkey();
  const vaultBump = r.u8();
  const insuranceFund = r.pubkey();
  const om = r.u8();
  if (om > 1) throw new DecodeError(`invalid OracleMode ${om}`);
  const pythFeed = r.bytes(32);
  const oracle = r.pubkey();
  const lastPrice = r.u64();
  const lastPriceTs = r.i64();
  const imBps = r.u16();
  const mmBaseBps = r.u16();
  const mmAddonBps = r.u16();
  const mmAddonTargetBps = r.u16();
  const lastAddonUpdateTs = r.i64();
  const takerFeeBps = r.u16();
  const feeInsBps = r.u16();
  const ar = r.u8();
  if (ar > 1) throw new DecodeError(`invalid AdlRule ${ar}`);
  return {
    authority,
    symbol,
    bump,
    collateralMint,
    vault,
    vaultBump,
    insuranceFund,
    oracleMode: om === 0 ? "PYTH" : "MOCK",
    pythFeed,
    oracle,
    lastPrice,
    lastPriceTs,
    imBps,
    mmBaseBps,
    mmAddonBps,
    mmAddonTargetBps,
    lastAddonUpdateTs,
    takerFeeBps,
    feeInsBps,
    adlRule: ar === 0 ? "QUEUE" : "PRO_RATA_RISK",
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

export function decodePosition(data: Uint8Array): PositionAccount {
  const r = new Reader(data);
  r.disc(DISC.position, "Position");
  return {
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

export interface RiskWindowAccount {
  market: PublicKey;
  windowId: bigint;
  startTs: bigint;
  endTs: bigint;
  adlCountAtStart: bigint;
  pmMarket: PublicKey;
  pmMarketId: bigint;
  resolved: boolean;
  outcomeYes: boolean;
  resolvedTs: bigint;
  seedLiquidity: bigint;
  /** Valid samples, oldest first. */
  samples: { ts: bigint; prob: bigint }[];
  lastSampleTs: bigint;
  /** Last TWAP computed on-chain (prob 1e6). */
  lastTwap: bigint;
}

const TWAP_SAMPLES = 32;

export function decodeRiskWindow(data: Uint8Array): RiskWindowAccount {
  const r = new Reader(data);
  r.disc(DISC.riskWindow, "RiskWindow");
  const market = r.pubkey();
  const windowId = r.u64();
  r.u8(); // bump
  const startTs = r.i64();
  const endTs = r.i64();
  const adlCountAtStart = r.u64();
  const pmMarket = r.pubkey();
  const pmMarketId = r.u64();
  const resolved = r.bool();
  const outcomeYes = r.bool();
  const resolvedTs = r.i64();
  const seedLiquidity = r.u64();
  const ring: { ts: bigint; prob: bigint }[] = [];
  for (let i = 0; i < TWAP_SAMPLES; i++) ring.push({ ts: r.i64(), prob: r.u64() });
  const head = Number(r.u16()) % TWAP_SAMPLES;
  const count = Math.min(Number(r.u16()), TWAP_SAMPLES);
  const start = (head + TWAP_SAMPLES - count) % TWAP_SAMPLES;
  const samples = Array.from({ length: count }, (_, i) => ring[(start + i) % TWAP_SAMPLES]!);
  return {
    market,
    windowId,
    startTs,
    endTs,
    adlCountAtStart,
    pmMarket,
    pmMarketId,
    resolved,
    outcomeYes,
    resolvedTs,
    seedLiquidity,
    samples,
    lastSampleTs: r.i64(),
    lastTwap: r.u64(),
  };
}

/** Normalised oracle reading (1e6 price scale). */
export interface OracleReading {
  source: "PYTH" | "MOCK";
  price: bigint;
  conf: bigint;
  publishTs: bigint;
  /** Pyth only: false when verification is Partial (the program rejects it). */
  fullyVerified: boolean;
  /** Pyth only: feed id bytes of the update. */
  feedId: Uint8Array | null;
}

export function decodeMockOracle(data: Uint8Array): OracleReading {
  const r = new Reader(data);
  r.disc(DISC.mockOracle, "MockOracle");
  r.pubkey(); // market
  r.pubkey(); // authority
  r.u8(); // bump
  return { source: "MOCK", price: r.u64(), conf: r.u64(), publishTs: r.i64(), fullyVerified: true, feedId: null };
}

/** price * 10^exponent rescaled to 1e6, floored (integer only). Negative prices map to 0. */
export function scalePythTo1e6(price: bigint, exponent: bigint): bigint {
  if (price <= 0n) return 0n;
  const shift = 6n + exponent;
  if (shift >= 0n) return price * 10n ** shift;
  return price / 10n ** -shift;
}

/** Pyth receiver PriceUpdateV2: disc, write_authority, VerificationLevel (Partial{u8} | Full), PriceFeedMessage, posted_slot. */
export function decodePriceUpdateV2(data: Uint8Array): OracleReading {
  const r = new Reader(data);
  r.disc(DISC.priceUpdateV2, "PriceUpdateV2");
  r.pubkey(); // write_authority
  const level = r.u8();
  let fullyVerified: boolean;
  if (level === 0) {
    r.u8(); // num_signatures
    fullyVerified = false;
  } else if (level === 1) {
    fullyVerified = true;
  } else {
    throw new DecodeError(`invalid VerificationLevel ${level}`);
  }
  const feedId = r.bytes(32);
  const rawPrice = r.i64();
  const rawConf = r.u64();
  const exponent = r.i32();
  const publishTs = r.i64();
  return {
    source: "PYTH",
    price: scalePythTo1e6(rawPrice, exponent),
    conf: scalePythTo1e6(rawConf, exponent),
    publishTs,
    fullyVerified,
    feedId,
  };
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
