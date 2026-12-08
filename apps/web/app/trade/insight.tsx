"use client";
// /trade position insights: margin rescue (top up to a target health), distance to liquidation and
// PnL change since your last visit. Display only; the deposit goes through the normal margin path.
import { useEffect, useState } from "react";
import { liquidationDistanceBps, marginToReachHealth, type Side } from "@astraea/core";
import { Button, Stat } from "@/components/ui";
import { fmt, type PositionMetrics } from "./math";
import styles from "./trade.module.css";

const TARGETS: readonly { bps: bigint; label: string }[] = [
  { bps: 15_000n, label: "1.5x" },
  { bps: 20_000n, label: "2x" },
  { bps: 30_000n, label: "3x" },
];

/** Round a quote amount up to whole cents so the deposit always reaches the target. */
const upToCents = (x: bigint) => ((x + 9_999n) / 10_000n) * 10_000n;

/**
 * Margin needed to bring health (equity / maintenance) to 1.5x / 2x / 3x, with one-click deposits.
 * Maintenance does not change with margin, so the amount is exact at the current mark and add-on.
 */
export function MarginRescue({
  metrics,
  walletUsdc,
  disabled,
  onDeposit,
}: {
  metrics: PositionMetrics;
  walletUsdc: bigint | null;
  disabled: string | null;
  onDeposit: (amount: bigint) => void;
}) {
  const rows = TARGETS.map((t) => {
    const need = marginToReachHealth(metrics.equity, metrics.maintenance, t.bps);
    return { ...t, need: need === null ? null : need === 0n ? 0n : upToCents(need) };
  });
  if (rows.every((r) => r.need === null)) return null;
  return (
    <div className={styles.rescue}>
      <div className={styles.rescueHead}>Margin to reach a health of</div>
      <div className={styles.rescueRow}>
        {rows.map((r) => {
          if (r.need === null) return null;
          const short = walletUsdc !== null && r.need > walletUsdc;
          return (
            <Button
              key={r.label}
              variant="ghost"
              disabled={!!disabled || r.need === 0n || short}
              title={short ? "not enough test USDC in the wallet" : r.need === 0n ? "already above this level" : `Deposit ${fmt(r.need)} USDC`}
              onClick={() => onDeposit(r.need!)}
            >
              {r.label}: {r.need === 0n ? "ok" : `+${fmt(r.need)}`}
            </Button>
          );
        })}
      </div>
      <p className={styles.note}>Adds margin only; maintenance (base + add-on) stays the same, so health rises in proportion.</p>
    </div>
  );
}

/** Distance from mark to the liquidation price as a Stat ("12.4% away"). */
export function LiqDistanceStat({ side, mark, liqPrice }: { side: Side; mark: bigint; liqPrice: bigint | null }) {
  const bps = liquidationDistanceBps(side, mark, liqPrice);
  const tone = bps === null ? undefined : bps <= 300n ? "neg" : bps <= 1_000n ? "gold" : undefined;
  return (
    <Stat
      label="Distance to liquidation"
      value={bps === null ? "" : bps <= 0n ? "at / past" : `${fmt(bps, 2, 100n)}%`}
      hint={side === "LONG" ? "price drop that liquidates" : "price rise that liquidates"}
      tone={tone}
    />
  );
}

interface Seen {
  pnl: string;
  at: number;
}
const SEEN_KEY = "astraea.trade.lastSeen";

function readSeen(): Record<string, Seen> {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * Unrealised PnL change since the last visit to this position (stored per position address on this
 * device). The baseline is the PnL when the page was opened; it is refreshed when you leave.
 */
export function SinceLastVisitStat({ positionKey, pnl }: { positionKey: string; pnl: bigint }) {
  const [base, setBase] = useState<Seen | null | undefined>(undefined);
  useEffect(() => {
    setBase(readSeen()[positionKey] ?? null);
  }, [positionKey]);
  useEffect(() => {
    const save = () => {
      const all = readSeen();
      all[positionKey] = { pnl: pnl.toString(), at: Date.now() };
      const keys = Object.keys(all);
      if (keys.length > 50) for (const k of keys.sort((a, b) => all[a]!.at - all[b]!.at).slice(0, keys.length - 50)) delete all[k];
      try {
        localStorage.setItem(SEEN_KEY, JSON.stringify(all));
      } catch {
        /* storage full or blocked: ignore */
      }
    };
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("pagehide", save);
      save();
    };
  }, [positionKey, pnl]);
  if (base === undefined) return null;
  if (base === null) return <Stat label="Since last visit" value="first visit" hint="tracked on this device" />;
  let prev: bigint;
  try {
    prev = BigInt(base.pnl);
  } catch {
    return null;
  }
  const d = pnl - prev;
  const ago = Math.max(0, Math.round((Date.now() - base.at) / 60_000));
  const when = ago < 60 ? `${ago} min ago` : ago < 2_880 ? `${Math.round(ago / 60)} h ago` : `${Math.round(ago / 1_440)} d ago`;
  return <Stat label="uPnL since last visit" value={`${d > 0n ? "+" : ""}${fmt(d)}`} hint={`vs ${when}`} tone={d > 0n ? "pos" : d < 0n ? "neg" : undefined} />;
}
