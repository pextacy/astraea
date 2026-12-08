/**
 * Astraea keeper client: Anchor `Program` built at runtime from target/idl/astraea.json, PDA helpers
 * (Astraea + pm-AMM + Metaplex + ATA), typed account fetchers (all integers as bigint), instruction
 * builders for every permissionless keeper instruction, a send/simulate helper with error decoding
 * and idempotency classification, a Pyth price refresher (Hermes -> shard feed account) and the
 * KeeperContext / MarketSnapshot contract that the liquidator and windows modules consume.
 *
 * Fixed point only: every money / price / probability value is a bigint at the documented scale
 * (price & quote 1e6, probability 1e6 = 100%, bps 1e4). `number` is used only for counters, u8/u16
 * fields, compute units and timers.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as anchor from "@coral-xyz/anchor";
import type { Idl } from "@coral-xyz/anchor";
import { getAssociatedTokenAddressSync, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AccountMeta,
  type Commitment,
  type TransactionError,
} from "@solana/web3.js";
import { i80f48ToProb1e6, pmYesProbability1e6, type AdlRule, type OracleMode, type Side } from "@astraea/core";

import { feedBytesToHex, loadJson, loadKeypair, type KeeperConfig } from "./config.js";
// Shared with the web app: merges getAccountInfo into getMultipleAccounts and retries 429 quietly,
// so 15 markets fit inside the free public RPC's rate limit.
import { rpcFetch } from "../../web/src/lib/rpcBatch.js";

// `BN` is not detected as a named export of Anchor's CJS bundle under Node ESM, so read it from
// whichever of the namespace / default export carries it.
const BN: typeof anchor.BN =
  (anchor as unknown as { BN?: typeof anchor.BN }).BN ??
  (anchor as unknown as { default: { BN: typeof anchor.BN } }).default.BN;
type BNType = InstanceType<typeof anchor.BN>;
export { BN };

// ====================================================================== seeds (constants.rs)

export const SEEDS = {
  market: Buffer.from("market"),
  position: Buffer.from("pos"),
  insurance: Buffer.from("insurance"),
  window: Buffer.from("window"),
  adl: Buffer.from("adl"),
  adlRank: Buffer.from("adl_rank"),
  vault: Buffer.from("vault"),
  mockOracle: Buffer.from("mock_oracle"),
  pmAuthority: Buffer.from("pm_authority"),
  pmPool: Buffer.from("pm_pool"),
} as const;

export const PROB_SCALE = 1_000_000n;
export const PRICE_SCALE = 1_000_000n;
const U64_MAX = (1n << 64n) - 1n;

export function u64Le(x: bigint): Buffer {
  if (x < 0n || x > U64_MAX) throw new RangeError(`u64 out of range: ${x}`);
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
}

/** Lowercase 64-hex encoding of a public key (core `KeyHex`; string order == byte order). */
export function keyHex(k: PublicKey): string {
  return Buffer.from(k.toBytes()).toString("hex");
}

// ====================================================================== PDA helpers (Astraea)

export class AstraeaPdas {
  constructor(readonly programId: PublicKey) {}
  private find(seeds: (Buffer | Uint8Array)[]): PublicKey {
    return PublicKey.findProgramAddressSync(seeds, this.programId)[0];
  }
  market(symbol: string): PublicKey {
    return this.find([SEEDS.market, Buffer.from(symbol, "utf8")]);
  }
  position(market: PublicKey, owner: PublicKey): PublicKey {
    return this.find([SEEDS.position, market.toBuffer(), owner.toBuffer()]);
  }
  insurance(market: PublicKey): PublicKey {
    return this.find([SEEDS.insurance, market.toBuffer()]);
  }
  /** Window ids start at 1. */
  window(market: PublicKey, windowId: bigint): PublicKey {
    return this.find([SEEDS.window, market.toBuffer(), u64Le(windowId)]);
  }
  adlCursor(market: PublicKey, eventId: bigint): PublicKey {
    return this.find([SEEDS.adl, market.toBuffer(), u64Le(eventId)]);
  }
  /** On-chain processing order of an ADL event (`AdlRanking`, written by the snapshot pass). */
  adlRanking(cursor: PublicKey): PublicKey {
    return this.find([SEEDS.adlRank, cursor.toBuffer()]);
  }
  vault(market: PublicKey): PublicKey {
    return this.find([SEEDS.vault, market.toBuffer()]);
  }
  mockOracle(market: PublicKey): PublicKey {
    return this.find([SEEDS.mockOracle, market.toBuffer()]);
  }
  pmAuthority(): PublicKey {
    return this.find([SEEDS.pmAuthority]);
  }
  pmPool(market: PublicKey): PublicKey {
    return this.find([SEEDS.pmPool, market.toBuffer()]);
  }
}

// ====================================================================== PDA helpers (pm-AMM)

export interface PmAmmPdas {
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  yesMetadata: PublicKey;
  noMetadata: PublicKey;
}

export function derivePmAmmPdas(pmAmmProgramId: PublicKey, tokenMetadataProgramId: PublicKey, pmMarketId: bigint): PmAmmPdas {
  const [market] = PublicKey.findProgramAddressSync([Buffer.from("market"), u64Le(pmMarketId)], pmAmmProgramId);
  const sub = (name: string) => PublicKey.findProgramAddressSync([Buffer.from(name), market.toBuffer()], pmAmmProgramId)[0];
  const meta = (mint: PublicKey) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), tokenMetadataProgramId.toBuffer(), mint.toBuffer()],
      tokenMetadataProgramId,
    )[0];
  const yesMint = sub("yes_mint");
  const noMint = sub("no_mint");
  return {
    market,
    yesMint,
    noMint,
    vault: sub("vault"),
    poolYes: sub("pool_yes"),
    poolNo: sub("pool_no"),
    yesMetadata: meta(yesMint),
    noMetadata: meta(noMint),
  };
}

export function pmLpPosition(pmAmmProgramId: PublicKey, pmMarket: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("lp"), pmMarket.toBuffer(), owner.toBuffer()], pmAmmProgramId)[0];
}

/** ATA for a possibly off-curve (PDA) owner. */
export function ata(mint: PublicKey, owner: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
}

// ====================================================================== account types (bigint-normalised)

