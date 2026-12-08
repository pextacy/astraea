import { QUOTE_SCALE, formatScaled, type ReplayRule } from "@astraea/core";

/** Display metadata for each replay rule (order = REPLAY_RULES). Colors are CSS variables defined per theme in app/globals.css. */
export const RULE_META: Record<ReplayRule, { label: string; short: string; blurb: string; color: string }> = {
  QUEUE_FULL_CLOSE: {
    label: "Naive queue (full close)",
    short: "Naive queue",
    blurb: "Industry baseline: ranked winners are closed in full until the shortfall is covered.",
    color: "var(--rule-naive)",
  },
  QUEUE: {
    label: "Queue (partial)",
    short: "Queue",
    blurb: "Same ranking, but each winner gives up only what is still needed.",
    color: "var(--rule-queue)",
  },
  PRO_RATA_RISK: {
    label: "Pro-rata by risk",
    short: "Pro-rata risk",
    blurb: "Water-filling across all winners, weighted by pnl x leverage.",
    color: "var(--rule-prorata)",
  },
  ASTRAEA: {
    label: "Astraea (pro-rata + risk add-on)",
    short: "Astraea",
    blurb: "Pro-rata risk plus a maintenance add-on driven by the implied ADL probability TWAP.",
    color: "var(--rule-astraea)",
  },
};

function groupThousands(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Quote amount (1e6) -> "12,345.67" (truncated, UI only). */
export function fmtUsd(x: bigint, decimals = 2): string {
  const s = formatScaled(x, QUOTE_SCALE, decimals);
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [i, f] = body.split(".");
  return (neg ? "-" : "") + groupThousands(i ?? "0") + (f !== undefined ? "." + f : "");
}

/** Compact quote amount for axis ticks: 1.2k, 3.4M. UI only. */
export function fmtUsdCompact(x: bigint): string {
  const whole = x / QUOTE_SCALE;
  const neg = whole < 0n;
  const a = neg ? -whole : whole;
  let out: string;
  if (a >= 1_000_000n) out = formatScaled(a, 1_000_000n, 1) + "M";
  else if (a >= 1_000n) out = formatScaled(a, 1_000n, 1) + "k";
  else out = a.toString();
  out = out.replace(/\.0(?=[kM]?$)/, "");
  return (neg ? "-" : "") + out;
}

/** Price (1e6) -> "123.45". */
export function fmtPrice(x: bigint): string {
  return fmtUsd(x, 2);
}

/** Probability (1e6 = 100%) -> "12.34%". */
export function fmtProb(x: bigint): string {
  return formatScaled(x, 10_000n, 2) + "%";
}

/** Base size (1e6) -> "1,234.5". */
export function fmtSize(x: bigint): string {
  return fmtUsd(x, 3);
}

/** Ratio a/b as a percentage with one decimal, integer math. */
export function fmtRatioPct(a: bigint, b: bigint): string {
  if (b === 0n) return "n/a";
  return formatScaled((a * 1000n) / b, 10n, 1) + "%";
}

export function shortKey(key: string): string {
  return key.slice(0, 4) + "..." + key.slice(-4);
}

/** Map a bigint quote amount to a pixel-space number. Display only, never used for money math. */
export function toPx(x: bigint, max: bigint, span: number): number {
  if (max <= 0n) return 0;
  // Scale into 0..1e6 with bigint first so very large values do not lose precision before division.
  const ratio = Number((x * 1_000_000n) / max) / 1_000_000;
  return ratio * span;
}

/** "Nice" axis maximum and ticks for a non-negative bigint quote range. */
export function niceTicks(max: bigint, count = 4): bigint[] {
  if (max <= 0n) return [0n];
  const raw = (max + BigInt(count) - 1n) / BigInt(count);
  let mag = 1n;
  while (mag * 10n <= raw) mag *= 10n;
  let step = mag;
  for (const m of [1n, 2n, 5n, 10n]) {
    if (mag * m >= raw) {
      step = mag * m;
      break;
    }
  }
  const ticks: bigint[] = [];
  for (let v = 0n; v < max + step; v += step) {
    ticks.push(v);
    if (v >= max) break;
  }
  return ticks;
}

export function fmtSecs(t: bigint): string {
  const s = t < 0n ? -t : t;
  const h = s / 3600n;
  const m = (s % 3600n) / 60n;
  const sec = s % 60n;
  const mm = m.toString().padStart(2, "0");
  const ss = sec.toString().padStart(2, "0");
  return (t < 0n ? "-" : "") + (h > 0n ? `${h}h${mm}m` : `${m}m${ss}s`);
}
