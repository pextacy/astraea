"use client";
// App-wide overlays: transaction toasts, offline banner, command palette (Ctrl/Cmd+K) and the
// keyboard shortcut help ("?"). Mounted once in the root layout.
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MARKET_SYMBOLS, explorerUrl } from "@/lib/config";
import { onToast, type Toast } from "@/lib/journal";

const TOAST_MS = 7_000;

export function Toasts() {
  const [items, setItems] = useState<Toast[]>([]);
  useEffect(
    () =>
      onToast((t) => {
        setItems((xs) => [...xs.slice(-3), t]);
        setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== t.id)), TOAST_MS);
      }),
    [],
  );
  if (items.length === 0) return null;
  return (
    <div className="toasts" role="region" aria-label="Notifications" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast toast-${t.tone}`}>
          <div className="toast-title">{t.title}</div>
          {t.body && <div className="toast-body">{t.body.length > 220 ? `${t.body.slice(0, 220)}…` : t.body}</div>}
          {t.signature && (
            <a className="toast-link" href={explorerUrl("tx", t.signature)} target="_blank" rel="noreferrer">
              View transaction
            </a>
          )}
          <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => setItems((xs) => xs.filter((x) => x.id !== t.id))}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

interface Command {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
}

export const PAGES: readonly { href: string; label: string }[] = [
  { href: "/", label: "Home" },
  { href: "/trade", label: "Trade" },
  { href: "/markets", label: "Markets: all perps at a glance" },
  { href: "/ledger", label: "ADL ledger" },
  { href: "/risk", label: "ADL-risk markets" },
  { href: "/replay", label: "Crash replay" },
  { href: "/portfolio", label: "Portfolio" },
  { href: "/stats", label: "Stats" },
  { href: "/tools", label: "Calculators" },
  { href: "/learn", label: "Learn: how ADL works" },
  { href: "/activity", label: "Activity (your transactions)" },
  { href: "/system", label: "System status" },
];

const SHORTCUTS: [string, string][] = [
  ["Ctrl/⌘ K", "Command palette"],
  ["1 to 7", "Home, Trade, Markets, Ledger, Risk, Replay, Portfolio"],
  ["?", "This help"],
  ["Esc", "Close a dialog"],
];

export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const commands = useMemo<Command[]>(() => {
    const go = (href: string) => () => router.push(href);
    return [
      ...PAGES.map((p) => ({ id: `page:${p.href}`, label: p.label, hint: p.href, run: go(p.href) })),
      ...MARKET_SYMBOLS.flatMap((s) => [
        { id: `trade:${s}`, label: `Trade ${s}`, hint: "/trade", run: go(`/trade?market=${encodeURIComponent(s)}`) },
        { id: `risk:${s}`, label: `ADL-risk market for ${s}`, hint: "/risk", run: go(`/risk?market=${encodeURIComponent(s)}`) },
      ]),
      { id: "help", label: "Keyboard shortcuts", hint: "?", run: () => setHelp(true) },
    ];
  }, [router]);

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return commands.filter((c) => words.every((w) => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(w)));
  }, [commands, q]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        setQ("");
        setSel(0);
        return;
      }
      if (e.key === "Escape") {
        setOpen(false);
        setHelp(false);
        return;
      }
      if (e.key === "?" && !isTyping(e.target) && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        setHelp((h) => !h);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  const choose = (c: Command | undefined) => {
    if (!c) return;
    setOpen(false);
    c.run();
  };

  return (
    <>
      {open && (
        <div className="overlay" onClick={() => setOpen(false)}>
          <div className="palette" role="dialog" aria-label="Command palette" onClick={(e) => e.stopPropagation()}>
            <input
              ref={inputRef}
              className="palette-input"
              placeholder="Go to a page or market…"
              value={q}
              aria-label="Search commands"
              onChange={(e) => {
                setQ(e.target.value);
                setSel(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSel((i) => Math.min(i + 1, shown.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSel((i) => Math.max(i - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  choose(shown[sel]);
                }
              }}
            />
            <ul className="palette-list" role="listbox">
              {shown.length === 0 && <li className="palette-empty">No match</li>}
              {shown.map((c, i) => (
                <li
                  key={c.id}
                  role="option"
                  aria-selected={i === sel}
                  className={i === sel ? "palette-item on" : "palette-item"}
                  onMouseEnter={() => setSel(i)}
                  onClick={() => choose(c)}
                >
                  <span>{c.label}</span>
                  {c.hint && <span className="palette-hint">{c.hint}</span>}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {help && (
        <div className="overlay" onClick={() => setHelp(false)}>
          <div className="palette" role="dialog" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
            <h2 className="card-title" style={{ padding: "14px 16px 4px" }}>
              Keyboard shortcuts
            </h2>
            <dl className="kv" style={{ padding: "0 16px 16px" }}>
              {SHORTCUTS.map(([k, v]) => (
                <div key={k} className="kv-row">
                  <dt>
                    <kbd className="kbd">{k}</kbd>
                  </dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}
    </>
  );
}
