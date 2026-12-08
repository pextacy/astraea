/**
 * Helpers shared by the devnet setup scripts (create-usdc, faucet, init-markets).
 * Builds on scripts/lib/common.ts. No env files and no keys in the repo: the wallet always comes
 * from --keypair at runtime; only public addresses are ever written to config/devnet.json.
 *
 * Amounts are integers only (bigint). Decimal CLI input such as "1000.5" is parsed exactly by
 * string manipulation (no floats) into 1e6 base units.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import * as anchor from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { REPO_ROOT, loadAstraeaIdl, type DevnetConfig } from "./lib/common.js";

// ------------------------------------------------------------------ constants

/** Test USDC decimals (pm-AMM requires 6; Astraea COLLATERAL_DECIMALS). */
export const USDC_DECIMALS = 6;
/** 1e6: price / quote scale. */
export const QUOTE_SCALE = 1_000_000n;
export const LAMPORTS_PER_SOL_BIG = 1_000_000_000n;

/** Config key under which create-usdc stores the test USDC mint. */
export const TEST_USDC_MINT_KEY = "testUsdcMint";

/** Solana mainnet-beta genesis hash. The setup scripts refuse to run against it. */
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Seeds (mirror programs/astraea/src/constants.rs). */
export const SEEDS = {
  market: "market",
  insurance: "insurance",
  vault: "vault",
  window: "window",
  mockOracle: "mock_oracle",
  pmAuthority: "pm_authority",
  pmPool: "pm_pool",
} as const;

export const TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/** Max symbol length (MAX_SYMBOL_LEN in constants.rs). */
export const MAX_SYMBOL_LEN = 16;

// ------------------------------------------------------------------ integer amount parsing

/**
 * Parse a non-negative decimal string into base units with `decimals` fractional digits.
 * Exact: "1.5" with 6 decimals -> 1_500_000n. Rejects signs, exponents and excess precision.
 */
export function parseUnits(input: string, decimals: number, label = "amount"): bigint {
  const s = input.trim().replace(/_/g, "");
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`invalid ${label} "${input}": expected a non-negative decimal like 1000 or 0.25`);
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  if (frac.length > decimals) {
    throw new Error(`invalid ${label} "${input}": at most ${decimals} decimal places`);
  }
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** Format base units as a decimal string (display only). */
export function formatUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

export const parseUsdc = (s: string, label = "USDC amount"): bigint => parseUnits(s, USDC_DECIMALS, label);
export const formatUsdc = (v: bigint): string => formatUnits(v, USDC_DECIMALS);
export const parseSol = (s: string, label = "SOL amount"): bigint => parseUnits(s, 9, label);
export const formatSol = (v: bigint): string => formatUnits(v, 9);

const U64_MAX = (1n << 64n) - 1n;
const U16_MAX = 65_535n;

export function assertU64(v: bigint, label: string): bigint {
  if (v < 0n || v > U64_MAX) throw new Error(`${label} out of u64 range: ${v}`);
  return v;
}

/** Parse an integer CLI value in [0, 65535]. */
export function parseU16(input: string, label: string): number {
  if (!/^\d+$/.test(input.trim())) throw new Error(`invalid ${label} "${input}": expected an integer`);
  const v = BigInt(input.trim());
  if (v > U16_MAX) throw new Error(`${label} out of u16 range: ${input}`);
  return Number(v);
}

/**
 * bn.js constructor. Under tsx/Node ESM, @coral-xyz/anchor loads as CommonJS and its `BN`
 * re-export is not detected as a named export, so fall back to the CJS default object.
 */
const BNCtor: typeof anchor.BN =
  (anchor as { BN?: typeof anchor.BN }).BN ?? (anchor as unknown as { default: { BN: typeof anchor.BN } }).default.BN;

export function toBN(v: bigint): anchor.BN {
  return new BNCtor(v.toString());
}

export function u64Le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(assertU64(v, "u64 seed"));
  return b;
}

/** A hard-to-predict pm-AMM market id (pm-AMM market ids share one global namespace). Never 0. */
export function randomU64NonZero(): bigint {
  for (;;) {
    const v = randomBytes(8).readBigUInt64LE();
    if (v !== 0n) return v;
  }
}

// ------------------------------------------------------------------ config

/** Path of the config file the scripts read and update (honours --config). */
export function configPathFrom(values: Record<string, unknown>): string {
  return typeof values.config === "string" ? resolve(values.config) : resolve(REPO_ROOT, "config/devnet.json");
}

