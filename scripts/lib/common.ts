/**
 * Shared helpers for scripts/*.ts (run with `pnpm tsx scripts/<name>.ts --keypair <path> ...`).
 * No env files: the wallet comes from --keypair at runtime; non-secret config from config/devnet.json.
 */
import { loadKeypair as loadKeeperKeypair } from "../../apps/keeper/src/config.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { Connection, Keypair } from "@solana/web3.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../../apps/web/src/lib/rpcBatch.js";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface DevnetConfig {
  cluster: string;
  rpcUrl: string;
  pmAmmProgramId: string;
  /** Test USDC mint (written by scripts/create-usdc.ts). */
  testUsdcMint?: string;
  /** Initialised market symbols (written by scripts/init-markets.ts). */
  markets?: Array<string | { symbol: string }>;
  [key: string]: unknown;
}

/** Load config/<name>.json (default devnet). */
export function loadConfig(path = resolve(REPO_ROOT, "config/devnet.json")): DevnetConfig {
  return JSON.parse(readFileSync(path, "utf8")) as DevnetConfig;
}

/** Read a Solana CLI keypair JSON file (array of 64 bytes). Errors never echo file contents. */
export function loadKeypair(path: string): Keypair {
  return loadKeeperKeypair(resolve(path));
}

export function connection(rpcUrl: string): Connection {
  return new Connection(rpcUrl, RPC_CONFIG);
}

/** The Astraea program IDL produced by `anchor build`. */
export function loadAstraeaIdl(): unknown {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, "target/idl/astraea.json"), "utf8"));
}

/** Common flags: --keypair (required), --config, --rpc; plus script-specific options. */
export function parseCommonArgs<O extends NonNullable<ParseArgsConfig["options"]>>(argv: string[], extra: O) {
  const { values } = parseArgs({
    args: argv,
    options: {
      keypair: { type: "string" },
      config: { type: "string" },
      rpc: { type: "string" },
      ...extra,
    },
    allowPositionals: false,
  });
  const v = values as Record<string, unknown>;
  if (typeof v.keypair !== "string") {
    throw new Error("missing --keypair <path> (Solana keypair JSON; never stored in the repo)");
  }
  const cfg = loadConfig(typeof v.config === "string" ? resolve(v.config) : undefined);
  const rpcUrl = typeof v.rpc === "string" ? v.rpc : cfg.rpcUrl;
  return { values: v, config: cfg, rpcUrl, payer: loadKeypair(v.keypair) };
}
