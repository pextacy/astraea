"use client";
// /activity: the local transaction journal (src/lib/journal.ts). Statuses of pending or failed
// entries can be re-checked on chain; the list filters by status and text, exports as CSV or JSON
// and can be cleared.
import { useMemo, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { Address, Badge, Button, Card, Empty, Notice, PageHeader } from "@/components/ui";
import { clearJournal, patchJournal, useJournal, type JournalStatus } from "@/lib/journal";
import { downloadText, stamp, toCsv, toJson } from "@/lib/csv";
import { fmtDateMs } from "@/lib/format";

type StatusFilter = "all" | JournalStatus;
const FILTERS: StatusFilter[] = ["all", "pending", "confirmed", "failed"];

const TONE: Record<JournalStatus, "pos" | "neg" | "warn"> = { confirmed: "pos", failed: "neg", pending: "warn" };

export function ActivityView() {
  const entries = useJournal();
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [onlyMine, setOnlyMine] = useState(false);
  const [checking, setChecking] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const [status, setStatus] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");

  const mine = useMemo(() => (onlyMine && publicKey ? entries.filter((e) => e.wallet === publicKey.toBase58()) : entries), [entries, onlyMine, publicKey]);
  const counts = useMemo(() => {
    const c = { confirmed: 0, failed: 0, pending: 0 };
    for (const e of mine) c[e.status] += 1;
    return c;
  }, [mine]);
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return mine.filter(
      (e) =>
        (status === "all" || e.status === status) &&
        words.every((w) => `${e.label} ${e.signature ?? ""} ${e.page} ${e.wallet ?? ""} ${e.error ?? ""}`.toLowerCase().includes(w)),
    );
  }, [mine, status, query]);

  const recheck = async () => {
    const withSig = shown.filter((e) => e.signature && e.status !== "confirmed");
    if (withSig.length === 0) return setMsg("Nothing to re-check: every entry with a signature is confirmed.");
    setChecking(true);
    setMsg(null);
    try {
      const sigs = withSig.map((e) => e.signature!);
      const res = await connection.getSignatureStatuses(sigs, { searchTransactionHistory: true });
      const patches = withSig.flatMap((e, i): { id: string; status: JournalStatus; error: string | null }[] => {
        const st = res.value[i];
        if (!st) return [];
        if (st.err) return [{ id: e.id, status: "failed", error: JSON.stringify(st.err) }];
        if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return [{ id: e.id, status: "confirmed", error: null }];
        return [];
      });
      patchJournal(patches);
      setMsg(`Re-checked ${withSig.length} transaction(s); ${patches.length} updated.`);
    } catch (e) {
      setMsg(`RPC error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setChecking(false);
    }
  };

  const exportCsv = () =>
    downloadText(
      `astraea-activity-${stamp()}.csv`,
      toCsv(
        ["time_utc", "label", "status", "signature", "wallet", "page", "error"],
        shown.map((e) => [new Date(e.ts).toISOString(), e.label, e.status, e.signature, e.wallet, e.page, e.error]),
      ),
    );

  const exportJson = () => downloadText(`astraea-activity-${stamp()}.json`, toJson(shown), "application/json");

  return (
    <div className="stack">
      <PageHeader title="Activity">
        Transactions sent from this browser, with status and signature. This list is stored only on your device.
      </PageHeader>
      <Card
        title={`${shown.length} transaction${shown.length === 1 ? "" : "s"}`}
        aside={
          <span className="row">
            <Badge tone="pos">{counts.confirmed} confirmed</Badge>
            <Badge tone="neg">{counts.failed} failed</Badge>
            {counts.pending > 0 && <Badge tone="warn">{counts.pending} pending</Badge>}
          </span>
        }
      >
        <div className="row" style={{ marginBottom: 12, flexWrap: "wrap" }}>
          <div className="row" role="group" aria-label="Filter by status">
            {FILTERS.map((f) => (
              <button key={f} type="button" className={status === f ? "chip-btn on" : "chip-btn"} aria-pressed={status === f} onClick={() => setStatus(f)}>
                {f === "all" ? `All (${mine.length})` : `${f} (${counts[f]})`}
              </button>
            ))}
          </div>
          <input
            className="input"
            style={{ maxWidth: 260 }}
            type="search"
            placeholder="Search action, signature, page…"
            aria-label="Search transactions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="row" style={{ marginBottom: 12 }}>
          {publicKey && (
            <label className="row" style={{ fontSize: 13 }}>
              <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} /> Only the connected wallet
            </label>
          )}
          <Button variant="ghost" disabled={checking || shown.length === 0} onClick={() => void recheck()}>
            {checking ? "Checking…" : "Re-check statuses"}
          </Button>
          <Button variant="ghost" disabled={shown.length === 0} onClick={exportCsv}>
            Export CSV
          </Button>
          <Button variant="ghost" disabled={shown.length === 0} onClick={exportJson}>
            Export JSON
          </Button>
          <Button
            variant="ghost"
            disabled={entries.length === 0}
            onClick={() => {
              if (window.confirm("Clear the whole activity list in this browser?")) clearJournal();
            }}
          >
            Clear
          </Button>
        </div>
        {msg && <Notice>{msg}</Notice>}
        {shown.length === 0 ? (
          <Empty>
            {mine.length > 0
              ? "No transaction matches this filter."
              : "No transactions yet. Trades, deposits, risk-market buys and LP actions you send will appear here."}
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Action</th>
                  <th>Status</th>
                  <th>Signature</th>
                  <th>Wallet</th>
                  <th>Page</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((e) => (
                  <tr key={e.id}>
                    <td className="num">{fmtDateMs(e.ts, true)}</td>
                    <td>
                      {e.label}
                      {e.error && (
                        <div className="muted" style={{ fontSize: 12, whiteSpace: "normal", maxWidth: 420 }}>
                          {e.error.length > 160 ? `${e.error.slice(0, 160)}…` : e.error}
                        </div>
                      )}
                    </td>
                    <td>
                      <Badge tone={TONE[e.status]}>{e.status}</Badge>
                    </td>
                    <td>{e.signature ? <Address value={e.signature} kind="tx" chars={6} /> : <span className="muted">none</span>}</td>
                    <td>{e.wallet ? <Address value={e.wallet} /> : ""}</td>
                    <td className="muted">{e.page}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