/**
 * Set a top-level string key in the config JSON (public data only, e.g. a mint address).
 * Edits the text in place so the rest of the file keeps its formatting; falls back to a full
 * rewrite if the file layout is unexpected. The write is atomic (temp file + rename) and the
 * result is re-parsed and checked before it replaces the original.
 */
export function setConfigString(path: string, key: string, value: string): void {
  if (!/^[A-Za-z0-9_]+$/.test(key)) throw new Error(`unsupported config key ${key}`);
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(value)) throw new Error(`refusing to write non-base58 value for ${key}`);
  const text = readFileSync(path, "utf8");
  const parsed = JSON.parse(text) as Record<string, unknown>;

  let next: string | null = null;
  const existing = new RegExp(`^(\\s*"${key}"\\s*:\\s*)"[^"\\n]*"`, "m");
  if (typeof parsed[key] === "string" && existing.test(text)) {
    next = text.replace(existing, `$1"${value}"`);
  } else if (!(key in parsed)) {
    // Insert right after the opening brace so we never have to fix up a trailing comma.
    const open = /^\{\s*\n(\s*)/.exec(text);
    if (open) {
      const indent = open[1] ?? "  ";
      next = text.replace(/^\{\s*\n/, `{\n${indent}"${key}": "${value}",\n`);
    }
  }
  if (next !== null) {
    try {
      const check = JSON.parse(next) as Record<string, unknown>;
      const expected = { ...parsed, [key]: value };
      if (JSON.stringify(sortKeys(check)) !== JSON.stringify(sortKeys(expected))) next = null;
    } catch {
      next = null;
    }
  }
  if (next === null) next = JSON.stringify({ ...parsed, [key]: value }, null, 2) + "\n";

  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, next, "utf8");
  renameSync(tmp, path);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/** The test USDC mint from config (or an explicit override). */
export function testUsdcMint(config: DevnetConfig, override?: unknown): PublicKey {
  const raw = typeof override === "string" ? override : config[TEST_USDC_MINT_KEY];
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`no "${TEST_USDC_MINT_KEY}" in config; run: pnpm create-usdc --keypair <path>`);
  }
  return parsePubkey(raw, "test USDC mint");
}

export function parsePubkey(s: string, label: string): PublicKey {
  try {
    return new PublicKey(s.trim());
  } catch {
    throw new Error(`invalid ${label} public key: ${s}`);
  }
}

/** config.pyth: `<base>UsdFeedId` / `<base>UsdPriceAccount` per asset (solUsdFeedId, ethUsdFeedId, ...). */
type PythConfig = Record<string, unknown>;

export interface CatalogMarket {
  symbol: string;
  name: string;
  rule: "QUEUE" | "PRO_RATA_RISK";
  /** Spot price in USD used for MOCK markets (demo only). */
  mockPrice: string;
}

/** config "marketCatalog": every market the venue lists, in display order. */
export function marketCatalog(config: DevnetConfig): CatalogMarket[] {
  const v = (config as Record<string, unknown>).marketCatalog;
  if (!Array.isArray(v)) return [];
  return v.filter(
    (m): m is CatalogMarket =>
      !!m && typeof m === "object" && typeof (m as CatalogMarket).symbol === "string" && typeof (m as CatalogMarket).mockPrice === "string",
  );
}

/** Pyth feed id + shard-0 price account for a market symbol, from config.pyth. */
export function pythFeedFor(config: DevnetConfig, symbol: string): { feedId: Buffer; account: PublicKey; feedHex: string } {
  const pyth = (config.pyth ?? {}) as PythConfig;
  const base = (symbol.toUpperCase().split("-")[0] ?? "").toLowerCase();
  const feed = pyth[`${base}UsdFeedId`];
  const account = pyth[`${base}UsdPriceAccount`];
  if (typeof feed !== "string" || typeof account !== "string") {
    const have = Object.keys(pyth).filter((k) => k.endsWith("UsdFeedId")).map((k) => k.slice(0, -"UsdFeedId".length).toUpperCase());
    throw new Error(`no Pyth feed configured for ${symbol} (config.pyth has ${have.join(", ")})`);
  }
  return { feedId: feedIdFromHex(feed), account: parsePubkey(account, `${symbol} Pyth price account`), feedHex: feed };
}

export function feedIdFromHex(hex: string): Buffer {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error(`invalid Pyth feed id ${hex}`);
  return Buffer.from(h, "hex");
}

// ------------------------------------------------------------------ cluster safety

/** Refuse to run against mainnet-beta (devnet / localnet only). */
/** BPF upgradeable loader (owner of every upgradeable program's ProgramData account). */
export const BPF_LOADER_UPGRADEABLE_ID = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

