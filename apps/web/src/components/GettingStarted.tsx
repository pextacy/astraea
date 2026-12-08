"use client";
// Home-page checklist for a first visit: connect, get test USDC, open a position, check its ADL
// rank, hedge with YES. Steps tick from chain state (balance, position accounts) and, for the hedge,
// from this browser's transaction journal. Hidden once dismissed.
import { useEffect, useState } from "react";
import Link from "next/link";
import { PublicKey } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { TEST_USDC_MINT } from "@/lib/config";
import { usePoll, useProgram, useTokenBalance } from "@/lib/hooks";
import { useJournal } from "@/lib/journal";

const USDC_MINT = TEST_USDC_MINT ? new PublicKey(TEST_USDC_MINT) : null;
const DISMISS_KEY = "astraea.gettingStarted.dismissed";
/** Position: discriminator(8) | market(32) | owner(32); size u64 follows the owner. */
const POS_OWNER_OFFSET = 40;

export function GettingStarted() {
  const { publicKey, connected } = useWallet();
  const { program } = useProgram();
  const bal = useTokenBalance(USDC_MINT, publicKey ?? null);
  const journal = useJournal();
  const [dismissed, setDismissed] = useState(true);
  useEffect(() => setDismissed(localStorage.getItem(DISMISS_KEY) === "1"), []);

  const positions = usePoll(
    publicKey ? `gs-positions:${publicKey.toBase58()}` : null,
    async () => {
      const all = await program.account.position.all([{ memcmp: { offset: POS_OWNER_OFFSET, bytes: publicKey!.toBase58() } }]);
      return { accounts: all.length, open: all.filter((p) => BigInt((p.account as { size: { toString(): string } }).size.toString()) > 0n).length };
    },
    30_000,
  );

  if (dismissed) return null;
  const me = publicKey?.toBase58() ?? null;
  const hasUsdc = (bal.data ?? 0n) > 0n || (positions.data?.accounts ?? 0) > 0;
  const hasOpen = (positions.data?.open ?? 0) > 0;
  const hedged = journal.some((e) => e.status === "confirmed" && e.label.startsWith("Buy YES") && (me === null || e.wallet === me));
  const steps: { done: boolean; title: string; body: string; href?: string; cta?: string }[] = [
    { done: connected, title: "Connect a wallet", body: "Any Solana wallet. Nothing here uses real money." },
    { done: connected && hasUsdc, title: "Get 1,000 test USDC", body: "From the onchain faucet, once every 12 hours.", href: "/trade", cta: "Open the faucet" },
    { done: connected && hasOpen, title: "Open a position", body: "Isolated margin, with health and liquidation price shown live.", href: "/trade", cta: "Open a position" },
    { done: false, title: "Find your ADL rank", body: "See where a winning position sits in the deleveraging order.", href: me ? `/ledger?owner=${me}` : "/ledger", cta: "Find my rank" },
    { done: hedged, title: "Hedge with YES", body: "YES on the 24h risk market pays out if ADL triggers.", href: "/risk", cta: "Buy YES" },
  ];
  const doneCount = steps.filter((s) => s.done).length;

  return (
    <section aria-labelledby="gs-title" style={{ marginTop: 40 }}>
      <div className="section-head" style={{ marginTop: 0 }}>
        <h2 id="gs-title" className="section-title">
          Getting started <span className="muted" style={{ fontWeight: 400 }}>{doneCount} of {steps.length}</span>
        </h2>
        <button
          type="button"
          className="footer-link"
          onClick={() => {
            localStorage.setItem(DISMISS_KEY, "1");
            setDismissed(true);
          }}
        >
          Hide
        </button>
      </div>
      <ol className="steps">
        {steps.map((s) => (
          <li key={s.title} className={s.done ? "step done" : "step"}>
            <span className="step-title">{s.title}</span>
            <span className="step-body">{s.body}</span>
            {s.href && !s.done && <Link href={s.href}>{s.cta}</Link>}
          </li>
        ))}
      </ol>
    </section>
  );
}
