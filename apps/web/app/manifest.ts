import type { MetadataRoute } from "next";

// Lets browsers install the app (standalone window). Static, so it works with `output: "export"`.
export const dynamic = "force-static";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Astraea",
    short_name: "Astraea",
    description: "Perps on Solana with a public ADL ledger and ADL-risk prediction markets.",
    start_url: "/",
    display: "standalone",
    background_color: "#f4f5f7",
    theme_color: "#f4f5f7",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  };
}