/** ProgramData PDA of an upgradeable program ([program_id] under the upgradeable loader). */
export function programDataAddress(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_LOADER_UPGRADEABLE_ID)[0];
}

/**
 * `init_market` is admin-only: the signer must be the Astraea program's upgrade authority.
 * Fail early with a clear message instead of an on-chain Unauthorized / AccountNotInitialized.
 * ProgramData layout: u32 tag (3) | u64 slot | Option<Pubkey> upgrade authority.
 */
export async function assertUpgradeAuthority(conn: Connection, programId: PublicKey, authority: PublicKey): Promise<PublicKey> {
  const programData = programDataAddress(programId);
  const info = await conn.getAccountInfo(programData, "confirmed");
  if (!info || !info.owner.equals(BPF_LOADER_UPGRADEABLE_ID) || info.data.length < 13 || info.data.readUInt32LE(0) !== 3) {
    throw new Error(
      `program ${programId.toBase58()} has no ProgramData account: deploy it upgradeable ` +
        `(anchor deploy, or Anchor.toml [test] upgradeable = true for localnet); init_market is admin-only`,
    );
  }
  const has = info.data.readUInt8(12) === 1;
  const current = has ? new PublicKey(info.data.subarray(13, 45)) : null;
  if (!current || !current.equals(authority)) {
    throw new Error(
      `init_market is admin-only: ${authority.toBase58()} is not the upgrade authority ` +
        `(${current ? current.toBase58() : "none, program is immutable"}) of ${programId.toBase58()}`,
    );
  }
  return programData;
}

export async function assertNotMainnet(conn: Connection): Promise<string> {
  const genesis = await conn.getGenesisHash();
  if (genesis === MAINNET_GENESIS_HASH) {
    throw new Error("refusing to run against mainnet-beta; use a devnet or localnet --rpc");
  }
  return genesis;
}

export function explorerTx(sig: string, config: DevnetConfig, rpcUrl: string): string {
  return `https://explorer.solana.com/tx/${sig}${clusterQuery(config, rpcUrl)}`;
}

export function explorerAddress(addr: PublicKey, config: DevnetConfig, rpcUrl: string): string {
  return `https://explorer.solana.com/address/${addr.toBase58()}${clusterQuery(config, rpcUrl)}`;
}

function clusterQuery(config: DevnetConfig, rpcUrl: string): string {
  if (/127\.0\.0\.1|localhost/.test(rpcUrl)) return `?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}`;
  return `?cluster=${config.cluster || "devnet"}`;
}

// ------------------------------------------------------------------ transactions

/** Send instructions in one transaction (optionally with a compute-unit limit) and confirm. */
export async function sendIxs(
  conn: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  opts: { cuLimit?: number; signers?: Keypair[]; label?: string } = {},
): Promise<string> {
  const tx = new Transaction();
  if (opts.cuLimit) tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: opts.cuLimit }));
  tx.add(...ixs);
  try {
    return await sendAndConfirmTransaction(conn, tx, [payer, ...(opts.signers ?? [])], { commitment: "confirmed" });
  } catch (e) {
    const logs = (e as { logs?: string[] }).logs;
    if (logs?.length) console.error(`${opts.label ?? "transaction"} logs:\n  ${logs.join("\n  ")}`);
    throw e;
  }
}

// ------------------------------------------------------------------ Astraea program

export function astraeaProgram(conn: Connection, payer: Keypair): anchor.Program {
  const idl = loadAstraeaIdl() as anchor.Idl;
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(payer), { commitment: "confirmed" });
  return new anchor.Program(idl, provider);
}

const enc = (s: string): Buffer => Buffer.from(s, "utf8");

export interface AstraeaMarketPdas {
  market: PublicKey;
  insuranceFund: PublicKey;
  vault: PublicKey;
  pmAuthority: PublicKey;
  pmPool: PublicKey;
  mockOracle: PublicKey;
}

export function astraeaPdas(programId: PublicKey, symbol: string): AstraeaMarketPdas {
  const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  const market = pda([enc(SEEDS.market), enc(symbol)]);
  return {
    market,
    insuranceFund: pda([enc(SEEDS.insurance), market.toBuffer()]),
    vault: pda([enc(SEEDS.vault), market.toBuffer()]),
    pmAuthority: pda([enc(SEEDS.pmAuthority)]),
    pmPool: pda([enc(SEEDS.pmPool), market.toBuffer()]),
    mockOracle: pda([enc(SEEDS.mockOracle), market.toBuffer()]),
  };
}

