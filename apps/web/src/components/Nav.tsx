"use client";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Wordmark } from "./Logo";
import { NavShortcuts, WalletUsdc } from "./NavStatus";

// The wallet button reads browser-only wallet state; render it on the client only (no hydration mismatch).
const WalletMultiButton = dynamic(async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton, {
  ssr: false,
  loading: () => <span className="wallet-placeholder">Connect wallet</span>,
});

export const NAV_LINKS = [
  { href: "/trade", label: "Trade" },
  { href: "/markets", label: "Markets" },
  { href: "/ledger", label: "Ledger" },
  { href: "/risk", label: "Risk" },
  { href: "/replay", label: "Replay" },
  { href: "/portfolio", label: "Portfolio" },
] as const;

const HREFS = ["/", ...NAV_LINKS.map((l) => l.href)];

export function Nav() {
  const pathname = usePathname() ?? "/";
  return (
    <header className="nav">
      <div className="nav-inner">
        <Link href="/" className="nav-brand" aria-label="Astraea home">
          <Wordmark />
        </Link>
        <nav className="nav-links" aria-label="Main">
          {NAV_LINKS.map((l) => {
            const active = pathname === l.href || pathname.startsWith(`${l.href}/`);
            return (
              <Link key={l.href} href={l.href} className={active ? "nav-link active" : "nav-link"} aria-current={active ? "page" : undefined}>
                {l.label}
              </Link>
            );
          })}
        </nav>
        <div className="nav-right">
          <NavShortcuts hrefs={HREFS} />
          <WalletUsdc />
          <WalletMultiButton />
        </div>
      </div>
    </header>
  );
}
