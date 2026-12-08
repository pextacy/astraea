/**
 * Keeper configuration: non-secret JSON from config/*.json plus CLI flags. No env files.
 * The only secret is the wallet, read at runtime from the `--keypair <path>` file (never in the repo).
 *
 * Flags:
 *   --keypair <path>          (required) Solana CLI keypair JSON (64-byte array)
 *   --config <path>           config JSON (default <repo>/config/devnet.json)
 *   --rpc <url>               RPC endpoint (default config.rpcUrl)
 *   --market <SYMBOL>         restrict to these market symbols (repeatable); default: every Astraea market found
 *   --once                    run a single tick and exit (exit code 1 if the tick failed)
 *   --dry-run                 simulate every transaction instead of sending it; never posts Pyth updates
 *   --interval <ms>           delay between ticks (default 5000)
 *   --idl <path>              Astraea IDL (default <repo>/target/idl/astraea.json)
 *   --program-id <base58>     override the Astraea program id (default config.astraeaProgramId or IDL address)
 *   --hermes <url>            Hermes endpoint (default config.pyth.hermesUrl)
 *   --pyth-api-key-file <p>   file holding the Pyth API key (Hermes needs one since 2026-08-26); read at
 *                             runtime, kept in memory only, never logged or written anywhere
 *   --mock-feed coinbase|off  default coinbase: keep MOCK markets whose oracle authority is the keeper
 *                             fresh with the free public spot price (Coinbase, Kraken for JUP, cross-checked);
 *                             off = never touch mock prices. Markets with another authority are never fed.
 *   --no-pyth-post            never post Pyth updates (rely on someone else keeping the feed fresh)
 *   --priority-fee <microLamports>  compute-unit price for keeper transactions (default 0)
 *   --compute-units <n>       compute-unit limit for keeper transactions (default 400000)
 *   --verbose                 debug logging
 *   --log-json                one JSON object per log line (for log shippers)
 *   --health-port <port>      serve GET /health (JSON) and GET /metrics (Prometheus text) on 127.0.0.1
 *   --alert-webhook <url>     POST a JSON alert on failing ticks, low SOL and newly opened ADL events
 *   --min-sol <sol>           warn (and alert) when the keeper wallet holds less (default 0.1)
 *   --max-failures <n>        exit with code 3 after n consecutive failed ticks, for a supervisor to
 *                             restart the keeper (default 0 = never)
 *   --duties <list>           comma list of duties to run: liquidator,adl,windows,twap (default all);
 *                             the oracle refresh always runs
 *   --status-file <path>      after every tick, atomically rewrite this JSON status file (tmp + rename)
 *   --jitter <ms>             add a random 0..ms delay between ticks (spreads several keepers apart)
 *   --alert-cooldown <secs>   do not re-send (or re-log) the same alert within this many seconds (default 300)
 *   --tick-warn-ms <ms>       warn and count a slow tick when one takes longer (default 0 = off)
 *   --print-config            print the resolved configuration as JSON (no secrets) and exit; sends nothing
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Keypair, PublicKey } from "@solana/web3.js";

/** Repository root (apps/keeper/src -> ../../..). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export const DEFAULT_CONFIG_PATH = resolve(REPO_ROOT, "config/devnet.json");
export const DEFAULT_IDL_PATH = resolve(REPO_ROOT, "target/idl/astraea.json");
export const DEFAULT_PM_AMM_IDL_PATH = resolve(REPO_ROOT, "idls/pm_amm.json");

// ------------------------------------------------------------------ raw config file shape

export interface RawPythConfig {
  receiverProgramId?: string;
  pushOracleProgramId?: string;
  wormholeReceiverProgramId?: string;
  hermesUrl?: string;
  priceFeedAccountShard?: number;
  [key: string]: unknown;
}

export interface RawConfigFile {
  cluster?: string;
  rpcUrl?: string;
  pmAmmProgramId?: string;
  astraeaProgramId?: string;
  pmAmm?: { idlPath?: string; tokenMetadataProgramId?: string; [key: string]: unknown };
  pyth?: RawPythConfig;
  constants?: Record<string, number>;
  keeper?: { markets?: string[]; intervalMs?: number; [key: string]: unknown };
  [key: string]: unknown;
}

// ------------------------------------------------------------------ resolved config

/** Protocol constants the keeper uses for scheduling (all integers; mirrors constants.rs). */
export interface KeeperConstants {
  maxPriceAgeSecs: bigint;
  maxConfBps: bigint;
  addonStepSecs: bigint;
  minSampleIntervalSecs: bigint;
  twapWindowSecs: bigint;
  riskWindowSecs: bigint;
  adlBatch: number;
}

