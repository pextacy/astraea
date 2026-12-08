"use client";
// Local transaction journal and toast bus. Every transaction this app sends is recorded here
// (localStorage, this browser only) so /activity can list it, and announced to the toast stack.
import { useEffect, useState } from "react";

export type JournalStatus = "pending" | "confirmed" | "failed";

export interface JournalEntry {
  /** Local id (signature once known). */
  id: string;
  label: string;
  signature: string | null;
  status: JournalStatus;
  error: string | null;
  /** Unix ms. */
  ts: number;
  /** Page the transaction was sent from. */
  page: string;
  wallet: string | null;
}

export interface Toast {
  id: string;
  tone: "info" | "ok" | "error";
  title: string;
  body?: string;
  signature?: string | null;
}

const KEY = "astraea.journal";
const MAX_ENTRIES = 200;
const JOURNAL_EVENT = "astraea:journal";
const TOAST_EVENT = "astraea:toast";

export function readJournal(): JournalEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? (v as JournalEntry[]).filter((e) => e && typeof e.id === "string") : [];
  } catch {
    return [];
  }
}

function writeJournal(entries: JournalEntry[]): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch {
    // storage full or unavailable: the journal is best effort
  }
  window.dispatchEvent(new Event(JOURNAL_EVENT));
}

export function clearJournal(): void {
  writeJournal([]);
}

/** Update entries by id (used by /activity after re-checking statuses on chain). */
export function patchJournal(patches: { id: string; status: JournalStatus; error?: string | null }[]): void {
  const byId = new Map(patches.map((p) => [p.id, p]));
  writeJournal(readJournal().map((e) => (byId.has(e.id) ? { ...e, status: byId.get(e.id)!.status, error: byId.get(e.id)!.error ?? e.error } : e)));
}

export function toast(t: Omit<Toast, "id">): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<Toast>(TOAST_EVENT, { detail: { ...t, id: `${Date.now()}-${Math.random().toString(36).slice(2)}` } }));
}

/**
 * Start tracking one transaction. Call `sent(sig)` once the wallet returned a signature, then
 * `done()` or `failed(message)`. Each step updates the journal; the end shows a toast.
 */
export function trackTx(label: string, wallet: string | null) {
  const id = `local-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let current: JournalEntry = {
    id,
    label,
    signature: null,
    status: "pending",
    error: null,
    ts: Date.now(),
    page: typeof window === "undefined" ? "" : window.location.pathname,
    wallet,
  };
  const save = (next: Partial<JournalEntry>) => {
    const prevId = current.id;
    current = { ...current, ...next };
    const rest = readJournal().filter((e) => e.id !== prevId);
    writeJournal([current, ...rest]);
  };
  save({});
  return {
    sent(signature: string) {
      save({ signature, id: signature });
    },
    done() {
      save({ status: "confirmed" });
      toast({ tone: "ok", title: `${label}: confirmed`, signature: current.signature });
    },
    failed(message: string) {
      // A wallet rejection before any signature is not worth keeping in the journal.
      if (!current.signature && /reject|cancel|declin/i.test(message)) {
        writeJournal(readJournal().filter((e) => e.id !== current.id));
        toast({ tone: "info", title: `${label}: cancelled` });
        return;
      }
      save({ status: "failed", error: message });
      toast({ tone: "error", title: `${label}: failed`, body: message, signature: current.signature });
    },
  };
}

/** Live journal (updates when any tab of this app changes it). */
export function useJournal(): JournalEntry[] {
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  useEffect(() => {
    const load = () => setEntries(readJournal());
    load();
    const onStorage = (e: StorageEvent) => e.key === KEY && load();
    window.addEventListener(JOURNAL_EVENT, load);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(JOURNAL_EVENT, load);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  return entries;
}

export function onToast(cb: (t: Toast) => void): () => void {
  const h = (e: Event) => cb((e as CustomEvent<Toast>).detail);
  window.addEventListener(TOAST_EVENT, h);
  return () => window.removeEventListener(TOAST_EVENT, h);
}
