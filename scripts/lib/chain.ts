/**
 * Shared setup for the read-only CLIs (funding, insurance, adl-sim, health): config + RPC
 * connection + program id, a check that the program is deployed, and the mark price of a market
 * (oracle when it passes the program's checks, else the market's last stored price).
 * Imports the keeper decoders, so callers need `pnpm build:core` first.
 */
import { resolve } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { loadConfig } from "./common.js";
import { programIdFrom } from "../status.js";
import { chainNow, requireProgram } from "./accounts.js";
import { readOracle, type KeeperContext, type MarketAccount } from "../../apps/keeper/src/liquidator.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../../apps/web/src/lib/rpcBatch.js";

export interface Chain {
  connection: Connection;
  programId: PublicKey;
  ctx: KeeperContext;
  now: bigint;
}

/** Connect (--config / --rpc), require the Astraea program, read cluster time. */
export async function openChain(values: { config?: string; rpc?: string }): Promise<Chain> {
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const programId = programIdFrom(config as unknown as Record<string, unknown>);
  await requireProgram(connection, programId);
  const ctx: KeeperContext = { connection, payer: Keypair.generate(), programId, commitment: "confirmed" };
  return { connection, programId, ctx, now: await chainNow(connection) };
}

export interface Mark {
  price: bigint;
  source: "oracle" | "last";
  issue: string | null;
}

/** Oracle price if usable, else market.lastPrice; null when neither exists. */
export async function markOf(chain: Chain, address: PublicKey, m: MarketAccount): Promise<Mark | null> {
  const o = await readOracle(chain.ctx, address, m, chain.now);
  if (o.ok) return { price: o.reading.price, source: "oracle", issue: null };
  if (m.lastPrice > 0n) return { price: m.lastPrice, source: "last", issue: o.reason };
  return null;
}

/**
 * markOf for many markets at once: the oracle reads run concurrently instead of one RPC round
 * trip per market. Result order matches `markets`.
 */
export function marksOf(chain: Chain, markets: { address: PublicKey; m: MarketAccount }[]): Promise<(Mark | null)[]> {
  return Promise.all(markets.map(({ address, m }) => markOf(chain, address, m)));
}

/** Common read-only flags. */
export const CHAIN_FLAGS = {
  config: { type: "string" },
  rpc: { type: "string" },
  json: { type: "boolean", default: false },
} as const;

/** Parse a base58 public key with a readable error. */
export function pubkeyArg(v: string, flag: string): PublicKey {
  try {
    return new PublicKey(v);
  } catch {
    throw new Error(`${flag} must be a base58 public key, got ${JSON.stringify(v)}`);
  }
}
