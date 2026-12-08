"use client";
// Hides the site chrome (nav, footer, toasts, palette) on chrome-free routes such as
// /embed, which are meant to be shown inside an <iframe> on other sites.
import type { ReactNode } from "react";
import { usePathname } from "next/navigation";

const BARE_PREFIXES = ["/embed"];

export function isBareRoute(pathname: string | null): boolean {
  const p = pathname ?? "/";
  return BARE_PREFIXES.some((b) => p === b || p.startsWith(`${b}/`));
}

export function Chrome({ children }: { children: ReactNode }) {
  return isBareRoute(usePathname()) ? null : <>{children}</>;
}
