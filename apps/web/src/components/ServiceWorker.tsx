"use client";
// Registers public/sw.js (offline cache for the static app shell) in production builds only.
// Skipped in `next dev` and on localhost so development never serves stale bundles.
import { useEffect } from "react";

export function ServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      /* offline caching is optional */
    });
  }, []);
  return null;
}
