// Plain, bigint-only views of on-chain accounts (Anchor decodes numbers as BN; we convert once here).
import { PublicKey } from "@solana/web3.js";
import type { AdlRule, OracleMode, Side, TwapSample } from "@astraea/core";

type BNLike = { toString(base?: number): string };
type EnumObj = Record<string, unknown>;

export const big = (x: BNLike | number | bigint | null | undefined): bigint =>
  x == null ? 0n : typeof x === "bigint" ? x : typeof x === "number" ? BigInt(x) : BigInt(x.toString(10));

const enumKey = (e: EnumObj): string => Object.keys(e)[0] ?? "";

export const toSide = (e: EnumObj): Side => (enumKey(e).toLowerCase() === "short" ? "SHORT" : "LONG");
export const toAdlRule = (e: EnumObj): AdlRule => (enumKey(e).toLowerCase().startsWith("pro") ? "PRO_RATA_RISK" : "QUEUE");
export const toOracleMode = (e: EnumObj): OracleMode => (enumKey(e).toLowerCase() === "mock" ? "MOCK" : "PYTH");

const isDefaultKey = (k: PublicKey) => k.equals(PublicKey.default);

export interface MarketView {
  address: PublicKey;
  authority: PublicKey;
  symbol: string;
  collateralMint: PublicKey;
  vault: PublicKey;
  insuranceFund: PublicKey;
  oracleMode: OracleMode;
  pythFeedHex: string;
  oracle: PublicKey;
  lastPrice: bigint;
  lastPriceTs: bigint;
  imBps: bigint;
  mmBaseBps: bigint;
  mmAddonBps: bigint;
  mmAddonTargetBps: bigint;
  /** mmBaseBps + mmAddonBps: the maintenance rate actually applied. */
  mmEffectiveBps: bigint;
  lastAddonUpdateTs: bigint;
  takerFeeBps: bigint;
  feeInsBps: bigint;
  adlRule: AdlRule;
  adlCount: bigint;
  nextAdlEventId: bigint;
  adlInProgress: boolean;
  activeAdlCursor: PublicKey | null;
  totalAdlTaken: bigint;
  totalSocializedLoss: bigint;
  openInterestLong: bigint;
  openInterestShort: bigint;
  fundingIndex: bigint;
  lastFundingTs: bigint;
  totalMargin: bigint;
  positionCount: bigint;
  currentWindowId: bigint;
  currentRiskWindow: PublicKey | null;
  pmPool: PublicKey;
  createdTs: bigint;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;

const hex = (bytes: number[] | Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function toMarketView(address: PublicKey, m: Raw): MarketView {
  const mmBase = big(m.mmBaseBps);
  const mmAddon = big(m.mmAddonBps);
  return {
    address,
    authority: m.authority,
    symbol: m.symbol,
    collateralMint: m.collateralMint,
    vault: m.vault,
    insuranceFund: m.insuranceFund,
    oracleMode: toOracleMode(m.oracleMode),
    pythFeedHex: hex(m.pythFeed),
    oracle: m.oracle,
    lastPrice: big(m.lastPrice),
    lastPriceTs: big(m.lastPriceTs),
    imBps: big(m.imBps),
    mmBaseBps: mmBase,
    mmAddonBps: mmAddon,
    mmAddonTargetBps: big(m.mmAddonTargetBps),
    mmEffectiveBps: mmBase + mmAddon,
    lastAddonUpdateTs: big(m.lastAddonUpdateTs),
    takerFeeBps: big(m.takerFeeBps),
    feeInsBps: big(m.feeInsBps),
    adlRule: toAdlRule(m.adlRule),
    adlCount: big(m.adlCount),
    nextAdlEventId: big(m.nextAdlEventId),
    adlInProgress: Boolean(m.adlInProgress),
    activeAdlCursor: isDefaultKey(m.activeAdlCursor) ? null : m.activeAdlCursor,
    totalAdlTaken: big(m.totalAdlTaken),
    totalSocializedLoss: big(m.totalSocializedLoss),
    openInterestLong: big(m.openInterestLong),
    openInterestShort: big(m.openInterestShort),
    fundingIndex: big(m.fundingIndex),
    lastFundingTs: big(m.lastFundingTs),
    totalMargin: big(m.totalMargin),
    positionCount: big(m.positionCount),
    currentWindowId: big(m.currentWindowId),
    currentRiskWindow: isDefaultKey(m.currentRiskWindow) ? null : m.currentRiskWindow,
    pmPool: m.pmPool,
    createdTs: big(m.createdTs),
  };
}

export interface PositionView {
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
  lastUpdateTs: bigint;
}

export function toPositionView(address: PublicKey, p: Raw): PositionView {
  return {
    address,
    market: p.market,
    owner: p.owner,
    side: toSide(p.side),
    size: big(p.size),
    entryPrice: big(p.entryPrice),
    margin: big(p.margin),
    lastFundingIndex: big(p.lastFundingIndex),
    realizedPnl: big(p.realizedPnl),
    adlTakenTotal: big(p.adlTakenTotal),
    lastAdlEventId: big(p.lastAdlEventId),
    openTs: big(p.openTs),
    lastUpdateTs: big(p.lastUpdateTs),
  };
}

export interface RiskWindowView {
  address: PublicKey;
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
  /** Ring buffer unrolled oldest -> newest (only the filled part). */
  samples: TwapSample[];
  lastSampleTs: bigint;
  lastTwap: bigint;
}

export function toRiskWindowView(address: PublicKey, w: Raw): RiskWindowView {
  const ring: TwapSample[] = (w.samples as Raw[]).map((s) => ({ ts: big(s.ts), prob: big(s.prob) }));
  const n = ring.length;
  const count = Math.min(Number(w.sampleCount), n);
  const head = Number(w.sampleHead) % Math.max(n, 1);
  // head = next write slot; oldest = head - count.
  const samples: TwapSample[] = [];
  for (let i = 0; i < count; i++) samples.push(ring[(head - count + i + n * 2) % n]!);
  return {
    address,
    market: w.market,
    windowId: big(w.windowId),
    startTs: big(w.startTs),
    endTs: big(w.endTs),
    adlCountAtStart: big(w.adlCountAtStart),
    pmMarket: w.pmMarket,
    pmMarketId: big(w.pmMarketId),
    resolved: Boolean(w.resolved),
    outcomeYes: Boolean(w.outcomeYes),
    resolvedTs: big(w.resolvedTs),
    seedLiquidity: big(w.seedLiquidity),
    samples,
    lastSampleTs: big(w.lastSampleTs),
    lastTwap: big(w.lastTwap),
  };
}

export interface InsuranceFundView {
  address: PublicKey;
  market: PublicKey;
  balance: bigint;
  totalDeposits: bigint;
  totalFeesIn: bigint;
  totalLiquidationIn: bigint;
  totalPaidOut: bigint;
}

export function toInsuranceFundView(address: PublicKey, f: Raw): InsuranceFundView {
  return {
    address,
    market: f.market,
    balance: big(f.balance),
    totalDeposits: big(f.totalDeposits),
    totalFeesIn: big(f.totalFeesIn),
    totalLiquidationIn: big(f.totalLiquidationIn),
    totalPaidOut: big(f.totalPaidOut),
  };
}

/** AdlCursor fields vary as the program evolves; keep a typed core plus the raw decode. */
export interface AdlCursorView {
  address: PublicKey;
  market: PublicKey;
  eventId: bigint;
  rule: AdlRule;
  bankruptPosition: PublicKey;
  bankruptSide: Side;
  markPrice: bigint;
  shortfallTotal: bigint;
  raw: Record<string, unknown>;
}

export function toAdlCursorView(address: PublicKey, c: Raw): AdlCursorView {
  return {
    address,
    market: c.market,
    eventId: big(c.eventId),
    rule: toAdlRule(c.rule),
    bankruptPosition: c.bankruptPosition,
    bankruptSide: toSide(c.bankruptSide),
    markPrice: big(c.markPrice),
    shortfallTotal: big(c.shortfallTotal),
    raw: c as Record<string, unknown>,
  };
}

export interface MockOracleView {
  address: PublicKey;
  market: PublicKey;
  authority: PublicKey;
  price: bigint;
  conf: bigint;
  publishTs: bigint;
}

export function toMockOracleView(address: PublicKey, o: Raw): MockOracleView {
  return { address, market: o.market, authority: o.authority, price: big(o.price), conf: big(o.conf), publishTs: big(o.publishTs) };
}

// ---------------------------------------------------------------------------------------------
// Raw byte decoders (no IDL needed).

class Reader {
  private o = 0;
  constructor(private readonly d: Uint8Array) {}
  skip(n: number) {
    this.o += n;
  }
  get offset() {
    return this.o;
  }
  u8(): number {
    if (this.o + 1 > this.d.length) throw new RangeError("account data too short");
    return this.d[this.o++]!;
  }
  uint(bytes: number): bigint {
    if (this.o + bytes > this.d.length) throw new RangeError("account data too short");
    let v = 0n;
    for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(this.d[this.o + i]!);
    this.o += bytes;
    return v;
  }
  int(bytes: number): bigint {
    const u = this.uint(bytes);
    const bits = BigInt(bytes * 8);
    return u >= 1n << (bits - 1n) ? u - (1n << bits) : u;
  }
  key(): PublicKey {
    if (this.o + 32 > this.d.length) throw new RangeError("account data too short");
    const k = new PublicKey(this.d.slice(this.o, this.o + 32));
    this.o += 32;
    return k;
  }
  bytes(n: number): Uint8Array {
    if (this.o + n > this.d.length) throw new RangeError("account data too short");
    const b = this.d.slice(this.o, this.o + n);
    this.o += n;
    return b;
  }
}

/** pm-AMM `Market` (Sprint 20 layout, 507-byte account). u128 fields are I80F48 bit patterns. */
export interface PmMarketView {
  address: PublicKey;
  authority: PublicKey;
  marketId: bigint;
  collateralMint: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  startTs: bigint;
  endTs: bigint;
  lZero: bigint;
  reserveYes: bigint;
  reserveNo: bigint;
  lastAccrualTs: bigint;
  cumYesPerShare: bigint;
  cumNoPerShare: bigint;
  totalYesDistributed: bigint;
  totalNoDistributed: bigint;
  totalLpShares: bigint;
  resolved: boolean;
  /** 0 = unresolved, 1 = YES, 2 = NO. */
  winningSide: number;
  name: string;
  initialPrice: bigint;
}

export function decodePmMarket(address: PublicKey, data: Uint8Array): PmMarketView {
  const r = new Reader(data);
  r.skip(8);
  const authority = r.key();
  const marketId = r.uint(8);
  const collateralMint = r.key();
  const yesMint = r.key();
  const noMint = r.key();
  const vault = r.key();
  const poolYes = r.key();
  const poolNo = r.key();
  const startTs = r.int(8);
  const endTs = r.int(8);
  const lZero = r.uint(16);
  const reserveYes = r.uint(16);
  const reserveNo = r.uint(16);
  const lastAccrualTs = r.int(8);
  const cumYesPerShare = r.uint(16);
  const cumNoPerShare = r.uint(16);
  const totalYesDistributed = r.uint(8);
  const totalNoDistributed = r.uint(8);
  const totalLpShares = r.uint(16);
  const resolved = r.u8() !== 0;
  const winningSide = r.u8();
  r.skip(1); // bump
  const nameBytes = r.bytes(64);
  const end = nameBytes.indexOf(0);
  const name = new TextDecoder().decode(end >= 0 ? nameBytes.slice(0, end) : nameBytes);
  const initialPrice = r.uint(16);
  return {
    address,
    authority,
    marketId,
    collateralMint,
    yesMint,
    noMint,
    vault,
    poolYes,
    poolNo,
    startTs,
    endTs,
    lZero,
    reserveYes,
    reserveNo,
    lastAccrualTs,
    cumYesPerShare,
    cumNoPerShare,
    totalYesDistributed,
    totalNoDistributed,
    totalLpShares,
    resolved,
    winningSide,
    name,
    initialPrice,
  };
}

/** Pyth `PriceUpdateV2` (receiver program). */
export interface PythPriceView {
  address: PublicKey;
  feedIdHex: string;
  fullyVerified: boolean;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  emaPrice: bigint;
  postedSlot: bigint;
}

const PRICE_UPDATE_V2_DISC = [34, 241, 35, 99, 157, 126, 244, 205];

export function decodePythPriceUpdate(address: PublicKey, data: Uint8Array): PythPriceView {
  for (let i = 0; i < 8; i++) if (data[i] !== PRICE_UPDATE_V2_DISC[i]) throw new Error("not a PriceUpdateV2 account");
  const r = new Reader(data);
  r.skip(8);
  r.key(); // write_authority
  const variant = r.u8(); // 0 = Partial { num_signatures: u8 }, 1 = Full
  if (variant === 0) r.u8();
  const feedIdHex = hex(r.bytes(32));
  const price = r.int(8);
  const conf = r.uint(8);
  const exponent = Number(r.int(4));
  const publishTime = r.int(8);
  r.int(8); // prev_publish_time
  const emaPrice = r.int(8);
  r.uint(8); // ema_conf
  const postedSlot = r.uint(8);
  return { address, feedIdHex, fullyVerified: variant === 1, price, conf, exponent, publishTime, emaPrice, postedSlot };
}

/** Integer rescale of (value * 10^exponent) to 1e6 scale (floor). Returns null for negative prices. */
export function pythTo1e6(value: bigint, exponent: number): bigint | null {
  if (value < 0n) return null;
  const shift = 6 + exponent;
  if (shift >= 0) return value * 10n ** BigInt(shift);
  return value / 10n ** BigInt(-shift);
}
