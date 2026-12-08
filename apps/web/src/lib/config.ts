// Public, non-secret config for the browser (mirrors config/devnet.json). No env files.
import devnet from "../../../../config/devnet.json";
import { POLL_SPEED_MS, SETTINGS } from "./settings";

/** Raw config/devnet.json. Optional keys (written later by scripts) are read through `optionalKey`. */
export const CONFIG = devnet;

export const CLUSTER = devnet.cluster as "devnet" | "localnet" | "mainnet-beta";
/** Config RPC, unless the user set their own in the settings panel. */
export const DEFAULT_RPC_URL = devnet.rpcUrl;
export const RPC_URL = SETTINGS.rpcUrl || devnet.rpcUrl;
export const PM_AMM_PROGRAM_ID = devnet.pmAmmProgramId;
export const TOKEN_METADATA_PROGRAM_ID = devnet.pmAmm.tokenMetadataProgramId;
export const PYTH = devnet.pyth;
export const SCALES = devnet.scales;
export const CONSTANTS = devnet.constants;

function optionalKey(key: string): unknown {
  return (devnet as unknown as Record<string, unknown>)[key];
}

/** Test-USDC mint written by scripts/create-usdc.ts (key "testUsdcMint"); null until created. */
export const TEST_USDC_MINT: string | null = (() => {
  const v = optionalKey("testUsdcMint");
  return typeof v === "string" && v.length > 0 ? v : null;
})();

/** config "marketCatalog": every listed market (symbol, display name, ADL rule, demo price). */
export const MARKET_CATALOG: readonly { symbol: string; name: string; rule: string; mockPrice: string }[] = (() => {
  const v = optionalKey("marketCatalog");
  return Array.isArray(v) ? v.filter((m) => m && typeof m === "object" && typeof m.symbol === "string") : [];
})();

/** Display name per symbol ("HYPE-PERP" -> "Hyperliquid"). */
export const MARKET_NAMES: Readonly<Record<string, string>> = Object.fromEntries(MARKET_CATALOG.map((m) => [m.symbol, m.name]));

/** Perp markets shown in the UI (config "markets", written by bootstrap, overrides the catalog). */
export const MARKET_SYMBOLS: readonly string[] = (() => {
  const v = optionalKey("markets");
  if (Array.isArray(v)) {
    const syms = v
      .map((m) => (typeof m === "string" ? m : m && typeof m === "object" && "symbol" in m ? String((m as { symbol: unknown }).symbol) : ""))
      .filter((s) => s.length > 0);
    if (syms.length > 0) return syms;
  }
  return MARKET_CATALOG.length > 0 ? MARKET_CATALOG.map((m) => m.symbol) : ["SOL-PERP", "BTC-PERP"];
})();

export const DEFAULT_MARKET = MARKET_SYMBOLS[0] ?? "SOL-PERP";

/**
 * Pyth feed per symbol (hex feed id + shard-0 price account), from config.pyth
 * `<base>UsdFeedId` / `<base>UsdPriceAccount` pairs: "ETH-PERP" -> ethUsdFeedId.
 */
export const PYTH_FEEDS: Record<string, { feedId: string; priceAccount: string }> = (() => {
  const p = devnet.pyth as unknown as Record<string, unknown>;
  const out: Record<string, { feedId: string; priceAccount: string }> = {};
  for (const sym of new Set([...MARKET_SYMBOLS, ...MARKET_CATALOG.map((m) => m.symbol)])) {
    const base = (sym.split("-")[0] ?? "").toLowerCase();
    const feedId = p[`${base}UsdFeedId`];
    const priceAccount = p[`${base}UsdPriceAccount`];
    if (typeof feedId === "string" && typeof priceAccount === "string") out[sym] = { feedId, priceAccount };
  }
  return out;
})();

/** Polling interval for account hooks (ms), from the "Refresh speed" setting (default 5 s). */
export const POLL_MS = POLL_SPEED_MS[SETTINGS.pollSpeed];

export function explorerUrl(kind: "address" | "tx", value: string): string {
  if (CLUSTER === "localnet" || SETTINGS.explorer === "solana") {
    const cluster = CLUSTER === "mainnet-beta" ? "" : CLUSTER === "localnet" ? "?cluster=custom&customUrl=http%3A%2F%2Flocalhost%3A8899" : `?cluster=${CLUSTER}`;
    return `https://explorer.solana.com/${kind}/${value}${cluster}`;
  }
  const q = CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`;
  if (SETTINGS.explorer === "solscan") return `https://solscan.io/${kind === "tx" ? "tx" : "account"}/${value}${q}`;
  return `https://solana.fm/${kind === "tx" ? "tx" : "address"}/${value}${CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}-solana`}`;
}
