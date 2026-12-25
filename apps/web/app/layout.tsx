import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./globals.css";
import { Nav } from "@/components/Nav";
import { Providers } from "@/components/Providers";
import { SettingsPanel } from "@/components/SettingsPanel";
import { CommandPalette, Toasts } from "@/components/Shell";
import { Chrome } from "@/components/Chrome";
import { ServiceWorker } from "@/components/ServiceWorker";
import Link from "next/link";
import { Analytics } from "@vercel/analytics/next";

// Applies the saved theme before first paint (no flash of the wrong theme).
const THEME_SCRIPT = `try{var s=JSON.parse(localStorage.getItem("astraea.settings")||"{}");if(s.theme==="dark")document.documentElement.dataset.theme="dark"}catch(e){}`;

export const metadata: Metadata = {
  title: { default: "Astraea", template: "%s · Astraea" },
  description: "Perps with a public, priced and hedgeable ADL ledger on Solana.",
  applicationName: "Astraea",
  openGraph: {
    type: "website",
    siteName: "Astraea",
    title: "Astraea: see, price and hedge ADL risk",
    description: "Perps on Solana with a public auto-deleveraging ledger, ADL-risk prediction markets on the pm-AMM, and a margin engine that reads them.",
  },
  twitter: {
    card: "summary",
    title: "Astraea: see, price and hedge ADL risk",
    description: "Perps on Solana with a public ADL ledger and ADL-risk prediction markets.",
  },
};

export const viewport: Viewport = {
  themeColor: "#f4f5f7",
  colorScheme: "light dark",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Instrument+Sans:wght@400;500;600&display=swap"
        />
      </head>
      <body>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <Providers>
          <Chrome>
            <Nav />
          </Chrome>
          <main className="main" id="main" tabIndex={-1}>
            {children}
          </main>
          <Chrome>
            <footer className="footer">
              <div className="footer-inner">
                <span>Astraea</span>
                <nav className="footer-nav" aria-label="More">
                  <Link href="/stats">Stats</Link>
                  <Link href="/tools">Calculators</Link>
                  <Link href="/learn">Learn</Link>
                  <Link href="/activity">Activity</Link>
                  <Link href="/system">System status</Link>
                  <SettingsPanel />
                </nav>
              </div>
            </footer>
            <Toasts />
            <CommandPalette />
          </Chrome>
          <ServiceWorker />
        </Providers>
        <Analytics />
      </body>
    </html>
  );
}
