// Read side of /risk: one snapshot of a perp market's ADL-risk windows, their pm-AMM markets and
// (when a wallet is connected) the viewer's YES/NO/USDC balances and perp position.
// All numbers are bigints at their on-chain scales; nothing here uses floating point.
import type { BorshAccountsCoder } from "@coral-xyz/anchor";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { unrealizedPnl } from "@astraea/core";
import {
  decodePmMarket,
  toInsuranceFundView,
  toMarketView,
  toPositionView,
  toRiskWindowView,
  type InsuranceFundView,
  type MarketView,
  type PmMarketView,
  type PositionView,
  type RiskWindowView,
} from "@/lib/accounts";
import { pmYesProbability, riskSignal, type RiskSignal } from "@/lib/metrics";
import { ata, marketPda, pmLpPositionPda, positionPda, riskWindowPda } from "@/lib/pda";
import { makeAstraeaProgram, makeProvider } from "@/lib/program";

/** How many past windows the history table loads (newest first). */
export const HISTORY_LIMIT = 24;

export interface UserBalances {
  yesAta: PublicKey;
  noAta: PublicKey;
  yes: bigint;
  no: bigint;
  /** Viewer's pm-AMM LP shares in this window's pool (0 when no LpPosition account). */
  lpShares: bigint;
  /** USDC the viewer has deposited as LP (as recorded by pm-AMM). */
  lpDeposited: bigint;
}

export interface WindowRow {
  window: RiskWindowView;
  /** null when the pm-AMM market account does not exist (yet). */
  pm: PmMarketView | null;
  /** Implied YES probability (1e6), null when not computable. */
  prob1e6: bigint | null;
  /** USDC held by the pm-AMM vault (caps claim payouts). */
  pmVaultBalance: bigint | null;
  user: UserBalances | null;
}

export interface UserView {
  owner: PublicKey;
  /** Viewer's ATA for the pm-AMM collateral mint (or the perp collateral if no pm market). */
  collateralAta: PublicKey;
  collateralMint: PublicKey;
  collateral: bigint;
  /** Viewer's perp position on this market (null if none / flat). */
  position: PositionView | null;
  /** Unrealised PnL at the market's last price (quote 1e6); the amount ADL could take if > 0. */
  positionPnl: bigint | null;
}

export interface RiskSnapshot {
  symbol: string;
  marketAddress: PublicKey;
  market: MarketView | null;
  insurance: InsuranceFundView | null;
  /** Newest first. The first element is the current window when `market.currentWindowId > 0`. */
  windows: WindowRow[];
  current: WindowRow | null;
  signal: RiskSignal | null;
  user: UserView | null;
  fetchedAt: bigint;
}

const MAX_MULTIPLE = 100;

async function getMany(connection: Connection, keys: PublicKey[]): Promise<(AccountInfo<Buffer> | null)[]> {
  const out: (AccountInfo<Buffer> | null)[] = [];
  for (let i = 0; i < keys.length; i += MAX_MULTIPLE) {
    const chunk = keys.slice(i, i + MAX_MULTIPLE);
    out.push(...(await connection.getMultipleAccountsInfo(chunk, "confirmed")));
  }
  return out;
}

/** SPL token account amount (u64 LE at offset 64); null when the account is missing / too short. */
export function tokenAmount(info: { data: Uint8Array } | null | undefined): bigint | null {
  if (!info || info.data.length < 72) return null;
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(info.data[64 + i]!);
  return v;
}

/** pm-AMM LpPosition: disc 8 | owner 32 | market 32 | shares u128 | collateral_deposited u64 | ... */
export function decodeLpPosition(info: { data: Uint8Array } | null | undefined): { shares: bigint; deposited: bigint } | null {
  if (!info || info.data.length < 96) return null;
  const le = (off: number, len: number) => {
    let v = 0n;
    for (let i = len - 1; i >= 0; i--) v = (v << 8n) | BigInt(info.data[off + i]!);
    return v;
  };
  return { shares: le(72, 16), deposited: le(88, 8) };
}

