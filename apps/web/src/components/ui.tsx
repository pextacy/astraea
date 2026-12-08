"use client";
// Small presentational primitives shared by all pages. Styling lives in app/globals.css.
import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";
import type { PublicKey } from "@solana/web3.js";
import { explorerUrl, MARKET_NAMES, MARKET_SYMBOLS } from "@/lib/config";
import { fmtProb, shortKey } from "@/lib/format";
import { copyText } from "@/lib/prefs";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export function PageHeader({ eyebrow, title, children }: { eyebrow?: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-header">
      {eyebrow && <div className="eyebrow">{eyebrow}</div>}
      <h1 className="page-title">{title}</h1>
      {children && <p className="page-lede">{children}</p>}
    </div>
  );
}

export function Card({ title, aside, children, className }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("card", className)}>
      {(title || aside) && (
        <header className="card-head">
          {title && <h2 className="card-title">{title}</h2>}
          {aside && <div className="card-aside">{aside}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, hint, tone }: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: "pos" | "neg" | "gold" | "muted" }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className={cx("stat-value num", tone)}>{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

export function StatGrid({ children }: { children: ReactNode }) {
  return <div className="stat-grid">{children}</div>;
}

export function Badge({ children, tone = "default", title }: { children: ReactNode; tone?: "default" | "gold" | "pos" | "neg" | "warn"; title?: string }) {
  return (
    <span className={cx("badge", tone !== "default" && `badge-${tone}`)} title={title}>
      {children}
    </span>
  );
}

export function Button({ variant = "primary", className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "long" | "short" }) {
  return <button {...rest} className={cx("btn", `btn-${variant}`, className)} />;
}

export function Field({ label, hint, suffix, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: ReactNode; hint?: ReactNode; suffix?: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="field-box">
        <input {...rest} className="field-input num" />
        {suffix && <span className="field-suffix">{suffix}</span>}
      </span>
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

/** Segmented toggle (e.g. LONG / SHORT, YES / NO). */
export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: readonly { value: T; label: ReactNode; tone?: "pos" | "neg" }[]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          className={cx("segment", o.value === value && "on", o.tone)}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Perp market picker over MARKET_SYMBOLS: one quiet dropdown ("HYPE-PERP · Hyperliquid"). */
export function MarketPicker({ value, onChange, symbols = MARKET_SYMBOLS }: { value: string; onChange: (s: string) => void; symbols?: readonly string[] }) {
  return (
    <select className="market-select" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Market">
      {symbols.map((s) => (
        <option key={s} value={s}>
          {MARKET_NAMES[s] ? `${s} · ${MARKET_NAMES[s]}` : s}
        </option>
      ))}
    </select>
  );
}

/** Shortened address linking to the Solana explorer. */
export function Address({ value, kind = "address", chars = 4 }: { value: PublicKey | string; kind?: "address" | "tx"; chars?: number }) {
  const s = typeof value === "string" ? value : value.toBase58();
  return (
    <span className="address-wrap">
      <a className="address num" href={explorerUrl(kind, s)} target="_blank" rel="noreferrer" title={s}>
        {shortKey(s, chars)}
      </a>
      <CopyButton text={s} label={kind === "tx" ? "Copy signature" : "Copy address"} />
    </span>
  );
}

/** Small copy-to-clipboard icon button; shows a check mark for 1.5 s after copying. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="copy-btn"
      aria-label={label}
      title={label}
      onClick={async () => {
        if (await copyText(text)) {
          setDone(true);
          setTimeout(() => setDone(false), 1_500);
        }
      }}
    >
      {done ? (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M3 8.5l3.2 3L13 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
          <path d="M10.5 3.5V3a1 1 0 0 0-1-1H3.5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      )}
    </button>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error" | "ok"; children: ReactNode }) {
  return <div className={cx("notice", `notice-${tone}`)}>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return (
    <span className="spinner" role="status" aria-label={label}>
      <span className="spinner-ring" aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Probability bar for a 1e6-scaled probability, with an optional threshold marker (e.g. P0 = 2%).
 * The bar is linear from 0 to `maxScale1e6` (e.g. pass 100_000n to zoom on the 0-10% tail); values above are pinned.
 */
export function ProbabilityBar({ p1e6, threshold1e6, maxScale1e6 = 1_000_000n, label }: { p1e6: bigint | null; threshold1e6?: bigint; maxScale1e6?: bigint; label?: ReactNode }) {
  const pct = (x: bigint) => {
    const c = x > maxScale1e6 ? maxScale1e6 : x < 0n ? 0n : x;
    return Number((c * 10_000n) / maxScale1e6) / 100; // display-only percentage
  };
  return (
    <div className="probbar">
      <div className="probbar-head">
        <span className="probbar-label">{label ?? "Implied probability"}</span>
        <span className="probbar-value num">{p1e6 == null ? "" : fmtProb(p1e6)}</span>
      </div>
      <div className="probbar-track">
        {p1e6 != null && <div className={cx("probbar-fill", threshold1e6 != null && p1e6 > threshold1e6 && "hot")} style={{ width: `${pct(p1e6)}%` }} />}
        {threshold1e6 != null && <div className="probbar-mark" style={{ left: `${pct(threshold1e6)}%` }} title={`threshold ${fmtProb(threshold1e6)}`} />}
      </div>
    </div>
  );
}

/** Long / short colored side tag. */
export function SideTag({ side }: { side: "LONG" | "SHORT" }) {
  return <span className={cx("side-tag", side === "LONG" ? "pos" : "neg")}>{side}</span>;
}

/** Two-column key / value list. */
export function KeyValues({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="kv">
      {rows.map(([k, v], i) => (
        <div key={i} className="kv-row">
          <dt>{k}</dt>
          <dd className="num">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
