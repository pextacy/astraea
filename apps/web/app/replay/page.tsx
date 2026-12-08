import type { Metadata } from "next";
import { ReplayView } from "./ReplayView";

export const metadata: Metadata = {
  title: "Crash replay",
  description: "Deterministic liquidation-cascade replay: naive queue vs queue vs pro-rata risk vs Astraea.",
};

export default function ReplayPage() {
  return <ReplayView />;
}
