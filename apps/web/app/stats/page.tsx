import type { Metadata } from "next";
import { StatsView } from "./StatsView";

export const metadata: Metadata = {
  title: "Stats",
  description: "Onchain activity: wallets onboarded by the faucet, perp positions, and trades and LPs on the ADL-risk markets.",
};

export default function StatsPage() {
  return <StatsView />;
}