export interface MarketAccount {
  authority: PublicKey;
  symbol: string;
  bump: number;
  collateralMint: PublicKey;
  vault: PublicKey;
  vaultBump: number;
  insuranceFund: PublicKey;
  oracleMode: OracleMode;
  pythFeed: number[];
  oracle: PublicKey;
  lastPrice: bigint;
  lastPriceTs: bigint;
  imBps: number;
  mmBaseBps: number;
  mmAddonBps: number;
  mmAddonTargetBps: number;
  lastAddonUpdateTs: bigint;
  takerFeeBps: number;
  feeInsBps: number;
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
  /** Trigger time of the first ADL event since the current window opened (0 = none). */
  windowFirstAdlTs: bigint;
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

export interface InsuranceFundAccount {
  market: PublicKey;
  bump: number;
  balance: bigint;
  totalDeposits: bigint;
  totalFeesIn: bigint;
  totalLiquidationIn: bigint;
  totalPaidOut: bigint;
}

export interface TwapSampleAccount {
  ts: bigint;
  prob: bigint;
}

export interface RiskWindowAccount {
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
  samples: TwapSampleAccount[];
  sampleHead: number;
  sampleCount: number;
  lastSampleTs: bigint;
  lastTwap: bigint;
  /** Mock = admin-set demo price: the outcome is admin-influenceable (label it in UIs). */
  oracleMode: OracleMode;
  /** Trigger time of the first ADL inside the window (written at resolve; 0 = none). */
  adlEventTs: bigint;
}

export interface AdlCursorAccount {
  market: PublicKey;
  eventId: bigint;
  bump: number;
  rule: AdlRule;
  bankruptPosition: PublicKey;
  bankruptSide: Side;
  markPrice: bigint;
  shortfallTotal: bigint;
  shortfallRemaining: bigint;
  rankedUntil: number;
  lastScore: bigint;
  lastKey: PublicKey;
  totalWeight: bigint;
  totalCandidatePnl: bigint;
  candidateCount: number;
  totalTaken: bigint;
  socialized: bigint;
  steps: number;
  done: boolean;
  createdTs: bigint;
}

export interface MockOracleAccount {
  market: PublicKey;
  authority: PublicKey;
  bump: number;
  price: bigint;
  conf: bigint;
  publishTs: bigint;
}

/** pm-AMM Market (I80F48 fields kept as raw u128 bit patterns). */
export interface PmMarketAccount {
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
  /** 0 = unresolved, 1 = Yes, 2 = No. */
  winningSide: number;
  bump: number;
  name: number[];
  initialPrice: bigint;
}

export interface Fetched<T> {
  address: PublicKey;
  account: T;
}

/** Pyth PriceUpdateV2 (decoded by layout; owner checked against the receiver program). */
export interface PythPriceUpdate {
  writeAuthority: PublicKey;
  /** true = Full verification. */
  fullyVerified: boolean;
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  postedSlot: bigint;
}

export interface OracleReading {
  source: OracleMode;
  account: PublicKey;
  /** Price at 1e6 (floor), null if the oracle is unreadable or non-positive. */
  price: bigint | null;
  conf: bigint | null;
  publishTs: bigint;
  ageSecs: bigint;
  /** age <= MAX_PRICE_AGE and conf within MAX_CONF_BPS (what the program will accept). */
  valid: boolean;
  reason?: string;
}

// ---------------------------------------------------------------------- normalisation

function isBN(v: unknown): boolean {
  return v !== null && typeof v === "object" && BN.isBN(v as never);
}

/** Recursively convert BN -> bigint (PublicKey / Buffer / primitives untouched). */
export function normalize<T>(v: unknown): T {
  if (isBN(v)) return BigInt((v as BNType).toString(10)) as T;
  if (v instanceof PublicKey || Buffer.isBuffer(v) || v instanceof Uint8Array) return v as T;
  if (Array.isArray(v)) return v.map((x) => normalize(x)) as T;
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = normalize(x);
    return out as T;
  }
  return v as T;
}

/** Top-level snake_case keys -> camelCase (`l_zero` -> `lZero`); camelCase keys unchanged. */
export function camelKeys(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())] = v;
  return out;
}

/** Anchor enum `{ long: {} }` -> variant name (camelCase). */
function enumVariant(v: unknown): string {
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0]) return keys[0];
  }
  throw new Error(`unexpected enum value ${JSON.stringify(v)}`);
}

function toSide(v: unknown): Side {
  const n = enumVariant(v).toLowerCase();
  if (n === "long") return "LONG";
  if (n === "short") return "SHORT";
  throw new Error(`unknown Side ${n}`);
}
function toAdlRule(v: unknown): AdlRule {
  const n = enumVariant(v).toLowerCase();
  if (n === "queue") return "QUEUE";
  if (n === "proratarisk" || n === "pro_rata_risk") return "PRO_RATA_RISK";
  throw new Error(`unknown AdlRule ${n}`);
}
function toOracleMode(v: unknown): OracleMode {
  const n = enumVariant(v).toLowerCase();
  if (n === "pyth") return "PYTH";
  if (n === "mock") return "MOCK";
  throw new Error(`unknown OracleMode ${n}`);
}

export function sideToArg(side: Side): Record<string, Record<string, never>> {
  return side === "LONG" ? { long: {} } : { short: {} };
}

// ====================================================================== logging

export type LogLevel = "debug" | "info" | "warn" | "error";

