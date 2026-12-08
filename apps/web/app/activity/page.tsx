import type { Metadata } from "next";
import { ActivityView } from "./ActivityView";

export const metadata: Metadata = {
  title: "Activity",
  description: "Every transaction this browser sent through Astraea, with its on-chain status.",
};

export default function ActivityPage() {
  return <ActivityView />;
}
