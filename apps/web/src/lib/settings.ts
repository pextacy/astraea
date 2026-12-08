// Per-device user settings (localStorage): RPC endpoint, block explorer, priority fee for the
// transactions this app sends. Read once at page load; the settings panel reloads after saving.

import { ComputeBudgetProgram, type TransactionInstruction } from "@solana/web3.js";

export type Explorer = "solana" | "solscan" | "solanafm";
export type Theme = "dark" | "light";
export type PollSpeed = "fast" | "normal" | "slow";
export type TimeZoneMode = "local" | "utc";

export interface Settings {
  /** Custom RPC URL; empty = the config default. */
  rpcUrl: string;
  explorer: Explorer;
  /** Compute-unit price in micro-lamports added to every transaction; 0 = none. */
  priorityFeeMicroLamports: number;
  /** Colour theme. */
  theme: Theme;
  /** How often account data is re-read: 2.5 s / 5 s / 15 s. */
  pollSpeed: PollSpeed;
  /** Ask for confirmation before every trade, not only above CONFIRM_LEVERAGE_X. */
  confirmTrades: boolean;
  /** Show timestamps in the browser's time zone or in UTC. */
  timeZone: TimeZoneMode;
}

/** Trades whose resulting leverage is at least this many x always ask for confirmation. */
export const CONFIRM_LEVERAGE_X = 5n;

const KEY = "astraea.settings";
export const DEFAULT_SETTINGS: Settings = { rpcUrl: "", explorer: "solana", priorityFeeMicroLamports: 0, theme: "light", pollSpeed: "normal", confirmTrades: false, timeZone: "local" };
export const POLL_SPEED_MS: Record<PollSpeed, number> = { fast: 2_500, normal: 5_000, slow: 15_000 };
/** Upper bound for the priority fee field (devnet does not need more). */
export const MAX_PRIORITY_FEE = 1_000_000;

export function loadSettings(): Settings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as Partial<Settings>;
    return {
      rpcUrl: typeof raw.rpcUrl === "string" && /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$))/.test(raw.rpcUrl) ? raw.rpcUrl : "",
      explorer: raw.explorer === "solscan" || raw.explorer === "solanafm" ? raw.explorer : "solana",
      priorityFeeMicroLamports:
        typeof raw.priorityFeeMicroLamports === "number" && Number.isInteger(raw.priorityFeeMicroLamports) && raw.priorityFeeMicroLamports >= 0
          ? Math.min(raw.priorityFeeMicroLamports, MAX_PRIORITY_FEE)
          : 0,
      theme: raw.theme === "dark" ? "dark" : "light",
      pollSpeed: raw.pollSpeed === "fast" || raw.pollSpeed === "slow" ? raw.pollSpeed : "normal",
      confirmTrades: raw.confirmTrades === true,
      timeZone: raw.timeZone === "utc" ? "utc" : "local",
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(s: Settings): void {
  window.localStorage.setItem(KEY, JSON.stringify(s));
}

/** Remove every saved setting (defaults apply after reload). */
export function resetSettings(): void {
  window.localStorage.removeItem(KEY);
}

/** Parse a settings file written by "Export settings"; unknown or invalid fields fall back to defaults. */
export function parseSettingsJson(text: string): Settings {
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object") throw new Error("Not a settings object.");
  const prev = window.localStorage.getItem(KEY);
  try {
    window.localStorage.setItem(KEY, JSON.stringify(raw));
    return loadSettings();
  } finally {
    if (prev === null) window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, prev);
  }
}

/** Settings in effect for this page load. */
export const SETTINGS: Settings = loadSettings();

/** Compute-budget instruction for the configured priority fee, or none. Prepend to a transaction. */
export function priorityFeeIxs(): TransactionInstruction[] {
  return SETTINGS.priorityFeeMicroLamports > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: SETTINGS.priorityFeeMicroLamports })] : [];
}