export class Logger {
  /** One JSON object per line instead of text (`--log-json`); process-wide. */
  static json = false;
  constructor(
    readonly scope: string,
    readonly verbose = false,
  ) {}
  child(scope: string): Logger {
    return new Logger(`${this.scope}:${scope}`, this.verbose);
  }
  private emit(level: LogLevel, msg: string, extra?: unknown): void {
    if (level === "debug" && !this.verbose) return;
    if (Logger.json) {
      const rec = { ts: new Date().toISOString(), level, scope: this.scope, msg, ...(extra === undefined ? {} : { extra }) };
      const out = JSON.stringify(rec, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      if (level === "error") console.error(out);
      else if (level === "warn") console.warn(out);
      else console.log(out);
      return;
    }
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${this.scope}] ${msg}`;
    const args: unknown[] = extra === undefined ? [line] : [line, extra];
    if (level === "error") console.error(...args);
    else if (level === "warn") console.warn(...args);
    else console.log(...args);
  }
  debug(msg: string, extra?: unknown): void {
    this.emit("debug", msg, extra);
  }
  info(msg: string, extra?: unknown): void {
    this.emit("info", msg, extra);
  }
  warn(msg: string, extra?: unknown): void {
    this.emit("warn", msg, extra);
  }
  error(msg: string, extra?: unknown): void {
    this.emit("error", msg, extra);
  }
}

// ====================================================================== tx outcomes / errors

/** Program errors that mean "someone else already did it / not due yet": safe to ignore. */
export const BENIGN_ERRORS = new Set([
  "SampleTooSoon",
  "AddonRateLimited",
  "RiskWindowStillOpen",
  "RiskWindowNotEnded",
  "RiskWindowResolved",
  "NotLiquidatable",
  "AdlCursorDone",
  "AdlInProgress",
  "PositionFlat",
  "InsufficientTwapData",
  "AccountAlreadyInUse",
]);

/** Errors that should clear on a later tick (price refresh, network). */
export const TRANSIENT_ERRORS = new Set([
  // pm-AMM touched in this second (anti-sandwich guard of sample_twap): retry next tick.
  "TwapSampleManipulable",
  "StalePrice",
  "ConfidenceTooWide",
  "InvalidPrice",
  "PriceTooOld",
  "BlockhashNotFound",
  "Timeout",
  "Network",
]);

export type TxStatus = "sent" | "simulated" | "benign" | "transient" | "failed";

export interface TxErrorInfo {
  /** Program error name if known (Anchor / Astraea / pm-AMM), else a generic tag. */
  name: string;
  code?: number;
  message: string;
  logs?: string[];
}

export interface TxOutcome {
  label: string;
  status: TxStatus;
  signature?: string;
  error?: TxErrorInfo;
  logs?: string[];
  unitsConsumed?: number;
}

export function outcomeOk(o: TxOutcome): boolean {
  return o.status === "sent" || o.status === "simulated";
}

export interface SendOptions {
  computeUnits?: number;
  /** Extra signers besides the keeper wallet. */
  signers?: Keypair[];
  commitment?: Commitment;
}

// ====================================================================== context contract

/**
 * Everything the liquidator / windows modules receive. Modules must be idempotent: they re-read
 * on-chain state (the snapshot is taken at the start of the market's step) and treat `benign`
 * outcomes as success.
 */
export interface KeeperContext {
  client: AstraeaClient;
  config: KeeperConfig;
  log: Logger;
  dryRun: boolean;
}

export interface MarketSnapshot {
  address: PublicKey;
  symbol: string;
  market: MarketAccount;
  insurance: Fetched<InsuranceFundAccount> | null;
  /** `market.current_risk_window` when current_window_id > 0. */
  currentWindow: Fetched<RiskWindowAccount> | null;
  /** pm-AMM market of the current window (null if missing / undecodable). */
  pmMarket: Fetched<PmMarketAccount> | null;
  /** Implied YES probability (1e6) of the current window's pm-AMM market. */
  impliedProb: bigint | null;
  /** Active ADL cursor when `market.adl_in_progress`. */
  adlCursor: Fetched<AdlCursorAccount> | null;
  oracle: OracleReading | null;
  /** Cluster unix time (Clock sysvar) at snapshot time. */
  chainTs: bigint;
}

/** Signature every keeper module step must have. */
export type KeeperStep = (ctx: KeeperContext, snapshot: MarketSnapshot) => Promise<unknown>;

// ====================================================================== wallet

class KeypairWallet {
  constructor(readonly payer: Keypair) {}
  get publicKey(): PublicKey {
    return this.payer.publicKey;
  }
  async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    if (tx instanceof VersionedTransaction) tx.sign([this.payer]);
    else tx.partialSign(this.payer);
    return tx;
  }
  async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
    for (const tx of txs) await this.signTransaction(tx);
    return txs;
  }
}

// ====================================================================== client

interface AccountClient {
  fetchNullable(address: PublicKey, commitment?: Commitment): Promise<unknown | null>;
  fetchMultiple(addresses: PublicKey[], commitment?: Commitment): Promise<(unknown | null)[]>;
  all(filters?: unknown[]): Promise<{ publicKey: PublicKey; account: unknown }[]>;
}

interface MethodBuilderLike {
  accountsStrict(accounts: Record<string, PublicKey | null>): MethodBuilderLike;
  remainingAccounts(accounts: AccountMeta[]): MethodBuilderLike;
  instruction(): Promise<TransactionInstruction>;
}

interface IdlErrorDef {
  code: number;
  name: string;
  msg?: string;
}

const PYTH_PRICE_UPDATE_V2_DISC = Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]);

export class AstraeaClient {
  readonly connection: Connection;
  readonly wallet: KeypairWallet;
  readonly provider: anchor.AnchorProvider;
  readonly program: anchor.Program<Idl>;
  readonly programId: PublicKey;
  readonly pdas: AstraeaPdas;
  readonly pmCoder: anchor.BorshAccountsCoder | null;
  readonly log: Logger;
  private readonly accountNames: { market: string; position: string; insurance: string; window: string; cursor: string; mock: string };
  private readonly errorsByCode = new Map<number, IdlErrorDef>();
  private readonly pmErrorsByCode = new Map<number, IdlErrorDef>();
  private readonly pythLastPost = new Map<string, number>();

  private constructor(
    readonly config: KeeperConfig,
    readonly keypair: Keypair,
    idl: Idl,
    pmIdl: Idl | null,
    log: Logger,
  ) {
    this.log = log;
    this.connection = new Connection(config.rpcUrl, { commitment: "confirmed", fetch: rpcFetch, disableRetryOnRateLimit: true });
    this.wallet = new KeypairWallet(keypair);
    this.provider = new anchor.AnchorProvider(this.connection, this.wallet as unknown as anchor.Wallet, {
      commitment: "confirmed",
      preflightCommitment: "confirmed",
    });
    const idlWithAddress = config.programId ? { ...idl, address: config.programId.toBase58() } : idl;
    if (!idlWithAddress.address) throw new Error("Astraea IDL has no address; pass --program-id");
    this.program = new anchor.Program(idlWithAddress, this.provider);
    this.programId = this.program.programId;
    this.pdas = new AstraeaPdas(this.programId);
    this.pmCoder = pmIdl ? new anchor.BorshAccountsCoder(pmIdl) : null;

    const names = Object.keys(this.program.account);
    const pick = (pred: (n: string) => boolean, label: string): string => {
      const n = names.find(pred);
      if (!n) throw new Error(`Astraea IDL has no ${label} account (accounts: ${names.join(", ")})`);
      return n;
    };
    const base = (n: string) => (n.split("::").pop() ?? n).toLowerCase();
    this.accountNames = {
      market: pick((n) => base(n) === "market" && !n.includes("pm_amm"), "Market"),
      position: pick((n) => base(n) === "position", "Position"),
      insurance: pick((n) => base(n) === "insurancefund", "InsuranceFund"),
      window: pick((n) => base(n) === "riskwindow", "RiskWindow"),
      cursor: pick((n) => base(n) === "adlcursor", "AdlCursor"),
      mock: pick((n) => base(n) === "mockoracle", "MockOracle"),
    };
    for (const e of (idl as { errors?: IdlErrorDef[] }).errors ?? []) this.errorsByCode.set(e.code, e);
    for (const e of (pmIdl as { errors?: IdlErrorDef[] } | null)?.errors ?? []) this.pmErrorsByCode.set(e.code, e);
  }

  /** Load keypair + IDLs from disk and build the client. Throws a clear error if anything is missing. */
  static create(config: KeeperConfig, log = new Logger("keeper", config.options.verbose)): AstraeaClient {
    const keypair = loadKeypair(config.options.keypairPath);
    let idl: Idl;
    try {
      idl = loadJson<Idl>(config.idlPath);
    } catch (e) {
      throw new Error(`cannot load Astraea IDL (${(e as Error).message}); run \`anchor build\` or pass --idl <path>`);
    }
    let pmIdl: Idl | null = null;
    try {
      pmIdl = JSON.parse(readFileSync(config.pmAmmIdlPath, "utf8")) as Idl;
    } catch (e) {
      log.warn(`pm-AMM IDL unavailable (${(e as Error).message}); implied probability will not be read`);
    }
    return new AstraeaClient(config, keypair, idl, pmIdl, log);
  }

  get payer(): PublicKey {
    return this.keypair.publicKey;
  }

  /**
   * Structural view of the Anchor program whose `account` namespace also exposes the plain names
   * (`market`, `position`, `insuranceFund`, `riskWindow`, `adlCursor`, `mockOracle`). The generated
   * IDL now names the Market account plain `Market` (older IDLs used `astraea::state::Market`
   * because of a collision with pm-AMM's Market); `accountNames` resolves either, and modules that
   * look up `program.account.market` work through this view.
   */
  programView(): { programId: PublicKey; methods: unknown; account: Record<string, unknown> } {
    const ns = this.program.account as unknown as Record<string, unknown>;
    return {
      programId: this.programId,
      methods: this.program.methods,
      account: {
        ...ns,
        market: ns[this.accountNames.market],
        position: ns[this.accountNames.position],
        insuranceFund: ns[this.accountNames.insurance],
        riskWindow: ns[this.accountNames.window],
        adlCursor: ns[this.accountNames.cursor],
        mockOracle: ns[this.accountNames.mock],
      },
    };
  }

  private acct(name: keyof AstraeaClient["accountNames"]): AccountClient {
    return (this.program.account as unknown as Record<string, AccountClient>)[this.accountNames[name]] as AccountClient;
  }

  // ------------------------------------------------------------------ decoders

  private decodeMarket(raw: unknown): MarketAccount {
    const m = normalize<Record<string, unknown>>(raw);
    return {
      ...(m as unknown as MarketAccount),
      oracleMode: toOracleMode(m.oracleMode),
      adlRule: toAdlRule(m.adlRule),
      pythFeed: Array.from(m.pythFeed as ArrayLike<number>),
    };
  }
  private decodePosition(raw: unknown): PositionAccount {
    const p = normalize<Record<string, unknown>>(raw);
    return { ...(p as unknown as PositionAccount), side: toSide(p.side) };
  }
  private decodeCursor(raw: unknown): AdlCursorAccount {
    const c = normalize<Record<string, unknown>>(raw);
    return { ...(c as unknown as AdlCursorAccount), rule: toAdlRule(c.rule), bankruptSide: toSide(c.bankruptSide) };
  }

  // ------------------------------------------------------------------ fetchers

  async fetchMarket(address: PublicKey): Promise<MarketAccount | null> {
    const raw = await this.acct("market").fetchNullable(address);
    return raw ? this.decodeMarket(raw) : null;
  }

  async fetchMarketBySymbol(symbol: string): Promise<Fetched<MarketAccount> | null> {
    const address = this.pdas.market(symbol);
    const account = await this.fetchMarket(address);
    return account ? { address, account } : null;
  }

  /** Every Astraea market of the program (getProgramAccounts with the Market discriminator). */
  async fetchAllMarkets(): Promise<Fetched<MarketAccount>[]> {
    const all = await this.acct("market").all();
    const out: Fetched<MarketAccount>[] = [];
    for (const a of all) {
      try {
        out.push({ address: a.publicKey, account: this.decodeMarket(a.account) });
      } catch (e) {
        this.log.warn(`skipping undecodable market ${a.publicKey.toBase58()}: ${(e as Error).message}`);
      }
    }
    out.sort((x, y) => x.account.symbol.localeCompare(y.account.symbol));
    return out;
  }

  async fetchPosition(address: PublicKey): Promise<PositionAccount | null> {
    const raw = await this.acct("position").fetchNullable(address);
    return raw ? this.decodePosition(raw) : null;
  }

  /** All Position accounts of a market (memcmp market at offset 8). `openOnly` drops flat positions. */
  async fetchPositions(market: PublicKey, openOnly = true): Promise<Fetched<PositionAccount>[]> {
    const all = await this.acct("position").all([{ memcmp: { offset: 8, bytes: market.toBase58() } }]);
    const out: Fetched<PositionAccount>[] = [];
    for (const a of all) {
      try {
        const account = this.decodePosition(a.account);
        if (!account.market.equals(market)) continue;
        if (openOnly && account.size === 0n) continue;
        out.push({ address: a.publicKey, account });
      } catch (e) {
        this.log.warn(`skipping undecodable position ${a.publicKey.toBase58()}: ${(e as Error).message}`);
      }
    }
    // Deterministic order (key bytes ascending) so every keeper instance sees the same list.
    out.sort((x, y) => (keyHex(x.address) < keyHex(y.address) ? -1 : keyHex(x.address) > keyHex(y.address) ? 1 : 0));
    return out;
  }

  async fetchInsurance(market: PublicKey): Promise<Fetched<InsuranceFundAccount> | null> {
    const address = this.pdas.insurance(market);
    const raw = await this.acct("insurance").fetchNullable(address);
    return raw ? { address, account: normalize<InsuranceFundAccount>(raw) } : null;
  }

  async fetchRiskWindow(address: PublicKey): Promise<RiskWindowAccount | null> {
    const raw = await this.acct("window").fetchNullable(address);
    if (!raw) return null;
    const w = normalize<Record<string, unknown>>(raw);
    return { ...(w as unknown as RiskWindowAccount), oracleMode: toOracleMode(w.oracleMode) };
  }

  async fetchRiskWindowById(market: PublicKey, windowId: bigint): Promise<Fetched<RiskWindowAccount> | null> {
    if (windowId < 1n) return null;
    const address = this.pdas.window(market, windowId);
    const account = await this.fetchRiskWindow(address);
    return account ? { address, account } : null;
  }

  async fetchAdlCursor(address: PublicKey): Promise<AdlCursorAccount | null> {
    const raw = await this.acct("cursor").fetchNullable(address);
    return raw ? this.decodeCursor(raw) : null;
  }

  async fetchMockOracle(address: PublicKey): Promise<MockOracleAccount | null> {
    const raw = await this.acct("mock").fetchNullable(address);
    return raw ? normalize<MockOracleAccount>(raw) : null;
  }

  /** pm-AMM Market decoded with the vendored IDL; null if missing, wrong owner, or no coder. */
  async fetchPmMarket(address: PublicKey): Promise<PmMarketAccount | null> {
    if (!this.pmCoder) return null;
    const info = await this.connection.getAccountInfo(address, "confirmed");
    if (!info || !info.owner.equals(this.config.pmAmmProgramId)) return null;
    try {
      const raw = this.pmCoder.decode("Market", info.data);
      // A BorshAccountsCoder built from the raw (snake_case) pm-AMM IDL keeps snake_case field
      // names (l_zero, reserve_yes, ...); PmMarketAccount is camelCase.
      const m = camelKeys(normalize<Record<string, unknown>>(raw));
      return { ...(m as unknown as PmMarketAccount), name: Array.from(m.name as ArrayLike<number>) };
    } catch (e) {
      this.log.warn(`cannot decode pm-AMM market ${address.toBase58()}: ${(e as Error).message}`);
      return null;
    }
  }

  async accountExists(address: PublicKey): Promise<boolean> {
    return (await this.connection.getAccountInfo(address, "confirmed")) !== null;
  }

  async lamports(address: PublicKey): Promise<bigint> {
    return BigInt(await this.connection.getBalance(address, "confirmed"));
  }

  /** Cluster unix timestamp from the Clock sysvar (unix_timestamp at offset 32). */
  async chainTime(): Promise<bigint> {
    const info = await this.connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
    if (!info || info.data.length < 40) return BigInt(Math.floor(Date.now() / 1000));
    return info.data.readBigInt64LE(32);
  }

  // ------------------------------------------------------------------ pm-AMM helpers

  pmPdas(pmMarketId: bigint): PmAmmPdas {
    return derivePmAmmPdas(this.config.pmAmmProgramId, this.config.tokenMetadataProgramId, pmMarketId);
  }

  /**
   * A fresh, hard-to-predict pm-AMM market id (the pm-AMM id namespace is global, so anyone could
   * squat a predictable one). Random u64 from the OS CSPRNG, checked unused on-chain.
   */
  async generatePmMarketId(maxTries = 8): Promise<bigint> {
    for (let i = 0; i < maxTries; i++) {
      const id = randomBytes(8).readBigUInt64LE(0);
      if (id === 0n) continue;
      if (!(await this.accountExists(this.pmPdas(id).market))) return id;
    }
    throw new Error("could not find an unused pm-AMM market id");
  }

  /** Implied YES probability (1e6) of a pm-AMM market (mirrors sample_twap's on-chain read). */
  impliedYesProbability(m: PmMarketAccount): bigint | null {
    try {
      if (m.resolved) return m.winningSide === 1 ? PROB_SCALE : m.winningSide === 2 ? 0n : null;
      if (m.lZero === 0n) return i80f48ToProb1e6(m.initialPrice);
      return pmYesProbability1e6(m.lZero, m.reserveYes, m.reserveNo, m.endTs, m.lastAccrualTs);
    } catch (e) {
      this.log.debug(`implied probability unavailable: ${(e as Error).message}`);
      return null;
    }
  }

  // ------------------------------------------------------------------ oracle

  /** Decode a Pyth PriceUpdateV2 account (owner must be the receiver program). */
  async fetchPythPriceUpdate(address: PublicKey): Promise<PythPriceUpdate | null> {
    const info = await this.connection.getAccountInfo(address, "confirmed");
    if (!info || !info.owner.equals(this.config.pyth.receiverProgramId)) return null;
    return decodePriceUpdateV2(info.data);
  }

  /** Read the market's oracle the way the program will judge it (integer math only). */
  async readOracle(market: MarketAccount, now: bigint): Promise<OracleReading> {
    const maxAge = this.config.constants.maxPriceAgeSecs;
    const maxConfBps = this.config.constants.maxConfBps;
    const base = { source: market.oracleMode, account: market.oracle };
    if (market.oracleMode === "MOCK") {
      const m = await this.fetchMockOracle(market.oracle);
      if (!m) return { ...base, price: null, conf: null, publishTs: 0n, ageSecs: now, valid: false, reason: "mock oracle missing" };
      const age = now - m.publishTs;
      const valid = m.price > 0n && age <= maxAge && confidenceOk(m.price, m.conf, maxConfBps);
      return { ...base, price: m.price, conf: m.conf, publishTs: m.publishTs, ageSecs: age, valid, reason: valid ? undefined : "mock price stale or wide" };
    }
    const u = await this.fetchPythPriceUpdate(market.oracle);
    if (!u) return { ...base, price: null, conf: null, publishTs: 0n, ageSecs: now, valid: false, reason: "pyth account missing" };
    const expected = feedBytesToHex(market.pythFeed);
    if (u.feedId !== expected) {
      return { ...base, price: null, conf: null, publishTs: u.publishTime, ageSecs: now - u.publishTime, valid: false, reason: "feed id mismatch" };
    }
    const price = u.price > 0n ? scaleTo1e6(u.price, u.exponent) : null;
    const conf = scaleTo1e6(u.conf, u.exponent);
    const age = now - u.publishTime;
    const valid = u.fullyVerified && price !== null && price > 0n && age <= maxAge && confidenceOk(u.price, u.conf, maxConfBps);
    return {
      ...base,
      price,
      conf,
      publishTs: u.publishTime,
      ageSecs: age,
      valid,
      reason: valid ? undefined : !u.fullyVerified ? "not fully verified" : age > maxAge ? "stale" : "invalid price or confidence",
    };
  }

  /**
   * Devnet mock-oracle feeder (opt-in, `--mock-feed coinbase`): for a MOCK market whose oracle
   * authority is the keeper wallet, re-publish the free public spot price (Coinbase, Kraken for
   * JUP, cross-checked against the other exchange; see fetchSpotPrice1e6) when the on-chain
   * mock price is older than the refresh age, so the clearly labelled demo market stays tradable
   * without a Pyth API key. Confidence = price / 10_000 (1 bp). Returns true when a post landed.
   */
  async refreshMockIfStale(market: MarketAccount, marketAddress: PublicKey, now: bigint, refreshAgeSecs = this.config.pyth.refreshAgeSecs): Promise<boolean> {
    const src = this.config.options.mockFeed;
    if (market.oracleMode !== "MOCK" || !src) return false;
    const mock = await this.fetchMockOracle(market.oracle);
    if (!mock) return false;
    if (!mock.authority.equals(this.payer)) {
      this.log.debug(`${market.symbol}: mock oracle authority is ${mock.authority.toBase58()}, not the keeper; skip feed`);
      return false;
    }
    if (now - mock.publishTs <= refreshAgeSecs) return false;
    const price = await fetchSpotPrice1e6(market.symbol);
    const conf = price / 10_000n;
    if (this.config.options.dryRun) {
      this.log.info(`[dry-run] ${market.symbol}: would set mock price ${price} (1e6) conf ${conf}`);
      return false;
    }
    const ix = await this.build("setMockPrice", [new BN(price.toString()), new BN(conf.toString())], {
      authority: this.payer,
      market: marketAddress,
      mockOracle: market.oracle,
    });
    const out = await this.send(`set_mock_price ${market.symbol}`, [ix], { computeUnits: 60_000 });
    return out.status === "sent";
  }

  /**
   * Keep a Pyth market's shard feed account fresh: if the on-chain publish_time is older than
   * `pyth.refreshAgeSecs`, fetch the latest update from Hermes and post it with addUpdatePriceFeed.
   * Shared feed accounts are refreshed at most once per tick window. Returns true when a post landed.
   */
  async refreshPythIfStale(market: MarketAccount, now: bigint): Promise<boolean> {
    if (market.oracleMode !== "PYTH") return false;
    const p = this.config.pyth;
    const feedHex = feedBytesToHex(market.pythFeed);
    const acctKey = market.oracle.toBase58();

    const current = await this.fetchPythPriceUpdate(market.oracle);
    const age = current ? now - current.publishTime : null;
    if (current && age !== null && age <= p.refreshAgeSecs) return false;

    if (!p.postEnabled) {
      this.log.debug(`pyth ${feedHex.slice(0, 10)}… age ${age ?? "n/a"}s; posting disabled (dry-run / --no-pyth-post)`);
      return false;
    }
    const last = this.pythLastPost.get(acctKey);
    if (last !== undefined && Date.now() - last < 5_000) return false;

    const { PythSolanaReceiver, getPriceFeedAccountForProgram } = await import("@pythnetwork/pyth-solana-receiver");
    const feedAccount = getPriceFeedAccountForProgram(p.shardId, feedHex, p.pushOracleProgramId);
    if (!feedAccount.equals(market.oracle)) {
      this.log.warn(
        `market oracle ${acctKey} is not the shard-${p.shardId} feed account ${feedAccount.toBase58()}; cannot refresh it`,
      );
      return false;
    }

    const { HermesClient } = await import("@pythnetwork/hermes-client");
    const hermes = new HermesClient(p.hermesUrl, p.hermesAccessToken ? { accessToken: p.hermesAccessToken } : {});
    let update: Awaited<ReturnType<typeof hermes.getLatestPriceUpdates>>;
    try {
      update = await hermes.getLatestPriceUpdates([feedHex], { encoding: "base64" });
    } catch (e) {
      if (/\b401\b|unauthori[sz]ed/i.test(String(e))) {
        throw new Error(
          p.hermesAccessToken
            ? "Hermes rejected the Pyth API key (401); check the --pyth-api-key-file contents"
            : "Hermes requires a Pyth API key since 2026-08-26 (401); pass --pyth-api-key-file <path> (free trial at https://docs.pyth.network/price-feeds/getting-started)",
        );
      }
      throw e;
    }
    const data = update.binary.data;
    if (data.length === 0) throw new Error(`Hermes returned no update for ${feedHex}`);

    const receiver = new PythSolanaReceiver({
      connection: this.connection,
      wallet: this.wallet as never,
      receiverProgramId: p.receiverProgramId,
      pushOracleProgramId: p.pushOracleProgramId,
      wormholeProgramId: p.wormholeProgramId,
    });
    const builder = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
    await builder.addUpdatePriceFeed(data, p.shardId);
    const txs = await builder.buildVersionedTransactions({
      computeUnitPriceMicroLamports: this.config.options.priorityFeeMicroLamports,
      tightComputeBudget: true,
    });
    this.pythLastPost.set(acctKey, Date.now());
    for (const { tx, signers } of txs) {
      tx.sign([this.keypair, ...signers]);
      const sig = await this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
      const bh = await this.connection.getLatestBlockhash("confirmed");
      const res = await confirmByPolling(this.connection, sig, bh.lastValidBlockHeight, "confirmed");
      if (res.value.err) throw new Error(`pyth update ${sig} failed: ${JSON.stringify(res.value.err)}`);
      this.log.info(`pyth ${feedHex.slice(0, 10)}… refreshed (was ${age ?? "missing"}s old): ${sig}`);
    }
    return true;
  }

  // ------------------------------------------------------------------ snapshot

  async loadSnapshot(address: PublicKey, marketAccount?: MarketAccount): Promise<MarketSnapshot | null> {
    // Market, clock and insurance fund do not depend on each other: one round trip, not three.
    const [market, chainTs, insurance] = await Promise.all([
      marketAccount ?? this.fetchMarket(address),
      this.chainTime(),
      this.fetchInsurance(address).catch((e) => {
        this.log.warn(`insurance fetch failed: ${(e as Error).message}`);
        return null;
      }),
    ]);
    if (!market) return null;

    const [currentWindow, adlCursor, oracle] = await Promise.all([
      market.currentWindowId > 0n
        ? this.fetchRiskWindow(market.currentRiskWindow).then((w) => (w ? { address: market.currentRiskWindow, account: w } : null))
        : Promise.resolve(null),
      market.adlInProgress
        ? this.fetchAdlCursor(market.activeAdlCursor).then((c) => (c ? { address: market.activeAdlCursor, account: c } : null))
        : Promise.resolve(null),
      this.readOracle(market, chainTs).catch((e) => {
        this.log.warn(`oracle read failed: ${(e as Error).message}`);
        return null;
      }),
    ]);

    let pmMarket: Fetched<PmMarketAccount> | null = null;
    let impliedProb: bigint | null = null;
    if (currentWindow) {
      const pm = await this.fetchPmMarket(currentWindow.account.pmMarket).catch(() => null);
      if (pm) {
        pmMarket = { address: currentWindow.account.pmMarket, account: pm };
        impliedProb = this.impliedYesProbability(pm);
      }
    }
    return { address, symbol: market.symbol, market, insurance, currentWindow, pmMarket, impliedProb, adlCursor, oracle, chainTs };
  }

  // ------------------------------------------------------------------ instruction builders

  private methods(): Record<string, ((...args: unknown[]) => MethodBuilderLike) | undefined> {
    return this.program.methods as unknown as Record<string, ((...args: unknown[]) => MethodBuilderLike) | undefined>;
  }

  private async build(
    name: string,
    args: unknown[],
    accounts: Record<string, PublicKey | null>,
    remaining: AccountMeta[] = [],
  ): Promise<TransactionInstruction> {
    const fn = this.methods()[name];
    if (!fn) throw new Error(`Astraea IDL has no instruction ${name}`);
    return fn(...args)
      .accountsStrict(accounts)
      .remainingAccounts(remaining)
      .instruction();
  }

  /** liquidate(position): permissionless; creates the AdlCursor for next_adl_event_id on shortfall. */
  liquidateIx(marketAddr: PublicKey, market: MarketAccount, position: PublicKey): Promise<TransactionInstruction> {
    return this.build("liquidate", [], {
      liquidator: this.payer,
      market: marketAddr,
      position,
      insuranceFund: this.pdas.insurance(marketAddr),
      adlCursor: this.pdas.adlCursor(marketAddr, market.nextAdlEventId),
      oracle: market.oracle,
      systemProgram: SystemProgram.programId,
    });
  }

  /** adl_step with candidate Position accounts (writable) in deterministic rank order. */
  adlStepIx(marketAddr: PublicKey, cursor: PublicKey, candidates: PublicKey[]): Promise<TransactionInstruction> {
    if (candidates.length > this.config.constants.adlBatch) {
      throw new Error(`adl_step batch ${candidates.length} > ADL_BATCH ${this.config.constants.adlBatch}`);
    }
    return this.build(
      "adlStep",
      [],
      {
        caller: this.payer,
        market: marketAddr,
        adlCursor: cursor,
        adlRanking: this.pdas.adlRanking(cursor),
        systemProgram: SystemProgram.programId,
      },
      candidates.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    );
  }

  /** open_risk_window(pm_market_id) for window current_window_id + 1. */
  openRiskWindowIx(marketAddr: PublicKey, market: MarketAccount, pmMarketId: bigint): Promise<TransactionInstruction> {
    const pmAuthority = this.pdas.pmAuthority();
    const pm = this.pmPdas(pmMarketId);
    return this.build("openRiskWindow", [new BN(pmMarketId.toString())], {
      caller: this.payer,
      market: marketAddr,
      previousWindow: market.currentWindowId > 0n ? market.currentRiskWindow : null,
      riskWindow: this.pdas.window(marketAddr, market.currentWindowId + 1n),
      pmAuthority,
      pmPool: market.pmPool,
      collateralMint: market.collateralMint,
      pmMarket: pm.market,
      pmYesMint: pm.yesMint,
      pmNoMint: pm.noMint,
      pmVault: pm.vault,
      pmPoolYes: pm.poolYes,
      pmPoolNo: pm.poolNo,
      pmYesMetadata: pm.yesMetadata,
      pmNoMetadata: pm.noMetadata,
      pmLpPosition: pmLpPosition(this.config.pmAmmProgramId, pm.market, pmAuthority),
      pmAuthorityYes: ata(pm.yesMint, pmAuthority),
      pmAuthorityNo: ata(pm.noMint, pmAuthority),
      pmAmmProgram: this.config.pmAmmProgramId,
      tokenMetadataProgram: this.config.tokenMetadataProgramId,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    });
  }

  /** resolve_risk_window: outcome derived on-chain from adl_count; no argument picks it. */
  resolveRiskWindowIx(marketAddr: PublicKey, window: Fetched<RiskWindowAccount>): Promise<TransactionInstruction> {
    return this.build("resolveRiskWindow", [], {
      caller: this.payer,
      market: marketAddr,
      riskWindow: window.address,
      pmAuthority: this.pdas.pmAuthority(),
      pmMarket: window.account.pmMarket,
      pmAmmProgram: this.config.pmAmmProgramId,
    });
  }

  sampleTwapIx(marketAddr: PublicKey, window: Fetched<RiskWindowAccount>): Promise<TransactionInstruction> {
    return this.build("sampleTwap", [], {
      caller: this.payer,
      market: marketAddr,
      riskWindow: window.address,
      pmMarket: window.account.pmMarket,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
    });
  }

  updateRiskAddonIx(marketAddr: PublicKey, window: PublicKey): Promise<TransactionInstruction> {
    return this.build("updateRiskAddon", [], { caller: this.payer, market: marketAddr, riskWindow: window });
  }

  // ------------------------------------------------------------------ send / simulate

  /**
   * Send (or, with --dry-run, simulate) one transaction made of `ixs`. Never throws for program
   * errors: the outcome says whether it was sent, benign (already done / not due), transient, or failed.
   */
  async send(label: string, ixs: TransactionInstruction[], opts: SendOptions = {}): Promise<TxOutcome> {
    const cu = opts.computeUnits ?? this.config.options.computeUnits;
    const pre: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: cu })];
    if (this.config.options.priorityFeeMicroLamports > 0) {
      pre.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.config.options.priorityFeeMicroLamports }));
    }
    const commitment = opts.commitment ?? "confirmed";
    try {
      const bh = await this.connection.getLatestBlockhash(commitment);
      const msg = new TransactionMessage({
        payerKey: this.payer,
        recentBlockhash: bh.blockhash,
        instructions: [...pre, ...ixs],
      }).compileToV0Message();
      const tx = new VersionedTransaction(msg);
      tx.sign([this.keypair, ...(opts.signers ?? [])]);

      if (this.config.options.dryRun) {
        const sim = await this.connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment });
        const logs = sim.value.logs ?? [];
        if (sim.value.err) return this.classify(label, this.decodeError(sim.value.err, logs));
        this.log.info(`[dry-run] ${label}: simulation ok (${sim.value.unitsConsumed ?? "?"} CU)`);
        return { label, status: "simulated", logs, unitsConsumed: sim.value.unitsConsumed };
      }

      const signature = await this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: commitment, maxRetries: 3 });
      const res = await confirmByPolling(this.connection, signature, bh.lastValidBlockHeight, commitment);
      if (res.value.err) {
        const txInfo = await this.connection
          .getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
          .catch(() => null);
        const out = this.classify(label, this.decodeError(res.value.err, txInfo?.meta?.logMessages ?? []));
        return { ...out, signature };
      }
      this.log.info(`${label}: ${signature}`);
      return { label, status: "sent", signature };
    } catch (e) {
      return this.classify(label, this.decodeThrown(e));
    }
  }

  private classify(label: string, error: TxErrorInfo): TxOutcome {
    if (BENIGN_ERRORS.has(error.name)) {
      this.log.debug(`${label}: skipped (${error.name})`);
      return { label, status: "benign", error, logs: error.logs };
    }
    if (TRANSIENT_ERRORS.has(error.name)) {
      this.log.warn(`${label}: transient ${error.name}: ${error.message}`);
      return { label, status: "transient", error, logs: error.logs };
    }
    this.log.error(`${label}: failed ${error.name}${error.code !== undefined ? ` (${error.code})` : ""}: ${error.message}`);
    if (error.logs?.length) this.log.debug(`${label} logs`, error.logs.slice(-20));
    return { label, status: "failed", error, logs: error.logs };
  }

  /** Map a TransactionError + logs to a named error (Anchor log line first, then IDL codes). */
  decodeError(err: unknown, logs: string[]): TxErrorInfo {
    const fromLogs = parseAnchorErrorLog(logs);
    if (fromLogs) return { ...fromLogs, logs };
    if (logs.some((l) => /already in use/i.test(l))) {
      return { name: "AccountAlreadyInUse", message: "account already in use", logs };
    }
    const custom = extractCustomCode(err);
    if (custom !== undefined) {
      const failing = failingProgram(logs);
      const table = failing && failing === this.config.pmAmmProgramId.toBase58() ? this.pmErrorsByCode : this.errorsByCode;
      const def = table.get(custom) ?? (custom === 10000 ? { code: custom, name: "PriceTooOld", msg: "Pyth price too old" } : undefined);
      if (custom === 0 && failing === SystemProgram.programId.toBase58()) {
        return { name: "AccountAlreadyInUse", code: 0, message: "account already in use", logs };
      }
      return { name: def?.name ?? `Custom${custom}`, code: custom, message: def?.msg ?? JSON.stringify(err), logs };
    }
    return { name: typeof err === "string" ? err : "TransactionError", message: JSON.stringify(err), logs };
  }

  private decodeThrown(e: unknown): TxErrorInfo {
    const err = e as { message?: string; logs?: string[]; transactionLogs?: string[]; transactionError?: unknown };
    const logs = err.logs ?? err.transactionLogs ?? [];
    const message = err.message ?? String(e);
    if (logs.length > 0 || /custom program error/i.test(message)) {
      const hex = /custom program error: (0x[0-9a-f]+)/i.exec(message);
      const decoded = this.decodeError(hex?.[1] ? { InstructionError: [0, { Custom: Number.parseInt(hex[1], 16) }] } : message, logs);
      return { ...decoded, message: decoded.message || message };
    }
    if (/blockhash not found|block height exceeded/i.test(message)) return { name: "BlockhashNotFound", message };
    if (/timed? ?out|was not confirmed/i.test(message)) return { name: "Timeout", message };
    if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|429|503|socket/i.test(message)) return { name: "Network", message };
    return { name: "ClientError", message };
  }
}

