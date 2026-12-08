"use client";
// Selected perp market shared across pages: `?market=SYMBOL` in the URL wins (shareable links), then
// the last market chosen on this device (localStorage), then the default.
import { useCallback, useEffect, useState } from "react";
import { DEFAULT_MARKET, MARKET_SYMBOLS } from "./config";

const KEY = "astraea.market";

function readUrl(param: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(param);
}

/** Set (or with null, remove) a query parameter without a navigation or history entry. */
export function writeUrlParam(param: string, value: string | null): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (value === null) url.searchParams.delete(param);
  else url.searchParams.set(param, value);
  window.history.replaceState(window.history.state, "", url.toString());
}

export function readUrlParam(param: string): string | null {
  return readUrl(param);
}

export function useSelectedMarket(): [string, (s: string) => void] {
  const [symbol, setSymbolState] = useState<string>(DEFAULT_MARKET);

  useEffect(() => {
    const fromUrl = readUrl("market")?.toUpperCase() ?? null;
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(KEY);
    } catch {
      stored = null;
    }
    const pick = [fromUrl, stored].find((s): s is string => !!s && MARKET_SYMBOLS.includes(s));
    if (pick) setSymbolState(pick);
  }, []);

  const setSymbol = useCallback((s: string) => {
    setSymbolState(s);
    try {
      window.localStorage.setItem(KEY, s);
    } catch {
      // storage unavailable (private mode); the choice still applies to this page
    }
    writeUrlParam("market", s);
  }, []);

  return [symbol, setSymbol];
}

/** Copy text to the clipboard; resolves false when the browser refuses. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