export interface PythSettings {
  receiverProgramId: PublicKey;
  pushOracleProgramId: PublicKey;
  wormholeProgramId: PublicKey;
  hermesUrl: string;
  /** Pyth API key (Hermes bearer token) read from --pyth-api-key-file; in memory only. */
  hermesAccessToken?: string;
  shardId: number;
  /** Feed id hex (0x-prefixed, lowercase) -> known shard price-feed account, from config. */
  knownFeedAccounts: Map<string, PublicKey>;
  /** Post a fresh update when the on-chain publish_time is older than this (seconds). */
  refreshAgeSecs: bigint;
  /** False when --no-pyth-post or --dry-run. */
  postEnabled: boolean;
}

export interface KeeperOptions {
  keypairPath: string;
  configPath: string;
  rpcUrl?: string;
  /** Empty = every market of the program. */
  markets: string[];
  once: boolean;
  dryRun: boolean;
  intervalMs: number;
  idlPath: string;
  programId?: string;
  hermesUrl?: string;
  pythApiKeyFile?: string;
  /** Mock-oracle feeder source; "coinbase" by default, undefined (--mock-feed off) = never touch mock prices. */
  mockFeed?: "coinbase";
  pythPost: boolean;
  priorityFeeMicroLamports: number;
  computeUnits: number;
  verbose: boolean;
  logJson: boolean;
  /** Port for /health and /metrics on 127.0.0.1; undefined = no HTTP server. */
  healthPort?: number;
  /** URL that receives alert POSTs; undefined = alerts are only logged. */
  alertWebhook?: string;
  /** Low-balance threshold for the keeper wallet, lamports. */
  minSolLamports: bigint;
  /** Consecutive failed ticks before exiting with code 3; 0 = never exit. */
  maxFailures: number;
  /** Duties to run (subset of KEEPER_DUTIES); all of them by default. */
  duties: KeeperDutyName[];
  /** JSON status file rewritten after every tick; undefined = none. */
  statusFile?: string;
  /** Random extra delay 0..jitterMs between ticks. */
  jitterMs: number;
  /** Same alert kind is not re-sent within this many ms. */
  alertCooldownMs: number;
  /** Ticks slower than this are warned about and counted; 0 = off. */
  tickWarnMs: number;
  /** Print the resolved config and exit. */
  printConfig: boolean;
}

/** Duty names, in the order the keeper runs them each tick. */
export const KEEPER_DUTIES = ["liquidator", "adl", "windows", "twap"] as const;
export type KeeperDutyName = (typeof KEEPER_DUTIES)[number];

/** Parse `--duties a,b` into a validated, de-duplicated list in run order. */
export function parseDuties(v: string | undefined): KeeperDutyName[] {
  if (v === undefined) return [...KEEPER_DUTIES];
  const names = v.split(",").map((x) => x.trim().toLowerCase()).filter((x) => x.length > 0);
  if (names.length === 0) throw new ConfigError("--duties needs at least one of " + KEEPER_DUTIES.join(","));
  for (const n of names) {
    if (!(KEEPER_DUTIES as readonly string[]).includes(n)) {
      throw new ConfigError(`unknown duty "${n}" in --duties; valid: ${KEEPER_DUTIES.join(",")}`);
    }
  }
  return KEEPER_DUTIES.filter((d) => names.includes(d));
}

