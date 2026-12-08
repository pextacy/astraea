/**
 * Read-only environment checklist. Prints one line per check:
 *   ✓ ok   ✗ hard failure   ! warning (missing optional tool, stale build, low balance, ...)
 * Checks: node >= 20; pnpm / solana / anchor / cargo CLI versions (missing = warning); config
 * parses with the required keys; target/idl/astraea.json present and its address matches config
 * "astraeaProgramId" (when set); packages/core/dist built (and not older than src); RPC reachable
 * and NOT mainnet-beta; Astraea program deployed and executable; pm-AMM program deployed; test
 * USDC mint (when configured); every configured market PDA; optional --keypair readable with its
 * SOL balance (warning under 0.1 SOL). Only public keys are printed, never secret key material.
 * Does not import @astraea/core, so it runs before `pnpm build:core`. Sends nothing.
 *
 * Usage: pnpm preflight [--keypair <path>] [--json] [--config <path>] [--rpc <url>]
 * Exit code 0 = no hard failure (warnings allowed), 1 = at least one ✗.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Connection, PublicKey } from "@solana/web3.js";
import { REPO_ROOT } from "./lib/common.js";
import { DEFAULT_ASTRAEA_PROGRAM_ID, configuredMarkets, marketPdaOf, publicKeyFromKeypairFile } from "./lib/accounts.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";

type Level = "ok" | "warn" | "fail";
interface Check {
  level: Level;
  name: string;
  detail: string;
}

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PM9TH4GYsGHyaAdWMv"]);
const MIN_SOL_LAMPORTS = 100_000_000; // 0.1 SOL

const checks: Check[] = [];
const add = (level: Level, name: string, detail: string) => checks.push({ level, name, detail });

function cliVersion(cmd: string, args: string[] = ["--version"]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0] ?? "";
  } catch {
    return null;
  }
}

function asKey(v: unknown): PublicKey | null {
  if (typeof v !== "string") return null;
  try {
    return new PublicKey(v);
  } catch {
    return null;
  }
}

function newestMtime(dir: string, ext: string): number {
  let max = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) max = Math.max(max, newestMtime(p, ext));
    else if (e.name.endsWith(ext)) max = Math.max(max, statSync(p).mtimeMs);
  }
  return max;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms).unref())]);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { keypair: { type: "string" }, config: { type: "string" }, rpc: { type: "string" }, json: { type: "boolean", default: false } },
    allowPositionals: false,
  });

  // ---- toolchain
  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 20 ? "ok" : "fail", "node", `v${process.versions.node}${major >= 20 ? "" : " (need >= 20)"}`);
  for (const [cmd, hint] of [
    ["pnpm", "npm i -g pnpm"],
    ["solana", "install the Solana CLI (Anchor.toml pins solana_version)"],
    ["anchor", "install via avm (Anchor.toml pins anchor_version)"],
    ["cargo", "install Rust via rustup"],
  ] as const) {
    const v = cliVersion(cmd);
    add(v ? "ok" : "warn", cmd, v ?? `not found on PATH (${hint})`);
  }

  // ---- config
  const configPath = values.config ? resolve(values.config) : resolve(REPO_ROOT, "config/devnet.json");
  let config: Record<string, unknown> | null = null;
  try {
    config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const problems: string[] = [];
    if (typeof config.cluster !== "string") problems.push('"cluster" missing');
    if (typeof config.rpcUrl !== "string" || !/^https?:\/\//.test(config.rpcUrl)) problems.push('"rpcUrl" missing or not http(s)');
    if (!asKey(config.pmAmmProgramId)) problems.push('"pmAmmProgramId" missing or not a public key');
    for (const k of ["astraeaProgramId", "testUsdcMint"]) if (config[k] !== undefined && !asKey(config[k])) problems.push(`"${k}" is not a public key`);
    if (config.markets !== undefined && !Array.isArray(config.markets)) problems.push('"markets" is not an array');
    add(problems.length ? "fail" : "ok", "config", problems.length ? `${configPath}: ${problems.join("; ")}` : `${configPath} (cluster ${String(config.cluster)})`);
  } catch (e) {
    add("fail", "config", `${configPath}: ${(e as Error).message.split("\n")[0]}`);
  }
  const configured = config ? asKey(config.astraeaProgramId) : null;
  const programId = configured ?? new PublicKey(DEFAULT_ASTRAEA_PROGRAM_ID);

  // ---- IDL
  const idlPath = resolve(REPO_ROOT, "target/idl/astraea.json");
  if (!existsSync(idlPath)) add("warn", "idl", "target/idl/astraea.json missing (run `anchor build`; needed by keeper and setup scripts)");
  else {
    try {
      const idl = JSON.parse(readFileSync(idlPath, "utf8")) as { address?: string };
      const stale = statSync(idlPath).mtimeMs < newestMtime(resolve(REPO_ROOT, "programs/astraea/src"), ".rs");
      if (configured && idl.address !== configured.toBase58()) add("fail", "idl", `address ${idl.address} != config astraeaProgramId ${configured.toBase58()}`);
      else if (!configured && idl.address !== DEFAULT_ASTRAEA_PROGRAM_ID)
        add("warn", "idl", `address ${idl.address} != declared default ${DEFAULT_ASTRAEA_PROGRAM_ID} (set config "astraeaProgramId")`);
      else if (stale) add("warn", "idl", `address ${idl.address} ok, but the IDL is older than programs/astraea/src (re-run \`anchor build\`)`);
      else add("ok", "idl", `address ${idl.address}${configured ? " matches config" : " (config has no astraeaProgramId; default id)"}`);
    } catch (e) {
      add("fail", "idl", `target/idl/astraea.json unreadable: ${(e as Error).message.split("\n")[0]}`);
    }
  }

  // ---- @astraea/core build
  const coreDist = resolve(REPO_ROOT, "packages/core/dist/index.js");
  if (!existsSync(coreDist)) add("fail", "core build", "packages/core/dist missing (run `pnpm build:core`)");
  else if (statSync(coreDist).mtimeMs < newestMtime(resolve(REPO_ROOT, "packages/core/src"), ".ts"))
    add("warn", "core build", "packages/core/dist is older than src (run `pnpm build:core`; pnpm status/positions do it automatically)");
  else add("ok", "core build", "packages/core/dist up to date");

  // ---- chain
  const rpcUrl = values.rpc ?? (config && typeof config.rpcUrl === "string" ? config.rpcUrl : null);
  let conn: Connection | null = null;
  if (!rpcUrl) add("fail", "rpc", "no RPC url (config rpcUrl or --rpc)");
  else {
    try {
      const c = new Connection(rpcUrl, RPC_CONFIG);
      const [ver, genesis] = await withTimeout(Promise.all([c.getVersion(), c.getGenesisHash()]), 20_000, "RPC");
      if (genesis === MAINNET_GENESIS) add("fail", "rpc", `${rpcUrl} is MAINNET-BETA (genesis ${genesis}); Astraea scripts are devnet/localnet only`);
      else {
        const label = genesis === DEVNET_GENESIS ? "devnet" : "non-devnet (localnet/testnet?)";
        const mismatch = config?.cluster === "devnet" && genesis !== DEVNET_GENESIS;
        add(mismatch ? "warn" : "ok", "rpc", `${rpcUrl} reachable, ${label}, solana-core ${ver["solana-core"]}${mismatch ? ' (config says "devnet")' : ""}`);
        conn = c;
      }
    } catch (e) {
      add("fail", "rpc", `${rpcUrl} unreachable: ${(e as Error).message.split("\n")[0]}`);
    }
  }

  if (conn) {
    const pm = config ? asKey(config.pmAmmProgramId) : null;
    const mint = config ? asKey(config.testUsdcMint) : null;
    const symbols = config ? configuredMarkets(config) : [];
    const marketKeys = symbols.map((s) => marketPdaOf(programId, s));
    const keys = [programId, ...(pm ? [pm] : []), ...(mint ? [mint] : []), ...marketKeys];
    const infos = await conn.getMultipleAccountsInfo(keys, "confirmed");
    let i = 0;
    const prog = infos[i++];
    const deployed = !!prog?.executable;
    add(
      deployed ? "ok" : "fail",
      "astraea program",
      !prog ? `${programId.toBase58()} not deployed on this cluster (pnpm bootstrap-devnet)` : prog.executable ? `${programId.toBase58()} deployed, executable` : `${programId.toBase58()} exists but is not executable`,
    );
    if (pm) {
      const a = infos[i++];
      add(a?.executable ? "ok" : "fail", "pm-AMM program", !a ? `${pm.toBase58()} not found` : a.executable ? `${pm.toBase58()} deployed, executable` : `${pm.toBase58()} not executable`);
    }
    if (mint) {
      const a = infos[i++];
      if (!a) add("fail", "test USDC mint", `${mint.toBase58()} not found (pnpm create-usdc)`);
      else if (!TOKEN_PROGRAMS.has(a.owner.toBase58()) || a.data.length < 82) add("fail", "test USDC mint", `${mint.toBase58()} is not an SPL mint (owner ${a.owner.toBase58()})`);
      else {
        const decimals = a.data.readUInt8(44);
        add(decimals === 6 ? "ok" : "fail", "test USDC mint", `${mint.toBase58()} decimals ${decimals}${decimals === 6 ? "" : " (expected 6)"}`);
      }
    } else add("warn", "test USDC mint", 'not configured (config "testUsdcMint"; pnpm create-usdc)');
    if (symbols.length === 0) add("warn", "markets", 'none configured (config "markets"; pnpm bootstrap-devnet)');
    symbols.forEach((s, j) => {
      const a = infos[i + j];
      const k = marketKeys[j]!.toBase58();
      if (!a) add("fail", `market ${s}`, `${k} not found${deployed ? " (pnpm init-markets)" : " (program not deployed)"}`);
      else if (!a.owner.equals(programId)) add("fail", `market ${s}`, `${k} not owned by ${programId.toBase58()}`);
      else add("ok", `market ${s}`, `${k}`);
    });
  } else add("fail", "chain checks", "skipped (RPC unavailable or refused)");

  // ---- keypair (public key only)
  if (values.keypair) {
    try {
      const pub = publicKeyFromKeypairFile(values.keypair);
      if (!conn) add("ok", "keypair", `${pub.toBase58()} (balance not checked: no RPC)`);
      else {
        const lamports = await conn.getBalance(pub, "confirmed");
        const sol = (lamports / 1e9).toFixed(4);
        add(lamports < MIN_SOL_LAMPORTS ? "warn" : "ok", "keypair", `${pub.toBase58()} balance ${sol} SOL${lamports < MIN_SOL_LAMPORTS ? " (under 0.1 SOL: solana airdrop / faucet.solana.com)" : ""}`);
      }
    } catch (e) {
      add("fail", "keypair", (e as Error).message);
    }
  }

  const failed = checks.filter((c) => c.level === "fail").length;
  const warned = checks.filter((c) => c.level === "warn").length;
  if (values.json) console.log(JSON.stringify({ ok: failed === 0, failures: failed, warnings: warned, checks }, null, 2));
  else {
    const sym = { ok: "✓", warn: "!", fail: "✗" } as const;
    const w = Math.max(...checks.map((c) => c.name.length));
    for (const c of checks) console.log(`${sym[c.level]} ${c.name.padEnd(w)}  ${c.detail}`);
    console.log(`\n${failed === 0 ? "OK" : "FAIL"}: ${failed} failure(s), ${warned} warning(s)`);
  }
  return failed === 0 ? 0 : 1;
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`preflight: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