// ====================================================================== pure helpers

/** conf * 1e4 <= price * maxConfBps, u128-style bigint math. */
export function confidenceOk(price: bigint, conf: bigint, maxConfBps: bigint): boolean {
  if (price <= 0n || conf < 0n) return false;
  return conf * 10_000n <= price * maxConfBps;
}

/** value * 10^(6 + exponent), floor; integer only. */
export function scaleTo1e6(value: bigint, exponent: number): bigint {
  const e = 6 + exponent;
  if (e >= 0) return value * 10n ** BigInt(e);
  return value / 10n ** BigInt(-e);
}

export function decodePriceUpdateV2(data: Buffer): PythPriceUpdate | null {
  if (data.length < 8 + 32 + 1 || !data.subarray(0, 8).equals(PYTH_PRICE_UPDATE_V2_DISC)) return null;
  let o = 8;
  const writeAuthority = new PublicKey(data.subarray(o, o + 32));
  o += 32;
  const tag = data.readUInt8(o);
  o += tag === 0 ? 2 : 1; // Partial { num_signatures: u8 } | Full
  if (data.length < o + 32 + 8 + 8 + 4 + 8 + 8 + 8 + 8 + 8) return null;
  const feedId = `0x${data.subarray(o, o + 32).toString("hex")}`;
  o += 32;
  const price = data.readBigInt64LE(o);
  o += 8;
  const conf = data.readBigUInt64LE(o);
  o += 8;
  const exponent = data.readInt32LE(o);
  o += 4;
  const publishTime = data.readBigInt64LE(o);
  o += 8;
  o += 8 + 8 + 8; // prev_publish_time, ema_price, ema_conf
  const postedSlot = data.readBigUInt64LE(o);
  return { writeAuthority, fullyVerified: tag === 1, feedId, price, conf, exponent, publishTime, postedSlot };
}

