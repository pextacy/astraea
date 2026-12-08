import type { Metadata } from "next";
import { LedgerView } from "./LedgerView";

export const metadata: Metadata = {
  title: "ADL ledger",
  description: "Live auto-deleveraging ranks for every open position, per-market rule, and recent ADL events.",
};

export default function LedgerPage() {
  return <LedgerView />;
}
