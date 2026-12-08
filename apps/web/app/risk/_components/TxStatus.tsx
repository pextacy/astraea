"use client";
import { explorerUrl } from "@/lib/config";
import { shortKey } from "@/lib/format";
import styles from "../risk.module.css";

export type TxState = { kind: "idle" } | { kind: "pending"; label: string } | { kind: "ok"; label: string; sig: string } | { kind: "error"; label: string; message: string };

export function TxStatus({ state }: { state: TxState }) {
  if (state.kind === "idle") return null;
  if (state.kind === "pending") return <p className={styles.muted}>{state.label}: waiting for wallet and confirmation...</p>;
  if (state.kind === "error")
    return (
      <p className={styles.error} role="alert">
        {state.label} failed. {state.message}
      </p>
    );
  return (
    <p className={styles.ok} role="status">
      {state.label} confirmed.{" "}
      <a href={explorerUrl("tx", state.sig)} target="_blank" rel="noreferrer">
        {shortKey(state.sig, 6)}
      </a>
    </p>
  );
}
