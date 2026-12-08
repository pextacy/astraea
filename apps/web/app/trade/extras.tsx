"use client";
// /trade side panels: the viewer's live ADL rank, recent transactions on their position, an opt-in
// browser alert when position health gets close to liquidation, and the mark price in the tab title.
import { notify } from "@/lib/notify";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useConnection } from "@solana/wallet-adapter-react";
import type { ConfirmedSignatureInfo, PublicKey } from "@solana/web3.js";
import { Address, Card, Empty, Spinner } from "@/components/ui";
import { loadSnapshot } from "../ledger/data";
import { buildMarketBook } from "../ledger/ranking";

const RANK_POLL_MS = 20_000;

interface RankInfo {
  rank: number;
  of: number;
  side: "LONG" | "SHORT";
  rule: string;
}

/** Where the viewer's position sits in its market's ADL order (null = not exposed / no position). */
export function AdlRankCard({ symbol, owner }: { symbol: string; owner: PublicKey | null }) {
  const { connection } = useConnection();
  const [info, setInfo] = useState<RankInfo | null | "loading">("loading");

  useEffect(() => {
    if (!owner) {
      setInfo(null);
      return;
    }
    let alive = true;
    const load = async () => {
      try {
        const snap = await loadSnapshot(connection, [symbol]);
        const market = snap.markets.find((m) => m.symbol === symbol);
        if (!market) return alive && setInfo(null);
        const book = buildMarketBook(market, snap.positionsByMarket.get(market.address.toBase58()) ?? [], 0n);
        for (const side of [book.long, book.short]) {
          const row = side.rows.find((r) => r.position.owner.equals(owner));
          if (row) return alive && setInfo({ rank: row.rank, of: side.rows.length, side: side.side, rule: market.adlRule });
        }
        if (alive) setInfo(null);
      } catch {
        if (alive) setInfo(null);
      }
    };
    void load();
    const id = setInterval(() => void load(), RANK_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [connection, symbol, owner]);

  if (!owner) return null;
  return (
    <Card title="Your ADL rank">
      {info === "loading" ? (
        <Spinner label="Ranking positions" />
      ) : info === null ? (
        <Empty>Not exposed: only positions in profit can be deleveraged.</Empty>
      ) : (
        <p>
          <strong>
            #{info.rank} of {info.of}
          </strong>{" "}
          profitable {info.side.toLowerCase()} positions under {info.rule === "QUEUE" ? "Queue" : "pro-rata"}.{" "}
          {info.rule === "QUEUE" && info.rank <= 3 ? "You are near the front of the queue; consider YES on the risk market as insurance. " : ""}
          <Link href={`/ledger/?owner=${owner.toBase58()}`}>Open in ledger</Link>
          {" · "}
          <Link href={`/risk/?market=${symbol}`}>Hedge on /risk</Link>
        </p>
      )}
    </Card>
  );
}

/** Recent transactions that touched the viewer's position account. */
export function PositionHistory({ position }: { position: PublicKey | null }) {
  const { connection } = useConnection();
  const [rows, setRows] = useState<ConfirmedSignatureInfo[] | null>(null);
  const key = position?.toBase58() ?? "";

  useEffect(() => {
    if (!position) return;
    let alive = true;
    const load = async () => {
      try {
        const sigs = await connection.getSignaturesForAddress(position, { limit: 15 }, "confirmed");
        if (alive) setRows(sigs);
      } catch {
        if (alive) setRows([]);
      }
    };
    void load();
    const id = setInterval(() => void load(), RANK_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, key]);

  if (!position) return null;
  return (
    <Card title="Recent activity">
      {rows === null ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Empty>No transactions on this position yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Result</th>
              <th>Transaction</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.signature}>
                <td>{r.blockTime ? new Date(r.blockTime * 1000).toLocaleString() : ""}</td>
                <td>{r.err ? "failed" : "ok"}</td>
                <td>
                  <Address value={r.signature} kind="tx" chars={6} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** Health (1e4 = 1.0x equity / maintenance) below which the alert fires. */
const ALERT_HEALTH = 12_000n;

/**
 * Opt-in browser notification when health drops below 1.2x. Fires once per crossing and re-arms
 * after health recovers above the threshold.
 */
export function HealthAlert({ health, symbol }: { health: bigint | null; symbol: string }) {
  const [enabled, setEnabled] = useState(false);
  const armed = useRef(true);
  const supported = typeof window !== "undefined" && "Notification" in window;

  useEffect(() => {
    if (!enabled || health === null) return;
    if (health < ALERT_HEALTH && armed.current) {
      armed.current = false;
      notify(`Astraea ${symbol}: position near liquidation`, `Health ${(Number(health) / 10_000).toFixed(2)}x. Add margin or reduce size.`);
    } else if (health >= ALERT_HEALTH) {
      armed.current = true;
    }
  }, [enabled, health, symbol]);

  if (!supported) return null;
  return (
    <label className="muted" style={{ fontSize: 13, display: "inline-flex", gap: 6, alignItems: "center" }}>
      <input
        type="checkbox"
        checked={enabled}
        onChange={async (e) => {
          if (!e.target.checked) return setEnabled(false);
          const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
          setEnabled(perm === "granted");
        }}
      />
      Alert me below 1.2x health (keep this tab open)
    </label>
  );
}

/** Puts the mark price in the browser tab title while /trade is open. */
export function useMarkTitle(symbol: string, markText: string | null) {
  useEffect(() => {
    const prev = document.title;
    if (markText) document.title = `${markText} ${symbol} · Astraea`;
    return () => {
      document.title = prev;
    };
  }, [symbol, markText]);
}
