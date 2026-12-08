import type { Metadata } from "next";
import { ToolsView } from "./ToolsView";

export const metadata: Metadata = {
  title: "Calculators",
  description: "Trade planning calculators using the same fixed-point math as the Astraea program: PnL, liquidation, ADL score, funding, risk engine, ADL insurance and sizing.",
};

export default function ToolsPage() {
  return <ToolsView />;
}
