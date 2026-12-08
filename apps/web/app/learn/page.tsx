import type { Metadata } from "next";
import { LearnView } from "./LearnView";

export const metadata: Metadata = {
  title: "Learn",
  description: "How auto-deleveraging works, Queue vs risk-aware pro-rata, the ADL-risk markets, the risk engine and funding on Astraea, with a live example.",
};

export default function LearnPage() {
  return <LearnView />;
}