export function riskWindowPda(programId: PublicKey, market: PublicKey, windowId: bigint): PublicKey {
  return PublicKey.findProgramAddressSync([enc(SEEDS.window), market.toBuffer(), u64Le(windowId)], programId)[0];
}

/** Subset of the on-chain Astraea Market used by the scripts. */
export interface AstraeaMarketView {
  authority: PublicKey;
  symbol: string;
  collateralMint: PublicKey;
  oracleMode: "Pyth" | "Mock";
  oracle: PublicKey;
  adlRule: "Queue" | "ProRataRisk";
  currentWindowId: bigint;
  currentRiskWindow: PublicKey;
  pmPool: PublicKey;
}

/** Name of the Astraea Market account in the (camel-cased) IDL; the IDL also carries pm-AMM's Market type. */
function marketAccountName(program: anchor.Program): string {
  const names = (program.idl.accounts ?? []).map((a) => a.name);
  const name =
    names.find((n) => /(^|::)state::market$/i.test(n)) ?? names.find((n) => n.toLowerCase() === "market");
  if (!name) throw new Error(`Astraea Market account not found in IDL (accounts: ${names.join(", ")})`);
  return name;
}

function enumVariant(v: unknown): string {
  if (v && typeof v === "object") {
    const k = Object.keys(v as object)[0] ?? "";
    return k.charAt(0).toUpperCase() + k.slice(1);
  }
  return String(v);
}

function bnToBig(v: unknown): bigint {
  if (BNCtor.isBN(v)) return BigInt((v as anchor.BN).toString());
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(v);
  throw new Error(`expected integer, got ${String(v)}`);
}

/** Start an instruction builder by IDL name (the IDL is loaded untyped at runtime). */
export function method(program: anchor.Program, name: string, ...args: unknown[]) {
  const fn = program.methods[name];
  if (!fn) throw new Error(`Astraea IDL has no instruction ${name}; rebuild with anchor build`);
  return fn(...args);
}

/** Fetch and decode the Astraea Market at `address`, or null if it does not exist. */
export async function fetchAstraeaMarket(program: anchor.Program, address: PublicKey): Promise<AstraeaMarketView | null> {
  const info = await program.provider.connection.getAccountInfo(address, "confirmed");
  if (!info) return null;
  if (!info.owner.equals(program.programId)) {
    throw new Error(`${address.toBase58()} exists but is owned by ${info.owner.toBase58()}, not Astraea`);
  }
  const m = program.coder.accounts.decode(marketAccountName(program), info.data) as Record<string, unknown>;
  return {
    authority: m.authority as PublicKey,
    symbol: m.symbol as string,
    collateralMint: m.collateralMint as PublicKey,
    oracleMode: enumVariant(m.oracleMode) as AstraeaMarketView["oracleMode"],
    oracle: m.oracle as PublicKey,
    adlRule: enumVariant(m.adlRule) as AstraeaMarketView["adlRule"],
    currentWindowId: bnToBig(m.currentWindowId),
    currentRiskWindow: m.currentRiskWindow as PublicKey,
    pmPool: m.pmPool as PublicKey,
  };
}

// ------------------------------------------------------------------ pm-AMM PDAs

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

/** pm-AMM account PDAs for a market id (seeds per config.pmAmm.seeds). */
export function pmAmmPdas(pmProgramId: PublicKey, pmMarketId: bigint): PmAmmPdas {
  const pda = (seeds: Buffer[], prog = pmProgramId) => PublicKey.findProgramAddressSync(seeds, prog)[0];
  const market = pda([enc("market"), u64Le(pmMarketId)]);
  const yesMint = pda([enc("yes_mint"), market.toBuffer()]);
  const noMint = pda([enc("no_mint"), market.toBuffer()]);
  const meta = (mint: PublicKey) =>
    pda([enc("metadata"), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], TOKEN_METADATA_PROGRAM_ID);
  return {
    market,
    yesMint,
    noMint,
    vault: pda([enc("vault"), market.toBuffer()]),
    poolYes: pda([enc("pool_yes"), market.toBuffer()]),
    poolNo: pda([enc("pool_no"), market.toBuffer()]),
    yesMetadata: meta(yesMint),
    noMetadata: meta(noMint),
  };
}

export function pmLpPosition(pmProgramId: PublicKey, pmMarket: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([enc("lp"), pmMarket.toBuffer(), owner.toBuffer()], pmProgramId)[0];
}

/** ATA of a (possibly off-curve PDA) owner. */
export function ata(mint: PublicKey, owner: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}
