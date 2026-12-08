"use client";
// Watched owner addresses (localStorage, this browser only). Starred on /ledger, listed on /portfolio.
import { useCallback, useEffect, useState } from "react";

const KEY = "astraea.watchlist";
const EVENT = "astraea:watchlist";
const MAX = 50;

export function readWatchlist(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, MAX) : [];
  } catch {
    return [];
  }
}

function write(list: string[]): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
  } catch {
    // storage unavailable
  }
  window.dispatchEvent(new Event(EVENT));
}

export function useWatchlist(): { list: string[]; has: (a: string) => boolean; toggle: (a: string) => void } {
  const [list, setList] = useState<string[]>([]);
  useEffect(() => {
    const load = () => setList(readWatchlist());
    load();
    window.addEventListener(EVENT, load);
    window.addEventListener("storage", load);
    return () => {
      window.removeEventListener(EVENT, load);
      window.removeEventListener("storage", load);
    };
  }, []);
  const has = useCallback((a: string) => list.includes(a), [list]);
  const toggle = useCallback((a: string) => {
    const cur = readWatchlist();
    write(cur.includes(a) ? cur.filter((x) => x !== a) : [a, ...cur]);
  }, []);
  return { list, has, toggle };
}