function parseAnchorErrorLog(logs: string[]): { name: string; code?: number; message: string } | null {
  for (const l of logs) {
    const m = /Error Code: (\w+)\. Error Number: (\d+)\. Error Message: (.*?)\.?$/.exec(l);
    if (m && m[1]) return { name: m[1], code: m[2] ? Number.parseInt(m[2], 10) : undefined, message: m[3] ?? m[1] };
  }
  return null;
}

function extractCustomCode(err: unknown): number | undefined {
  if (err && typeof err === "object" && "InstructionError" in err) {
    const ie = (err as { InstructionError: [number, unknown] }).InstructionError;
    const inner = ie[1];
    if (inner && typeof inner === "object" && "Custom" in inner) return Number((inner as { Custom: number }).Custom);
  }
  return undefined;
}

/** Program id of the innermost failing program (the first "Program X failed" line; outer callers log after it). */
function failingProgram(logs: string[]): string | undefined {
  for (const l of logs) {
    const m = /^Program (\w+) failed/.exec(l);
    if (m) return m[1];
  }
  return undefined;
}

// ------------------------------------------------------------------ public spot price (mock feeder)

/** "SOL-PERP" / "SOLDEMO-PERP" -> "SOL": leading letters of the symbol's first segment, max 5. */
export function spotBase(symbol: string): string {
  const m = /^([A-Z]{2,5})/.exec(symbol.toUpperCase());
  if (!m) throw new Error(`cannot derive a spot ticker from ${symbol}`);
  for (const base of ["BTC", "ETH", "SOL"]) if (m[1]!.startsWith(base)) return base;
  return m[1]!;
}