export interface KeeperConfig {
  options: KeeperOptions;
  cluster: string;
  rpcUrl: string;
  /** Astraea program id; undefined = take it from the IDL's `address`. */
  programId?: PublicKey;
  pmAmmProgramId: PublicKey;
  tokenMetadataProgramId: PublicKey;
  idlPath: string;
  pmAmmIdlPath: string;
  markets: string[];
  intervalMs: number;
  constants: KeeperConstants;
  pyth: PythSettings;
  raw: RawConfigFile;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ------------------------------------------------------------------ helpers

export function loadJson<T = unknown>(path: string): T {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read ${path}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new ConfigError(`invalid JSON in ${path}: ${(e as Error).message}`);
  }
}

/** Resolve a path from the config file relative to the repo root (config paths are repo-relative). */
export function repoPath(p: string): string {
  return isAbsolute(p) ? p : resolve(REPO_ROOT, p);
}

function parseIntFlag(name: string, raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`--${name} must be a non-negative integer, got "${raw}"`);
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < min) throw new ConfigError(`--${name} must be >= ${min}, got "${raw}"`);
  return n;
}

function pubkey(label: string, value: string | undefined, fallback?: string): PublicKey {
  const v = value ?? fallback;
  if (!v) throw new ConfigError(`missing ${label}`);
  try {
    return new PublicKey(v);
  } catch {
    throw new ConfigError(`invalid public key for ${label}: "${v}"`);
  }
}

function intConst(c: Record<string, number> | undefined, key: string, fallback: number): number {
  const v = c?.[key];
  if (v === undefined) return fallback;
  if (!Number.isSafeInteger(v) || v < 0) throw new ConfigError(`constants.${key} must be a non-negative integer`);
  return v;
}

// ------------------------------------------------------------------ CLI

export function parseKeeperArgs(argv: string[]): KeeperOptions {
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv.filter((a) => a !== "--"),
      options: {
        keypair: { type: "string" },
        config: { type: "string" },
        rpc: { type: "string" },
        market: { type: "string", multiple: true },
        once: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        interval: { type: "string" },
        idl: { type: "string" },
        "program-id": { type: "string" },
        hermes: { type: "string" },
        "pyth-api-key-file": { type: "string" },
        "mock-feed": { type: "string" },
        "no-pyth-post": { type: "boolean", default: false },
        "priority-fee": { type: "string" },
        "compute-units": { type: "string" },
        verbose: { type: "boolean", default: false },
        "log-json": { type: "boolean", default: false },
        "health-port": { type: "string" },
        "alert-webhook": { type: "string" },
        "min-sol": { type: "string" },
        "max-failures": { type: "string" },
        duties: { type: "string" },
        "status-file": { type: "string" },
        jitter: { type: "string" },
        "alert-cooldown": { type: "string" },
        "tick-warn-ms": { type: "string" },
        "print-config": { type: "boolean", default: false },
      },
      allowPositionals: false,
    }));
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  if (typeof values.keypair !== "string" || values.keypair.length === 0) {
    throw new ConfigError("missing --keypair <path> (a Solana keypair JSON file; never stored in the repo)");
  }
  const markets = Array.isArray(values.market) ? values.market.map((m) => m.trim()).filter((m) => m.length > 0) : [];
  return {
    keypairPath: resolve(values.keypair),
    configPath: typeof values.config === "string" ? resolve(values.config) : DEFAULT_CONFIG_PATH,
    rpcUrl: typeof values.rpc === "string" ? values.rpc : undefined,
    markets,
    once: values.once === true,
    dryRun: values["dry-run"] === true,
    intervalMs: parseIntFlag("interval", values.interval as string | undefined, 5000, 250),
    idlPath: typeof values.idl === "string" ? resolve(values.idl) : DEFAULT_IDL_PATH,
    programId: typeof values["program-id"] === "string" ? values["program-id"] : undefined,
    hermesUrl: typeof values.hermes === "string" ? values.hermes : undefined,
    pythApiKeyFile: typeof values["pyth-api-key-file"] === "string" ? resolve(values["pyth-api-key-file"]) : undefined,
    mockFeed: parseMockFeed(values["mock-feed"] as string | undefined),
    pythPost: values["no-pyth-post"] !== true,
    priorityFeeMicroLamports: parseIntFlag("priority-fee", values["priority-fee"] as string | undefined, 0, 0),
    computeUnits: parseIntFlag("compute-units", values["compute-units"] as string | undefined, 400_000, 10_000),
    verbose: values.verbose === true,
    logJson: values["log-json"] === true,
    healthPort: values["health-port"] === undefined ? undefined : parseIntFlag("health-port", values["health-port"] as string, 0, 1),
    alertWebhook: parseWebhook(values["alert-webhook"] as string | undefined),
    minSolLamports: parseSol(values["min-sol"] as string | undefined),
    maxFailures: parseIntFlag("max-failures", values["max-failures"] as string | undefined, 0, 0),
    duties: parseDuties(values.duties as string | undefined),
    statusFile: typeof values["status-file"] === "string" ? resolve(values["status-file"]) : undefined,
    jitterMs: parseIntFlag("jitter", values.jitter as string | undefined, 0, 0),
    alertCooldownMs: parseIntFlag("alert-cooldown", values["alert-cooldown"] as string | undefined, 300, 0) * 1000,
    tickWarnMs: parseIntFlag("tick-warn-ms", values["tick-warn-ms"] as string | undefined, 0, 0),
    printConfig: values["print-config"] === true,
  };
}