/** Anchor decoder for Astraea accounts. The Market account is named by its full path in the IDL. */
function astraeaDecoder(connection: Connection) {
  const program = makeAstraeaProgram(makeProvider(connection));
  const coder = program.coder.accounts as unknown as BorshAccountsCoder;
  const names = (program.idl.accounts ?? []).map((a) => a.name as string);
  const find = (pred: (n: string) => boolean, what: string): string => {
    const n = names.find(pred);
    if (!n) throw new Error(`Astraea IDL has no ${what} account`);
    return n;
  };
  const marketName = find((n) => n.toLowerCase() === "market" || n.toLowerCase().endsWith("state::market"), "Market");
  const windowName = find((n) => n === "riskWindow", "RiskWindow");
  const positionName = find((n) => n === "position", "Position");
  const insuranceName = find((n) => n === "insuranceFund", "InsuranceFund");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dec = (name: string, data: Buffer): any => coder.decode(name, data);
  return {
    market: (k: PublicKey, d: Buffer) => toMarketView(k, dec(marketName, d)),
    window: (k: PublicKey, d: Buffer) => toRiskWindowView(k, dec(windowName, d)),
    position: (k: PublicKey, d: Buffer) => toPositionView(k, dec(positionName, d)),
    insurance: (k: PublicKey, d: Buffer) => toInsuranceFundView(k, dec(insuranceName, d)),
  };
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

export async function loadRiskSnapshot(connection: Connection, symbol: string, owner: PublicKey | null, now: bigint): Promise<RiskSnapshot> {
  const decode = astraeaDecoder(connection);
  const marketAddress = marketPda(symbol);
  const empty: RiskSnapshot = { symbol, marketAddress, market: null, insurance: null, windows: [], current: null, signal: null, user: null, fetchedAt: now };

  const mInfo = await connection.getAccountInfo(marketAddress, "confirmed");
  if (!mInfo) return empty;
  const market = decode.market(marketAddress, mInfo.data);

  // Windows: current id down to max(1, id - HISTORY_LIMIT + 1).
  const ids: bigint[] = [];
  for (let id = market.currentWindowId; id >= 1n && ids.length < HISTORY_LIMIT; id--) ids.push(id);
  const windowKeys = ids.map((id) => riskWindowPda(marketAddress, id));
  const posKey = owner ? positionPda(marketAddress, owner) : null;

  const firstBatch = await getMany(connection, [market.insuranceFund, ...(posKey ? [posKey] : []), ...windowKeys]);
  const insInfo = firstBatch[0];
  const posInfo = posKey ? firstBatch[1] : null;
  const winInfos = firstBatch.slice(posKey ? 2 : 1);

  const insurance = insInfo ? safe(() => decode.insurance(market.insuranceFund, insInfo.data)) : null;
  const windows: RiskWindowView[] = [];
  winInfos.forEach((info, i) => {
    if (!info) return;
    const w = safe(() => decode.window(windowKeys[i]!, info.data));
    if (w) windows.push(w);
  });

  const pmInfos = await getMany(connection, windows.map((w) => w.pmMarket));
  const pms: (PmMarketView | null)[] = pmInfos.map((info, i) => (info ? safe(() => decodePmMarket(windows[i]!.pmMarket, info.data)) : null));

  // Second batch: pm vaults, viewer's YES/NO ATAs per window, viewer's collateral ATA.
  const currentPm = pms[0] ?? null;
  const collateralMint = currentPm?.collateralMint ?? market.collateralMint;
  const vaultKeys = pms.map((pm) => pm?.vault ?? null);
  const userKeys = owner ? pms.map((pm) => (pm ? { yes: ata(pm.yesMint, owner), no: ata(pm.noMint, owner), lp: pmLpPositionPda(pm.address, owner) } : null)) : [];
  const collateralAta = owner ? ata(collateralMint, owner) : null;

  const second: PublicKey[] = [];
  const idx = { vault: [] as number[], yes: [] as number[], no: [] as number[], lp: [] as number[], collateral: -1 };
  vaultKeys.forEach((k) => {
    idx.vault.push(k ? second.push(k) - 1 : -1);
  });
  userKeys.forEach((u) => {
    idx.yes.push(u ? second.push(u.yes) - 1 : -1);
    idx.no.push(u ? second.push(u.no) - 1 : -1);
    idx.lp.push(u ? second.push(u.lp) - 1 : -1);
  });
  if (collateralAta) idx.collateral = second.push(collateralAta) - 1;
  const infos = second.length > 0 ? await getMany(connection, second) : [];
  const at = (i: number) => (i >= 0 ? infos[i] : null);

  const rows: WindowRow[] = windows.map((w, i) => {
    const pm = pms[i] ?? null;
    const u = userKeys[i] ?? null;
    const lp = u ? decodeLpPosition(at(idx.lp[i] ?? -1)) : null;
    return {
      window: w,
      pm,
      prob1e6: pm ? safe(() => pmYesProbability(pm)) : null,
      pmVaultBalance: tokenAmount(at(idx.vault[i] ?? -1)),
      user: u
        ? {
            yesAta: u.yes,
            noAta: u.no,
            yes: tokenAmount(at(idx.yes[i] ?? -1)) ?? 0n,
            no: tokenAmount(at(idx.no[i] ?? -1)) ?? 0n,
            lpShares: lp?.shares ?? 0n,
            lpDeposited: lp?.deposited ?? 0n,
          }
        : null,
    };
  });

  const current = rows.length > 0 && rows[0]!.window.windowId === market.currentWindowId ? rows[0]! : null;
  const signal = current ? safe(() => riskSignal(current.window, now)) : null;

  let user: UserView | null = null;
  if (owner && collateralAta) {
    const position = posInfo && posKey ? safe(() => decode.position(posKey, posInfo.data)) : null;
    const open = position && position.size > 0n ? position : null;
    const positionPnl = open && market.lastPrice > 0n ? safe(() => unrealizedPnl(open.side, open.size, open.entryPrice, market.lastPrice)) : null;
    user = {
      owner,
      collateralAta,
      collateralMint,
      collateral: tokenAmount(at(idx.collateral)) ?? 0n,
      position: open,
      positionPnl,
    };
  }

  return { symbol, marketAddress, market, insurance, windows: rows, current, signal, user, fetchedAt: now };
}

export type WindowStatus = "open" | "awaiting-resolution" | "resolved-yes" | "resolved-no" | "missing-pm";

export function windowStatus(row: WindowRow, now: bigint): WindowStatus {
  if (row.window.resolved) return row.window.outcomeYes ? "resolved-yes" : "resolved-no";
  if (!row.pm) return "missing-pm";
  return now >= row.window.endTs ? "awaiting-resolution" : "open";
}

/**
 * What `claim_winnings` would pay the viewer: the winning-side balance, capped at the pm vault.
 * Zero when unresolved, nothing held, or no wallet.
 */
export function claimable(row: WindowRow): bigint {
  if (!row.pm || !row.pm.resolved || !row.user) return 0n;
  const bal = row.pm.winningSide === 1 ? row.user.yes : row.pm.winningSide === 2 ? row.user.no : 0n;
  const vault = row.pmVaultBalance ?? bal;
  return bal < vault ? bal : vault;
}
