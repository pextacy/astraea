import type { Metadata } from "next";
import { MarketsView } from "./MarketsView";

export const metadata: Metadata = {
  title: "Markets",
  description: "Every Astraea perp market: price, open interest and skew, funding, margin add-on, insurance, ADL count and ADL-risk odds.",
};

export default function MarketsPage() {
  return <MarketsView />;
}