function parseWebhook(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`--alert-webhook must be a URL, got ${JSON.stringify(v)}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError("--alert-webhook must be http(s)");
  return u.toString();
}

/** SOL amount (up to 9 decimals) to lamports; default 0.1 SOL. */
function parseSol(v: string | undefined): bigint {
  if (v === undefined) return 100_000_000n;
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(v.trim());
  if (!m) throw new ConfigError(`--min-sol must be a SOL amount like 0.5, got ${JSON.stringify(v)}`);
  return BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}

/** Clusters the keeper may run against (never mainnet-beta). */
export const ALLOWED_CLUSTERS = new Set(["devnet", "localnet"]);
/** Genesis hash of mainnet-beta (same constant as scripts/lib.ts). */
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Merge the config file and the CLI flags into a validated KeeperConfig. */
export function loadKeeperConfig(options: KeeperOptions): KeeperConfig {
  if (!existsSync(options.configPath)) throw new ConfigError(`config file not found: ${options.configPath}`);
  const raw = loadJson<RawConfigFile>(options.configPath);

  const rpcUrl = options.rpcUrl ?? raw.rpcUrl;
  if (!rpcUrl) throw new ConfigError("no RPC url: pass --rpc <url> or set rpcUrl in the config file");
  // Devnet only (CLAUDE.md invariant 8). The RPC itself is checked by genesis hash at startup.
  const cluster = raw.cluster ?? "devnet";
  if (!ALLOWED_CLUSTERS.has(cluster)) {
    throw new ConfigError(`cluster "${cluster}" is not allowed; the keeper runs on ${[...ALLOWED_CLUSTERS].join(" / ")} only`);
  }

  const programIdStr = options.programId ?? raw.astraeaProgramId;
  const programId = programIdStr ? pubkey("Astraea program id", programIdStr) : undefined;

  const c = raw.constants;
  const maxPriceAge = intConst(c, "MAX_PRICE_AGE_SECS", 30);
  const constants: KeeperConstants = {
    maxPriceAgeSecs: BigInt(maxPriceAge),
    maxConfBps: BigInt(intConst(c, "MAX_CONF_BPS", 50)),
    addonStepSecs: BigInt(intConst(c, "ADDON_STEP_SECS", 300)),
    minSampleIntervalSecs: BigInt(intConst(c, "MIN_SAMPLE_INTERVAL_SECS", 60)),
    twapWindowSecs: BigInt(intConst(c, "TWAP_WINDOW_SECS", 1800)),
    riskWindowSecs: BigInt(intConst(c, "RISK_WINDOW_SECS", 86_400)),
    adlBatch: intConst(c, "ADL_BATCH", 8),
  };
  if (constants.adlBatch < 1) throw new ConfigError("constants.ADL_BATCH must be >= 1");

  const p = raw.pyth ?? {};
  const knownFeedAccounts = new Map<string, PublicKey>();
  // Pairs like solUsdFeedId / solUsdPriceAccount.
  for (const [k, v] of Object.entries(p)) {
    if (!k.endsWith("FeedId") || typeof v !== "string") continue;
    const acct = p[`${k.slice(0, -"FeedId".length)}PriceAccount`];
    if (typeof acct === "string") knownFeedAccounts.set(normalizeFeedHex(v), pubkey(`pyth.${k} account`, acct));
  }
  // Refresh a bit before the on-chain staleness bound so liquidations never see a stale price.
  const refreshAge = maxPriceAge > 10 ? maxPriceAge - 10 : Math.max(1, Math.floor(maxPriceAge / 2));
  const pyth: PythSettings = {
    receiverProgramId: pubkey("pyth.receiverProgramId", p.receiverProgramId, "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ"),
    pushOracleProgramId: pubkey("pyth.pushOracleProgramId", p.pushOracleProgramId, "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT"),
    wormholeProgramId: pubkey(
      "pyth.wormholeReceiverProgramId",
      p.wormholeReceiverProgramId,
      "HDwcJBJXjL9FpJ7UBsYBtaDjsBUhuLCUYoz3zr8SWWaQ",
    ),
    hermesUrl: options.hermesUrl ?? p.hermesUrl ?? "https://hermes.pyth.network",
    hermesAccessToken: readApiKey(options.pythApiKeyFile),
    shardId: typeof p.priceFeedAccountShard === "number" ? p.priceFeedAccountShard : 0,
    knownFeedAccounts,
    refreshAgeSecs: BigInt(refreshAge),
    postEnabled: options.pythPost && !options.dryRun,
  };

  const pmAmmIdlPath = raw.pmAmm?.idlPath ? repoPath(raw.pmAmm.idlPath) : DEFAULT_PM_AMM_IDL_PATH;
  const markets = options.markets.length > 0 ? options.markets : (raw.keeper?.markets ?? []);

  return {
    options,
    cluster,
    rpcUrl,
    programId,
    pmAmmProgramId: pubkey("pmAmmProgramId", raw.pmAmmProgramId, "8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj"),
    tokenMetadataProgramId: pubkey(
      "pmAmm.tokenMetadataProgramId",
      raw.pmAmm?.tokenMetadataProgramId,
      "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
    ),
    idlPath: options.idlPath,
    pmAmmIdlPath: existsSync(pmAmmIdlPath) ? pmAmmIdlPath : DEFAULT_PM_AMM_IDL_PATH,
    markets,
    intervalMs: options.intervalMs,
    constants,
    pyth,
    raw,
  };
}

/**
 * JSON-safe view of the resolved config for `--print-config`: public keys as base58, bigints as
 * strings, the Pyth API key redacted and the keypair given by path only (the file is never read here).
 */
export function describeConfig(config: KeeperConfig): Record<string, unknown> {
  const o = config.options;
  return {
    cluster: config.cluster,
    rpcUrl: redactUrl(config.rpcUrl),
    programId: config.programId?.toBase58() ?? "(from IDL address)",
    pmAmmProgramId: config.pmAmmProgramId.toBase58(),
    tokenMetadataProgramId: config.tokenMetadataProgramId.toBase58(),
    idlPath: config.idlPath,
    pmAmmIdlPath: config.pmAmmIdlPath,
    markets: config.markets.length > 0 ? config.markets : "all",
    intervalMs: config.intervalMs,
    constants: Object.fromEntries(Object.entries(config.constants).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    pyth: {
      receiverProgramId: config.pyth.receiverProgramId.toBase58(),
      pushOracleProgramId: config.pyth.pushOracleProgramId.toBase58(),
      wormholeProgramId: config.pyth.wormholeProgramId.toBase58(),
      hermesUrl: config.pyth.hermesUrl,
      apiKey: config.pyth.hermesAccessToken ? "(set, redacted)" : null,
      shardId: config.pyth.shardId,
      knownFeedAccounts: Object.fromEntries([...config.pyth.knownFeedAccounts].map(([k, v]) => [k, v.toBase58()])),
      refreshAgeSecs: config.pyth.refreshAgeSecs.toString(),
      postEnabled: config.pyth.postEnabled,
    },
    options: {
      keypairPath: o.keypairPath,
      configPath: o.configPath,
      once: o.once,
      dryRun: o.dryRun,
      mockFeed: o.mockFeed ?? null,
      priorityFeeMicroLamports: o.priorityFeeMicroLamports,
      computeUnits: o.computeUnits,
      verbose: o.verbose,
      logJson: o.logJson,
      healthPort: o.healthPort ?? null,
      alertWebhook: o.alertWebhook ? redactUrl(o.alertWebhook) : null,
      minSol: (Number(o.minSolLamports) / 1e9).toString(),
      maxFailures: o.maxFailures,
      duties: o.duties,
      statusFile: o.statusFile ?? null,
      jitterMs: o.jitterMs,
      alertCooldownSecs: o.alertCooldownMs / 1000,
      tickWarnMs: o.tickWarnMs,
    },
  };
}

/** Webhook URLs often carry a token in the path or query; keep only the origin. */
function redactUrl(u: string): string {
  try {
    const url = new URL(u);
    return url.pathname === "/" && url.search === "" ? url.origin : `${url.origin}/(redacted)`;
  } catch {
    return "(redacted)";
  }
}

/** Read a Solana CLI keypair JSON file. Errors never echo file contents. */
export function loadKeypair(path: string): Keypair {
  if (!existsSync(path)) throw new ConfigError(`keypair file not found: ${path}`);
  let bytes: unknown;
  try {
    bytes = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ConfigError(`keypair file is not valid JSON: ${path}`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new ConfigError(`keypair file must be a JSON array of 64 bytes: ${path}`);
  }
  try {
    return Keypair.fromSecretKey(Uint8Array.from(bytes as number[]));
  } catch {
    throw new ConfigError(`keypair file does not contain a valid ed25519 secret key: ${path}`);
  }
}

/** Lowercase, 0x-prefixed 64-hex feed id. */
export function normalizeFeedHex(hex: string): string {
  const h = hex.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(h)) throw new ConfigError(`invalid Pyth feed id: ${hex}`);
  return `0x${h}`;
}

export function feedBytesToHex(bytes: ArrayLike<number>): string {
  return `0x${Buffer.from(Uint8Array.from(bytes as ArrayLike<number>)).toString("hex")}`;
}

/** Read a Pyth API key file (first non-empty line). Never logged. */
function readApiKey(path: string | undefined): string | undefined {
  if (!path) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read --pyth-api-key-file ${path}: ${(e as Error).message}`);
  }
  const key = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!key) throw new ConfigError(`--pyth-api-key-file ${path} is empty`);
  return key;
}

function parseMockFeed(v: string | undefined): "coinbase" | undefined {
  const s = (v ?? "coinbase").toLowerCase();
  if (s === "coinbase" || s === "spot") return "coinbase";
  if (s === "off" || s === "none") return undefined;
  throw new ConfigError(`--mock-feed must be "coinbase" or "off" (got ${v})`);
}
