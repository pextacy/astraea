import type { Metadata } from "next";
import { SystemView } from "./SystemView";

export const metadata: Metadata = {
  title: "System status",
  description: "Live health of the Astraea deployment: RPC, programs, oracles, keeper activity and per-market state.",
};

export default function SystemPage() {
  return <SystemView />;
}
