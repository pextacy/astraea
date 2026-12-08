// Display helpers for the ledger (strings only; values stay bigint until the last step).
import { formatScaled } from "@astraea/core";

/** Insert thousands separators into the integer part of a decimal string. */
export function group(s: string): string {
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [int, frac] = body.split(".");
  const g = (int ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + g + (frac !== undefined ? "." + frac : "");
}

/** Quote / price amount at 1e6, `decimals` places (truncated). */
export function fmt6(x: bigint, decimals = 2): string {
  return group(formatScaled(x, 1_000_000n, decimals));
}

export function fmtSigned6(x: bigint, decimals = 2): string {
  const s = fmt6(x, decimals);
  return x > 0n ? "+" + s : s;
}

/** Leverage at 1e6 -> "3.25x". */
export function fmtLeverage(x: bigint): string {
  return group(formatScaled(x, 1_000_000n, 2)) + "x";
}

/** bps (1e4 = 100%) -> "12.34%". */
export function fmtBpsPct(bps: bigint): string {
  return formatScaled(bps, 100n, 2) + "%";
}

/** Unix seconds -> local time string (display only). */
export function fmtTs(ts: bigint): string {
  if (ts <= 0n) return "";
  return new Date(Number(ts) * 1000).toLocaleString();
}

export function shortKey(k: string): string {
  return k.length > 10 ? `${k.slice(0, 4)}...${k.slice(-4)}` : k;
}

/**
 * Parse a user-entered USDC amount ("1250.5") into quote 1e6 without floats.
 * Returns null for anything that is not a plain non-negative decimal with <= 6 places.
 */
export function parseQuote(input: string): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (s === "") return 0n;
  const m = /^(\d+)(?:\.(\d{0,6}))?$/.exec(s);
  if (!m) return null;
  const int = BigInt(m[1]!);
  const frac = BigInt((m[2] ?? "").padEnd(6, "0") || "0");
  const v = int * 1_000_000n + frac;
  return v > (1n << 64n) - 1n ? null : v;
}

export const RULE_LABEL: Record<"QUEUE" | "PRO_RATA_RISK", string> = {
  QUEUE: "QUEUE",
  PRO_RATA_RISK: "PRO-RATA (RISK)",
};
