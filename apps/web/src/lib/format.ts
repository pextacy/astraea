// Display formatting (UI only). All inputs are fixed-point bigints; no floating point.
import type { PublicKey } from "@solana/web3.js";
import { SETTINGS } from "./settings";

const SCALE_1E6 = 1_000_000n;

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Render `x / scale` with `decimals` places, truncating toward zero. */
export function fmtScaled(x: bigint, scale: bigint = SCALE_1E6, decimals = 2, group = true): string {
  const neg = x < 0n;
  const a = neg ? -x : x;
  const whole = a / scale;
  const digits = scale.toString().length - 1; // scale is a power of ten
  const raw = (a % scale).toString().padStart(digits, "0");
  const fracStr = decimals < digits ? raw.slice(0, decimals) : raw.padEnd(decimals, "0");
  const w = group ? groupThousands(whole.toString()) : whole.toString();
  const body = decimals > 0 ? `${w}.${fracStr}` : w;
  return neg && /[1-9]/.test(body) ? `-${body}` : body;
}

/** Quote amount (1e6) as USDC, e.g. "1,234.56 USDC". */
export const fmtUsdc = (x: bigint, decimals = 2) => `${fmtScaled(x, SCALE_1E6, decimals)} USDC`;
/** Decimals that keep a price readable: at least 4 below $1 and all 6 below $0.01 (PENGU, DOGE, ...). */
export function priceDecimals(x: bigint, decimals: number): number {
  const a = x < 0n ? -x : x;
  if (a > 0n && a < 10_000n) return 6;
  if (a < SCALE_1E6) return Math.max(decimals, 4);
  return decimals;
}
/** Price (1e6) as "$123.4500"; small prices keep their significant digits ("$0.003322"). */
export const fmtPrice = (x: bigint, decimals = 4) => {
  const d = priceDecimals(x, decimals);
  return x < 0n ? `-$${fmtScaled(-x, SCALE_1E6, d)}` : `$${fmtScaled(x, SCALE_1E6, d)}`;
};
/** Signed quote amount with explicit sign, e.g. "+12.30". */
export const fmtSigned = (x: bigint, decimals = 2) => (x > 0n ? `+${fmtScaled(x, SCALE_1E6, decimals)}` : fmtScaled(x, SCALE_1E6, decimals));
/** Base size (1e6). */
export const fmtSize = (x: bigint, decimals = 4) => fmtScaled(x, SCALE_1E6, decimals);
/** Probability (1e6 = 100%) as "7.25%". */
export const fmtProb = (p: bigint, decimals = 2) => `${fmtScaled(p * 100n, SCALE_1E6, decimals)}%`;
/** Basis points as "5.00%" or "25 bps". */
export const fmtBpsPct = (bps: bigint, decimals = 2) => `${fmtScaled(bps, 100n, decimals)}%`;
export const fmtBps = (bps: bigint) => `${bps.toString()} bps`;
/** Leverage (1e6 = 1x) as "4.20x". */
export const fmtLeverage = (lev1e6: bigint) => `${fmtScaled(lev1e6, SCALE_1E6, 2)}x`;

/** "AbCd...WxYz" */
export function shortKey(k: PublicKey | string, n = 4): string {
  const s = typeof k === "string" ? k : k.toBase58();
  return s.length <= n * 2 + 3 ? s : `${s.slice(0, n)}...${s.slice(-n)}`;
}

/** "3m 20s", "2h 05m", "1d 4h" for a duration in seconds. */
export function fmtDuration(secs: bigint | number): string {
  let s = typeof secs === "bigint" ? Number(secs) : secs;
  const neg = s < 0;
  s = Math.abs(Math.trunc(s));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  const sec = s % 60;
  const body = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : m > 0 ? `${m}m ${String(sec).padStart(2, "0")}s` : `${sec}s`;
  return neg ? `-${body}` : body;
}

/** "12s ago" / "in 4m 10s" relative to now. */
export function fmtRelative(tsSecs: bigint, nowSecs: bigint = BigInt(Math.floor(Date.now() / 1000))): string {
  const d = nowSecs - tsSecs;
  return d >= 0n ? `${fmtDuration(d)} ago` : `in ${fmtDuration(-d)}`;
}

/** Date-time for a unix timestamp (seconds), in local time or UTC per the "Times" setting. */
export function fmtTime(tsSecs: bigint): string {
  if (tsSecs <= 0n) return "";
  return fmtDateMs(Number(tsSecs) * 1000);
}

/** Date-time for a unix timestamp in milliseconds, honouring the "Times" setting (UTC gets a suffix). */
export function fmtDateMs(ms: number, withSeconds = false): string {
  const utc = SETTINGS.timeZone === "utc";
  const s = new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
    ...(utc ? { timeZone: "UTC" } : {}),
  });
  return utc ? `${s} UTC` : s;
}

/**
 * Parse a user-entered decimal ("12.5") into a fixed-point bigint at `decimals` places (default 6).
 * Returns null for invalid input. Extra decimals are truncated.
 */
export function parseDecimal(input: string, decimals = 6): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (!/^-?\d*(\.\d*)?$/.test(s) || s === "" || s === "-" || s === "." || s === "-.") return null;
  const neg = s.startsWith("-");
  const [w = "0", f = ""] = (neg ? s.slice(1) : s).split(".");
  const frac = f.slice(0, decimals).padEnd(decimals, "0");
  const v = BigInt(w === "" ? "0" : w) * 10n ** BigInt(decimals) + BigInt(frac === "" ? "0" : frac);
  return neg ? -v : v;
}
