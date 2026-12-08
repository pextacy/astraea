import type { Metadata } from "next";
import { EmbedView } from "./EmbedView";

export const metadata: Metadata = {
  title: "Embed",
  description: "Live ADL-risk card for one Astraea market, made to be shown in an iframe.",
  robots: { index: false },
};

export default function EmbedPage() {
  return <EmbedView />;
}
