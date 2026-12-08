"use client";
// React hooks for reading Astraea / pm-AMM / Pyth state.
// All hooks poll (default POLL_MS) and expose `refresh()` for an immediate re-read after a tx.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAnchorWallet, useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { PYTH_FEEDS, POLL_MS } from "./config";
import {
  decodePmMarket,
  decodePythPriceUpdate,
  pythTo1e6,
  toInsuranceFundView,
  toMarketView,
  toMockOracleView,
  toRiskWindowView,
  type InsuranceFundView,
  type MarketView,
  type PmMarketView,
  type RiskWindowView,
} from "./accounts";
import { describeError, makeAstraeaProgram, makePmAmmProgram, makeProvider, type AstraeaProgram, type PmAmmProgram } from "./program";
import { ata, insurancePda, marketPda } from "./pda";
import { pmYesProbability, riskSignal, type RiskSignal } from "./metrics";

// ------------------------------------------------------------------------------------ program

export interface ProgramContext {
  program: AstraeaProgram;
  pmAmm: PmAmmProgram;
  provider: ReturnType<typeof makeProvider>;
  connection: ReturnType<typeof useConnection>["connection"];
  /** Connected wallet, or null (read-only mode). */
  walletKey: PublicKey | null;
  connected: boolean;
}

/** Anchor programs bound to the current connection; signs with the connected wallet when present. */
export function useProgram(): ProgramContext {
  const { connection } = useConnection();
  const anchorWallet = useAnchorWallet();
  return useMemo(() => {
    const provider = makeProvider(connection, anchorWallet ?? null);
    return {
      program: makeAstraeaProgram(provider),
      pmAmm: makePmAmmProgram(provider),
      provider,
      connection,
      walletKey: anchorWallet?.publicKey ?? null,
      connected: Boolean(anchorWallet),
    };
  }, [connection, anchorWallet]);
}

// ------------------------------------------------------------------------------------ polling

export interface Polled<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/**
 * Requests shared by every hook polling the same key: one in flight at a time, and a result
 * younger than SHARE_MS is reused, so components showing the same account cost one RPC call.
 */
const SHARE_MS = 1_000;
const shared = new Map<string, { at: number; promise: Promise<unknown> }>();

function sharedFetch<T>(key: string, fetcher: () => Promise<T>, force: boolean): Promise<T> {
  const hit = shared.get(key);
  if (!force && hit && Date.now() - hit.at < SHARE_MS) return hit.promise as Promise<T>;
  const promise = fetcher();
  const entry = { at: Date.now(), promise };
  shared.set(key, entry);
  // A failed read is not reused; the next poll tries again.
  promise.catch(() => {
    if (shared.get(key) === entry) shared.delete(key);
  });
  return promise;
}

/**
 * Poll `fetcher` every `intervalMs` while the tab is visible, and right away when it becomes
 * visible again. `key` identifies the query: when it changes the data resets and refetches; hooks
 * with the same key share requests (`refresh()` always reads fresh). A null key disables the query.
 */
export function usePoll<T>(key: string | null, fetcher: () => Promise<T>, intervalMs: number = POLL_MS): Polled<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(key != null);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const keyRef = useRef(key);
  keyRef.current = key;
  // Once a query has data, a failed refresh (usually a 429 on the free RPC) keeps the last good data
  // on screen without an error banner; the next poll retries. Errors show only while there is none.
  const hasDataRef = useRef(false);

  const load = useCallback(async (force: boolean) => {
    const k = keyRef.current;
    if (k == null) return;
    try {
      const v = await sharedFetch(k, () => fetcherRef.current(), force);
      if (keyRef.current !== k) return;
      setData(v);
      hasDataRef.current = true;
      setError(null);
    } catch (e) {
      if (keyRef.current !== k) return;
      if (!hasDataRef.current) setError(describeError(e));
    } finally {
      if (keyRef.current === k) setLoading(false);
    }
  }, []);
  const run = useCallback(() => load(false), [load]);
  const refresh = useCallback(() => load(true), [load]);

  useEffect(() => {
    setData(undefined);
    hasDataRef.current = false;
    setError(null);
    if (key == null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void run();
    if (intervalMs <= 0) return;
    const id = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void run();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, intervalMs, run]);

  return { data, error, loading, refresh };
}

/** Wall-clock unix seconds, ticking every `tickMs`. */
export function useNow(tickMs = 1_000): bigint {
  const [now, setNow] = useState<bigint>(() => BigInt(Math.floor(Date.now() / 1000)));
  useEffect(() => {
    const id = setInterval(() => setNow(BigInt(Math.floor(Date.now() / 1000))), tickMs);
    return () => clearInterval(id);
  }, [tickMs]);
  return now;
}

// ------------------------------------------------------------------------------------ Astraea

const keyOf = (k: PublicKey | null | undefined) => (k ? k.toBase58() : null);

/** One perp market by symbol (e.g. "SOL-PERP"). data = null when not initialised on chain. */
export function useMarket(symbol: string | null): Polled<MarketView | null> & { address: PublicKey | null } {
  const { program } = useProgram();
  const address = useMemo(() => (symbol ? marketPda(symbol) : null), [symbol]);
  const polled = usePoll(address ? `market:${address.toBase58()}` : null, async () => {
    const raw = await program.account.market.fetchNullable(address!);
    return raw ? toMarketView(address!, raw) : null;
  });
  return { ...polled, address };
}

