/**
 * Market discovery shared by the read-only CLIs: the given symbols (PDA ["market", symbol]) or
 * every Market account of the program (getProgramAccounts on the discriminator), sorted by symbol.
 * Imports the keeper decoders, so callers need `pnpm build:core` first.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { DISC, decodeMarket, marketPda, type MarketAccount } from "../../apps/keeper/src/liquidator.js";
import { getAccountsChunked } from "./accounts.js";
import { encodeBase58 } from "../status.js";

export interface MarketRef {
  address: PublicKey;
  m: MarketAccount;
}

export async function fetchMarkets(connection: Connection, programId: PublicKey, symbols: string[]): Promise<MarketRef[]> {
  if (symbols.length > 0) {
    const keys = symbols.map((s) => marketPda(programId, s));
    const infos = await getAccountsChunked(connection, keys);
    return infos.map((ai, i) => {
      if (!ai) throw new Error(`market ${symbols[i]} not found at ${keys[i]!.toBase58()}`);
      if (!ai.owner.equals(programId)) throw new Error(`market ${symbols[i]} at ${keys[i]!.toBase58()} is not owned by ${programId.toBase58()}`);
      return { address: keys[i]!, m: decodeMarket(ai.data) };
    });
  }
  const all = await connection.getProgramAccounts(programId, {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes: encodeBase58(DISC.market) } }],
  });
  // One undecodable account (older layout, truncated data) must not take every CLI down: skip it
  // with a warning on stderr (stdout stays clean for --json).
  const out: MarketRef[] = [];
  for (const a of all) {
    try {
      out.push({ address: a.pubkey, m: decodeMarket(a.account.data) });
    } catch (e) {
      console.error(`warning: skipping market account ${a.pubkey.toBase58()}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out.sort((a, b) => a.m.symbol.localeCompare(b.m.symbol));
}
