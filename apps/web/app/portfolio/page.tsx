import type { Metadata } from "next";
import { PortfolioView } from "./PortfolioView";

export const metadata: Metadata = {
  title: "Portfolio",
  description: "All of a wallet's Astraea positions across markets: equity, PnL, health, ADL rank and risk-market tokens.",
};

export default function PortfolioPage() {
  return <PortfolioView />;
}