/** Insurance fund of a market. */
export function useInsuranceFund(market: PublicKey | null): Polled<InsuranceFundView | null> {
  const { program } = useProgram();
  const address = useMemo(() => (market ? insurancePda(market) : null), [market]);
  return usePoll(address ? `ins:${address.toBase58()}` : null, async () => {
    const raw = await program.account.insuranceFund.fetchNullable(address!);
    return raw ? toInsuranceFundView(address!, raw) : null;
  });
}

export interface RiskWindowState {
  window: RiskWindowView;
  pm: PmMarketView | null;
  /** Live implied YES probability from the pm-AMM reserves (1e6). */
  probability1e6: bigint | null;
  /** Risk-engine signal recomputed from the window's TWAP samples. */
  signal: RiskSignal;
}

async function loadWindow(connection: ProgramContext["connection"], window: RiskWindowView): Promise<RiskWindowState> {
  const info = await connection.getAccountInfo(window.pmMarket, "confirmed");
  let pm: PmMarketView | null = null;
  if (info) {
    try {
      pm = decodePmMarket(window.pmMarket, info.data);
    } catch {
      pm = null;
    }
  }
  let probability1e6: bigint | null = null;
  try {
    probability1e6 = pm ? pmYesProbability(pm) : null;
  } catch {
    probability1e6 = null;
  }
  let signal: RiskSignal;
  try {
    signal = riskSignal(window, BigInt(Math.floor(Date.now() / 1000)));
  } catch {
    signal = { twap1e6: null, targetAddonBps: 0n, feeInsBps: 0n };
  }
  return { window, pm, probability1e6, signal };
}

/** Current ADL-risk window of a market with its pm-AMM market and implied probability. */
export function useRiskWindow(market: MarketView | null | undefined): Polled<RiskWindowState | null> {
  const { program, connection } = useProgram();
  const addr = market?.currentRiskWindow ?? null;
  return usePoll(addr ? `window:${addr.toBase58()}` : market ? `window:none:${market.address.toBase58()}` : null, async () => {
    if (!addr) return null;
    const raw = await program.account.riskWindow.fetchNullable(addr);
    if (!raw) return null;
    return loadWindow(connection, toRiskWindowView(addr, raw));
  });
}

// ------------------------------------------------------------------------------------ prices

export interface MarkPrice {
  /** Price, 1e6. */
  price: bigint;
  /** Confidence, 1e6 (0 when unknown). */
  conf: bigint;
  publishTs: bigint;
  source: "pyth" | "mock" | "market";
  /** True when older than MAX_PRICE_AGE (30 s): the program would reject it. */
  stale: boolean;
}

/**
 * Best-effort mark price for display: the market's oracle (MockOracle or Pyth PriceUpdateV2),
 * falling back to Market.last_price. The program always re-reads the oracle itself.
 */
export function useMarkPrice(market: MarketView | null | undefined, maxAgeSecs = 30n): Polled<MarkPrice | null> {
  const { program, connection } = useProgram();
  const oracleKey = market?.oracle ?? null;
  return usePoll(market ? `mark:${market.address.toBase58()}:${keyOf(oracleKey)}` : null, async () => (market ? fetchMarkPrice(program, connection, market, maxAgeSecs) : null), 3_000);
}

/** One read of the best-effort display mark price (see `useMarkPrice`). */
export async function fetchMarkPrice(
  program: AstraeaProgram,
  connection: ProgramContext["connection"],
  market: MarketView,
  maxAgeSecs = 30n,
): Promise<MarkPrice | null> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const fallback: MarkPrice | null =
    market.lastPrice > 0n ? { price: market.lastPrice, conf: 0n, publishTs: market.lastPriceTs, source: "market", stale: now - market.lastPriceTs > maxAgeSecs } : null;
  try {
    if (market.oracleMode === "MOCK") {
      const raw = await program.account.mockOracle.fetchNullable(market.oracle);
      if (!raw) return fallback;
      const o = toMockOracleView(market.oracle, raw);
      return { price: o.price, conf: o.conf, publishTs: o.publishTs, source: "mock", stale: now - o.publishTs > maxAgeSecs };
    }
    const pythAccount = market.oracle.equals(PublicKey.default) ? (PYTH_FEEDS[market.symbol] ? new PublicKey(PYTH_FEEDS[market.symbol]!.priceAccount) : null) : market.oracle;
    if (!pythAccount) return fallback;
    const info = await connection.getAccountInfo(pythAccount, "confirmed");
    if (!info) return fallback;
    const p = decodePythPriceUpdate(pythAccount, info.data);
    const price = pythTo1e6(p.price, p.exponent);
    const conf = pythTo1e6(p.conf, p.exponent) ?? 0n;
    if (price == null || price === 0n) return fallback;
    return { price, conf, publishTs: p.publishTime, source: "pyth", stale: now - p.publishTime > maxAgeSecs };
  } catch {
    return fallback;
  }
}

// ------------------------------------------------------------------------------------ tokens

/** SPL token balance (raw units, 6 decimals for test USDC) of `owner`'s ATA. null when the ATA does not exist. */
export function useTokenBalance(mint: PublicKey | null | undefined, owner: PublicKey | null | undefined): Polled<bigint | null> {
  const { connection } = useProgram();
  const account = useMemo(() => (mint && owner ? ata(mint, owner) : null), [mint, owner]);
  return usePoll(account ? `bal:${account.toBase58()}` : null, async () => {
    try {
      const r = await connection.getTokenAccountBalance(account!, "confirmed");
      return BigInt(r.value.amount);
    } catch {
      return null;
    }
  });
}
