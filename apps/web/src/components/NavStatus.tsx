"use client";
// Nav extras: the wallet's test-USDC balance and keyboard
// shortcuts 1-7 for the main pages (ignored while typing in a field).
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { TEST_USDC_MINT } from "@/lib/config";
import { fmtScaled } from "@/lib/format";
import { useTokenBalance } from "@/lib/hooks";

const USDC_MINT = TEST_USDC_MINT ? new PublicKey(TEST_USDC_MINT) : null;

export function WalletUsdc() {
  const { publicKey } = useWallet();
  const bal = useTokenBalance(USDC_MINT, publicKey ?? null);
  if (!USDC_MINT || !publicKey) return null;
  return (
    <span className="wallet-bal" title="Test USDC in this wallet">
      {bal.data == null ? "0" : fmtScaled(bal.data, 1_000_000n, 2)} USDC
    </span>
  );
}

export function NavShortcuts({ hrefs }: { hrefs: readonly string[] }) {
  const router = useRouter();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      const i = Number(e.key) - 1;
      if (Number.isInteger(i) && i >= 0 && i < hrefs.length) router.push(hrefs[i]!);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, hrefs]);
  return null;
}
