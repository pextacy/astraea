import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Every route is static: `pnpm build` writes apps/web/out/, deployable to any static host (demo URL).
  output: "export",
  trailingSlash: true,
  transpilePackages: ["@astraea/core"],
  // Allows importing ../../config/*.json and ../../target/idl/*.json from the repo root.
  experimental: { externalDir: true },
};

export default nextConfig;
