"use client";
// Route-level error boundary: shows the message and lets the user retry without a full reload.
import { useEffect } from "react";

export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[astraea] page error", error);
  }, [error]);
  return (
    <div className="stack" style={{ padding: "48px 0" }}>
      <h1>Something went wrong on this page</h1>
      <div className="notice notice-error">{error.message || "Unknown error"}</div>
      <p>
        <button type="button" className="btn btn-primary" onClick={reset}>
          Try again
        </button>
      </p>
    </div>
  );
}
