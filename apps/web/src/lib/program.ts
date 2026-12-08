// Program handles: Astraea (target/idl/astraea.json) and the vendored pm-AMM IDL (idls/pm_amm.json).
import { AnchorProvider, Program, type Idl, type Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, type Transaction, type VersionedTransaction } from "@solana/web3.js";
import astraeaIdlJson from "../../../../target/idl/astraea.json";
import pmAmmIdlJson from "../../../../idls/pm_amm.json";
import type { Astraea } from "../../../../target/types/astraea";
import { PM_AMM_PROGRAM_ID } from "./config";

export type { Astraea };
export type AstraeaProgram = Program<Astraea>;
export type PmAmmProgram = Program<Idl>;

export const ASTRAEA_IDL = astraeaIdlJson as unknown as Astraea;
export const PM_AMM_IDL = pmAmmIdlJson as unknown as Idl;
export const ASTRAEA_PROGRAM_ID = new PublicKey(astraeaIdlJson.address);
export const PM_AMM_PROGRAM = new PublicKey(PM_AMM_PROGRAM_ID);

/** Error code -> { name, msg } from the Astraea IDL. */
export const ASTRAEA_ERRORS: ReadonlyMap<number, { name: string; msg: string }> = new Map(
  (astraeaIdlJson.errors ?? []).map((e: { code: number; name: string; msg?: string }) => [e.code, { name: e.name, msg: e.msg ?? e.name }]),
);

/** Wallet stand-in for read-only providers (never signs). */
export class ReadOnlyWallet implements Wallet {
  readonly payer = Keypair.generate();
  get publicKey(): PublicKey {
    return this.payer.publicKey;
  }
  async signTransaction<T extends Transaction | VersionedTransaction>(_tx: T): Promise<T> {
    throw new Error("Connect a wallet to sign transactions.");
  }
  async signAllTransactions<T extends Transaction | VersionedTransaction>(_txs: T[]): Promise<T[]> {
    throw new Error("Connect a wallet to sign transactions.");
  }
}

/** Any signer with the Anchor wallet surface (wallet-adapter's AnchorWallet fits). */
export type SigningWallet = Pick<Wallet, "publicKey" | "signTransaction" | "signAllTransactions">;

export function makeProvider(connection: Connection, wallet?: SigningWallet | null): AnchorProvider {
  return new AnchorProvider(connection, (wallet ?? new ReadOnlyWallet()) as Wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
}

export function makeAstraeaProgram(provider: AnchorProvider): AstraeaProgram {
  return new Program<Astraea>(ASTRAEA_IDL, provider);
}

export function makePmAmmProgram(provider: AnchorProvider): PmAmmProgram {
  return new Program(PM_AMM_IDL, provider);
}

/**
 * Human-readable message for a failed transaction / simulation.
 * Recognises Astraea custom errors (6000+), pm-AMM errors and wallet rejections.
 */
export function describeError(e: unknown): string {
  if (e == null) return "Unknown error";
  const anyE = e as { message?: string; logs?: string[]; error?: { errorCode?: { code?: string; number?: number }; errorMessage?: string } };
  if (anyE.error?.errorMessage) return `${anyE.error.errorCode?.code ?? "Error"}: ${anyE.error.errorMessage}`;
  const msg = typeof anyE.message === "string" ? anyE.message : String(e);
  if (/user rejected|rejected the request/i.test(msg)) return "Transaction rejected in wallet.";
  // Public RPCs answer 429 with a raw JSON body; show what it means instead of the payload.
  if (/\b429\b|rate limit|too many requests/i.test(msg)) return "The RPC is busy (rate limit). Retrying automatically; a private RPC in Settings avoids this.";
  if (/failed to fetch|networkerror|fetch failed/i.test(msg)) return "Could not reach the RPC. Check your connection or the RPC URL in Settings.";
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(msg);
  const dec = /"Custom":\s*(\d+)/.exec(msg) ?? /Error Number: (\d+)/.exec(msg);
  const code = hex ? parseInt(hex[1]!, 16) : dec ? parseInt(dec[1]!, 10) : null;
  if (code != null) {
    const known = ASTRAEA_ERRORS.get(code);
    if (known) return `${known.name}: ${known.msg}`;
    const pm = (PM_AMM_IDL.errors ?? []).find((x) => x.code === code);
    if (pm) return `pm-AMM ${pm.name}: ${pm.msg ?? pm.name}`;
    return `Program error ${code}`;
  }
  const logLine = anyE.logs?.find((l) => /Error Message:/.test(l));
  if (logLine) return logLine.replace(/^.*Error Message:\s*/, "");
  return msg.length > 240 ? `${msg.slice(0, 240)}...` : msg;
}
