import type { Metadata } from "next";
import type { ReactNode } from "react";

// Wallet and connection providers come from the root layout (src/components/Providers.tsx).
export const metadata: Metadata = {
  title: "Trade",
  description: "Open, modify and close isolated-margin perp positions with live maintenance margin including the ADL-risk add-on.",
};

export default function TradeLayout({ children }: { children: ReactNode }) {
  return children;
}