/** Exact decimal string -> 1e6 fixed point (truncates beyond 6 decimals; no floats). */
export function decimalTo1e6(s: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) throw new Error(`not a plain decimal: ${s}`);
  const frac = (m[2] ?? "").slice(0, 6).padEnd(6, "0");
  return BigInt(m[1]!) * 1_000_000n + BigInt(frac);
}

/**
 * Confirm by polling getSignatureStatuses instead of a websocket subscription. The free public
 * RPC rejects websocket connections under load (429), and web3.js then waits for the blockhash
 * to expire (~60-90 s) before it reports anything: long enough for every mock price to go stale.
 * Throws (expired) once the block height passes lastValidBlockHeight.
 */
export async function confirmByPolling(
  connection: Connection,
  signature: string,
  lastValidBlockHeight: number,
  commitment: Commitment = "confirmed",
  everyMs = 1_500,
): Promise<{ value: { err: TransactionError | null } }> {
  const want = commitment === "finalized" || commitment === "max" || commitment === "root" ? 2 : commitment === "processed" || commitment === "recent" || commitment === "single" ? 0 : 1;
  const rank: Record<string, number> = { processed: 0, confirmed: 1, finalized: 2 };
  for (let i = 0; ; i++) {
    const st = (await connection.getSignatureStatuses([signature])).value[0];
    if (st) {
      if (st.err) return { value: { err: st.err } };
      if ((rank[st.confirmationStatus ?? "processed"] ?? 0) >= want) return { value: { err: null } };
    }
    // Expiry costs one more request: check it every few polls only.
    if (i % 4 === 3 && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      throw new Error(`transaction ${signature} expired before confirmation (block height exceeded)`);
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export type SpotSource = "coinbase" | "kraken";

/** Public sources per base asset, primary first; the second (if any) is the cross-check. */
export const DEFAULT_SPOT_SOURCES: readonly SpotSource[] = ["coinbase", "kraken"];
/**
 * Assets where a default source is wrong. Coinbase's JUP-USD is a delisted, unrelated token
 * (quotes ~0.0001 while Jupiter trades ~0.2), so JUP reads Kraken only.
 */
export const SPOT_SOURCES: Readonly<Record<string, readonly SpotSource[]>> = { JUP: ["kraken"] };

/** Max disagreement between the two public sources before a price is refused (bps). */
export const SPOT_MAX_DIVERGENCE_BPS = 500n;

async function coinbaseSpot(base: string): Promise<bigint> {
  const res = await fetch(`https://api.coinbase.com/v2/prices/${base}-USD/spot`, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`coinbase spot ${base}-USD: HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { amount?: unknown } };
  const amount = body.data?.amount;
  if (typeof amount !== "string") throw new Error(`coinbase spot ${base}-USD: no amount`);
  return decimalTo1e6(amount);
}

async function krakenSpot(base: string): Promise<bigint> {
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${base}USD`, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`kraken ${base}USD: HTTP ${res.status}`);
  const body = (await res.json()) as { error?: unknown[]; result?: Record<string, { c?: unknown[] }> };
  if (Array.isArray(body.error) && body.error.length > 0) throw new Error(`kraken ${base}USD: ${String(body.error[0])}`);
  const last = Object.values(body.result ?? {})[0]?.c?.[0];
  if (typeof last !== "string") throw new Error(`kraken ${base}USD: no last trade price`);
  return decimalTo1e6(last);
}

const SPOT_FETCH: Record<SpotSource, (base: string) => Promise<bigint>> = { coinbase: coinbaseSpot, kraken: krakenSpot };

/**
 * Public spot price (no key, free) for the market's base asset, 1e6. Reads the primary source of
 * SPOT_SOURCES (default Coinbase) and cross-checks the second (default Kraken): when both answer
 * and differ by more than SPOT_MAX_DIVERGENCE_BPS the price is refused, so a wrong or stale
 * listing can never be published as a mark price. If only the primary answers, its price is used.
 */
export async function fetchSpotPrice1e6(symbol: string): Promise<bigint> {
  const base = spotBase(symbol);
  const [primary, secondary] = SPOT_SOURCES[base] ?? DEFAULT_SPOT_SOURCES;
  if (!primary) throw new Error(`no spot source for ${base}`);
  const [a, b] = await Promise.allSettled([SPOT_FETCH[primary](base), secondary ? SPOT_FETCH[secondary](base) : Promise.reject(new Error("none"))]);
  if (a.status === "rejected") throw a.reason instanceof Error ? a.reason : new Error(String(a.reason));
  const p = a.value;
  if (p <= 0n) throw new Error(`${primary} spot ${base}: non-positive price`);
  if (secondary && b.status === "fulfilled" && b.value > 0n) {
    const diff = p > b.value ? p - b.value : b.value - p;
    if (diff * 10_000n > SPOT_MAX_DIVERGENCE_BPS * p) {
      throw new Error(`${base}: ${primary} ${p} vs ${secondary} ${b.value} (1e6) differ by more than ${SPOT_MAX_DIVERGENCE_BPS / 100n}%; price not published`);
    }
  }
  return p;
}
