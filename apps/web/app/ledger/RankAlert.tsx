"use client";
// Browser alert when your wallet or a watched owner moves into the top N of an ADL queue
// (rank 1 = deleveraged first). Compares consecutive ledger refreshes; nothing leaves the browser.
import { notify } from "@/lib/notify";
import { useEffect, useRef, useState } from "react";
import type { PublicKey } from "@solana/web3.js";
import { toast } from "@/lib/journal";

interface BookLike {
  long: { rows: readonly { rank: number; position: { owner: PublicKey } }[] };
  short: { rows: readonly { rank: number; position: { owner: PublicKey } }[] };
}

const KEY = "astraea.ledger.rankAlert";

function load(): { on: boolean; topN: number } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (v && typeof v.on === "boolean" && Number.isInteger(v.topN)) return { on: v.on, topN: Math.min(50, Math.max(1, v.topN)) };
  } catch {
    /* ignore */
  }
  return { on: false, topN: 3 };
}

export function RankAlert({
  books,
  symbolOf,
  owners,
  className,
}: {
  books: Map<string, BookLike | null>;
  symbolOf: Map<string, string>;
  owners: readonly string[];
  className?: string;
}) {
  const [cfg, setCfg] = useState<{ on: boolean; topN: number }>({ on: false, topN: 3 });
  const prev = useRef<Set<string> | null>(null);
  useEffect(() => setCfg(load()), []);
  const save = (c: { on: boolean; topN: number }) => {
    setCfg(c);
    prev.current = null; // new baseline after a change
    try {
      localStorage.setItem(KEY, JSON.stringify(c));
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    if (!cfg.on || owners.length === 0) {
      prev.current = null;
      return;
    }
    const want = new Set(owners);
    const hits = new Map<string, string>();
    for (const [market, book] of books) {
      if (!book) continue;
      for (const [side, rows] of [["long", book.long.rows], ["short", book.short.rows]] as const) {
        for (const r of rows) {
          const o = r.position.owner.toBase58();
          if (r.rank <= cfg.topN && want.has(o)) {
            hits.set(`${market}:${side}:${o}`, `${symbolOf.get(market) ?? market.slice(0, 4)} ${side}: ${o.slice(0, 4)}…${o.slice(-4)} is #${r.rank} in the ADL order`);
          }
        }
      }
    }
    const before = prev.current;
    prev.current = new Set(hits.keys());
    if (before === null) return; // first pass is the baseline
    for (const [k, text] of hits) {
      if (before.has(k)) continue;
      toast({ tone: "error", title: "ADL rank alert", body: text });
      notify("Astraea: ADL rank alert", text);
    }
  }, [books, symbolOf, owners, cfg]);

  return (
    <span className={className} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
      <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
        <input
          type="checkbox"
          checked={cfg.on}
          onChange={async (e) => {
            const on = e.target.checked;
            if (on && "Notification" in window && Notification.permission === "default") await Notification.requestPermission();
            save({ ...cfg, on });
          }}
        />
        Alert when mine / watched enter the top
      </label>
      <input
        type="number"
        min={1}
        max={50}
        value={cfg.topN}
        aria-label="Top N ranks"
        style={{ width: 56 }}
        onChange={(e) => {
          const n = Number.parseInt(e.target.value, 10);
          if (Number.isInteger(n) && n >= 1 && n <= 50) save({ ...cfg, topN: n });
        }}
      />
    </span>
  );
}
