"use client";
// Footer "Settings" panel: custom RPC endpoint (checked before saving), block explorer, priority fee,
// theme, refresh speed, time zone (local / UTC), trade confirmation; export / import / reset of the saved settings.

import { useRef, useState } from "react";
import { Connection } from "@solana/web3.js";
import { DEFAULT_RPC_URL } from "@/lib/config";
import { downloadText, stamp } from "@/lib/csv";
import {
  MAX_PRIORITY_FEE,
  SETTINGS,
  parseSettingsJson,
  resetSettings,
  saveSettings,
  type Explorer,
  type PollSpeed,
  type Settings,
  type Theme,
  type TimeZoneMode,
} from "@/lib/settings";

export function SettingsPanel() {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Settings>(SETTINGS);
  const [feeStr, setFeeStr] = useState(String(SETTINGS.priorityFeeMicroLamports));
  const [msg, setMsg] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const importFile = async (file: File) => {
    setMsg(null);
    try {
      const next = parseSettingsJson(await file.text());
      setDraft(next);
      setFeeStr(String(next.priorityFeeMicroLamports));
      setMsg("Imported. Review and press Save to apply.");
    } catch (e) {
      setMsg(`Could not read that file: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const save = async () => {
    setMsg(null);
    const fee = Number(feeStr);
    if (!Number.isInteger(fee) || fee < 0 || fee > MAX_PRIORITY_FEE) return setMsg(`Priority fee must be a whole number from 0 to ${MAX_PRIORITY_FEE}.`);
    const rpc = draft.rpcUrl.trim();
    if (rpc) {
      if (!/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$))/.test(rpc)) return setMsg("The RPC URL must use https:// (http:// only for localhost).");
      setChecking(true);
      try {
        const [mine, ref] = await Promise.all([new Connection(rpc, "confirmed").getGenesisHash(), new Connection(DEFAULT_RPC_URL, "confirmed").getGenesisHash()]);
        if (mine !== ref) return setMsg("That RPC serves a different cluster than this app (genesis hash differs).");
      } catch (e) {
        return setMsg(`Could not reach that RPC: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setChecking(false);
      }
    }
    saveSettings({ ...draft, rpcUrl: rpc, priorityFeeMicroLamports: fee });
    window.location.reload();
  };

  if (!open) {
    return (
      <button type="button" className="footer-link" onClick={() => setOpen(true)}>
        Settings
      </button>
    );
  }
  return (
    <div className="settings-panel" role="dialog" aria-label="Settings">
      <label>
        RPC endpoint
        <input
          className="input"
          placeholder={DEFAULT_RPC_URL}
          value={draft.rpcUrl}
          onChange={(e) => setDraft({ ...draft, rpcUrl: e.target.value })}
          spellCheck={false}
        />
      </label>
      <label>
        Block explorer
        <select className="input" value={draft.explorer} onChange={(e) => setDraft({ ...draft, explorer: e.target.value as Explorer })}>
          <option value="solana">Solana Explorer</option>
          <option value="solscan">Solscan</option>
          <option value="solanafm">SolanaFM</option>
        </select>
      </label>
      <label>
        Priority fee (micro-lamports per compute unit)
        <input className="input" inputMode="numeric" value={feeStr} onChange={(e) => setFeeStr(e.target.value)} />
      </label>
      <label>
        Theme
        <select className="input" value={draft.theme} onChange={(e) => setDraft({ ...draft, theme: e.target.value as Theme })}>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </label>
      <label>
        Refresh speed
        <select className="input" value={draft.pollSpeed} onChange={(e) => setDraft({ ...draft, pollSpeed: e.target.value as PollSpeed })}>
          <option value="fast">Fast (2.5 s, more RPC load)</option>
          <option value="normal">Normal (5 s)</option>
          <option value="slow">Slow (15 s, public RPC friendly)</option>
        </select>
      </label>
      <label>
        Times
        <select className="input" value={draft.timeZone} onChange={(e) => setDraft({ ...draft, timeZone: e.target.value as TimeZoneMode })}>
          <option value="local">Local time ({Intl.DateTimeFormat().resolvedOptions().timeZone || "browser"})</option>
          <option value="utc">UTC</option>
        </select>
      </label>
      <label style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <input type="checkbox" checked={draft.confirmTrades} onChange={(e) => setDraft({ ...draft, confirmTrades: e.target.checked })} />
        Confirm every trade (trades at 5x or more always ask)
      </label>
      {msg && <div className={msg.startsWith("Imported") ? "notice notice-ok" : "notice notice-error"}>{msg}</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" className="btn btn-primary" disabled={checking} onClick={() => void save()}>
          {checking ? "Checking RPC..." : "Save and reload"}
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            setDraft(SETTINGS);
            setFeeStr(String(SETTINGS.priorityFeeMicroLamports));
            setMsg(null);
            setOpen(false);
          }}
        >
          Cancel
        </button>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="footer-link" onClick={() => downloadText(`astraea-settings-${stamp()}.json`, JSON.stringify(SETTINGS, null, 2), "application/json")}>
          Export settings
        </button>
        <button type="button" className="footer-link" onClick={() => fileRef.current?.click()}>
          Import settings
        </button>
        <button
          type="button"
          className="footer-link"
          onClick={() => {
            if (!window.confirm("Reset every setting to its default and reload?")) return;
            resetSettings();
            window.location.reload();
          }}
        >
          Reset to defaults
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void importFile(f);
            e.target.value = "";
          }}
        />
      </div>
      <p className="muted" style={{ fontSize: 12 }}>Saved in this browser only. Leave the RPC empty to use the default.</p>
    </div>
  );
}
