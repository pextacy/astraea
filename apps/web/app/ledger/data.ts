// RPC loaders for the ledger page (read-only; never signs or sends).
import { PublicKey, type Connection } from "@solana/web3.js";
import {
  ADL_CURSOR_DISC,
  ASTRAEA_PROGRAM_ID,
  MARKET_DISC,
  POSITION_DISC,
  base58Encode,
  decodeAdlCursor,
  decodeMarket,
  decodeMockOraclePrice,
  decodePosition,
  parseLedgerEvents,
  type AdlCursorAccount,
  type LedgerEvent,
  type MarketAccount,
  type PositionAccount,
} from "./decode";

export interface LedgerSnapshot {
  markets: MarketAccount[];
  positionsByMarket: Map<string, PositionAccount[]>;
  cursors: Map<string, AdlCursorAccount>;
  /** Accounts that matched a discriminator but failed to decode. */
  decodeErrors: string[];
  slot: number;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** All Astraea markets, ordered like `preferredOrder` first, then by symbol. */
export async function loadSnapshot(connection: Connection, preferredOrder: readonly string[]): Promise<LedgerSnapshot> {
  const [marketAccs, positionAccs, slot] = await Promise.all([
    connection.getProgramAccounts(ASTRAEA_PROGRAM_ID, {
      commitment: "confirmed",
      filters: [{ memcmp: { offset: 0, bytes: base58Encode(MARKET_DISC) } }],
    }),
    connection.getProgramAccounts(ASTRAEA_PROGRAM_ID, {
      commitment: "confirmed",
      filters: [{ memcmp: { offset: 0, bytes: base58Encode(POSITION_DISC) } }],
    }),
    connection.getSlot("confirmed"),
  ]);

  const decodeErrors: string[] = [];
  const markets: MarketAccount[] = [];
  for (const { pubkey, account } of marketAccs) {
    try {
      markets.push(decodeMarket(pubkey, account.data));
    } catch (e) {
      decodeErrors.push(`market ${pubkey.toBase58()}: ${errMsg(e)}`);
    }
  }
  // MOCK markets: the oracle account is fresher than Market.last_price (only written by trades and
  // liquidations), so marks and ranks use it. One getMultipleAccounts for every oracle.
  const mock = markets.filter((m) => m.oracleMode === "MOCK");
  if (mock.length > 0) {
    const infos = await connection.getMultipleAccountsInfo(mock.map((m) => m.oracle), "confirmed").catch(() => []);
    infos.forEach((info, i) => {
      const o = info ? decodeMockOraclePrice(info.data) : null;
      const m = mock[i]!;
      if (o && o.price > 0n && o.publishTs >= m.lastPriceTs) {
        m.lastPrice = o.price;
        m.lastPriceTs = o.publishTs;
      }
    });
  }

  // Markets where something happened (ADL events, open positions) first, then the configured order.
  const active = (m: MarketAccount) => (m.adlCount > 0n ? 0 : m.positionCount > 0n ? 1 : 2);
  const rankOf = (s: string) => {
    const i = preferredOrder.indexOf(s);
    return i < 0 ? preferredOrder.length : i;
  };
  markets.sort((a, b) => active(a) - active(b) || rankOf(a.symbol) - rankOf(b.symbol) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

  const positionsByMarket = new Map<string, PositionAccount[]>();
  for (const { pubkey, account } of positionAccs) {
    try {
      const p = decodePosition(pubkey, account.data);
      const k = p.market.toBase58();
      const list = positionsByMarket.get(k);
      if (list) list.push(p);
      else positionsByMarket.set(k, [p]);
    } catch (e) {
      decodeErrors.push(`position ${pubkey.toBase58()}: ${errMsg(e)}`);
    }
  }

  const cursors = new Map<string, AdlCursorAccount>();
  const live = markets.filter((m) => m.adlInProgress && !m.activeAdlCursor.equals(PublicKey.default));
  if (live.length > 0) {
    const infos = await connection.getMultipleAccountsInfo(
      live.map((m) => m.activeAdlCursor),
      "confirmed",
    );
    infos.forEach((info, i) => {
      const m = live[i]!;
      if (!info || !info.owner.equals(ASTRAEA_PROGRAM_ID)) return;
      try {
        const data = info.data;
        if (data.length >= 8 && ADL_CURSOR_DISC.every((b, j) => data[j] === b)) {
          cursors.set(m.address.toBase58(), decodeAdlCursor(m.activeAdlCursor, data));
        }
      } catch (e) {
        decodeErrors.push(`adl cursor ${m.activeAdlCursor.toBase58()}: ${errMsg(e)}`);
      }
    });
  }

  return { markets, positionsByMarket, cursors, decodeErrors, slot };
}

export interface LedgerEventRow {
  signature: string;
  slot: number;
  /** Index of the event within its transaction (stable ordering). */
  index: number;
  event: LedgerEvent;
}

/** Signature -> parsed ADL events (empty array = tx had none). Kept across polls. */
export type EventCache = Map<string, LedgerEventRow[]>;

const TX_CHUNK = 8;

/**
 * Recent ADL events for the given markets: scans the latest `perMarket` signatures touching each
 * market account and decodes `AdlExecuted` / `SocializedLoss` from the logs. Already-seen
 * signatures are served from `cache`, so steady-state polling only fetches new transactions.
 */
export async function loadRecentEvents(
  connection: Connection,
  markets: readonly PublicKey[],
  cache: EventCache,
  perMarket = 25,
): Promise<LedgerEventRow[]> {
  const sigLists = await Promise.all(
    markets.map((m) => connection.getSignaturesForAddress(m, { limit: perMarket }, "confirmed")),
  );
  const wanted = new Map<string, number>();
  for (const list of sigLists) {
    for (const s of list) {
      if (s.err) continue;
      wanted.set(s.signature, s.slot);
    }
  }
  const missing = [...wanted.keys()].filter((s) => !cache.has(s));
  for (let i = 0; i < missing.length; i += TX_CHUNK) {
    const chunk = missing.slice(i, i + TX_CHUNK);
    const txs = await connection.getTransactions(chunk, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    txs.forEach((tx, j) => {
      const sig = chunk[j]!;
      if (!tx) return; // not yet available; retry next poll
      const logs = tx.meta?.err ? [] : (tx.meta?.logMessages ?? []);
      cache.set(
        sig,
        parseLedgerEvents(logs).map((event, index) => ({ signature: sig, slot: tx.slot, index, event })),
      );
    });
  }
  const marketSet = new Set(markets.map((m) => m.toBase58()));
  const rows: LedgerEventRow[] = [];
  for (const sig of wanted.keys()) {
    for (const r of cache.get(sig) ?? []) if (marketSet.has(r.event.market.toBase58())) rows.push(r);
  }
  rows.sort((a, b) => {
    if (a.event.ts !== b.event.ts) return a.event.ts > b.event.ts ? -1 : 1;
    if (a.slot !== b.slot) return b.slot - a.slot;
    if (a.signature !== b.signature) return a.signature < b.signature ? -1 : 1;
    return a.index - b.index;
  });
  return rows;
}
