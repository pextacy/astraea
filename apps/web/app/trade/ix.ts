// Instruction builders for the trader instructions used on /trade. Account order and
// discriminators follow target/idl/astraea.json; args are Borsh little-endian.
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import type { Side } from "@astraea/core";
import { ASTRAEA_PROGRAM_ID } from "@/lib/program";
import { ata, faucetAuthorityPda, faucetClaimPda, insurancePda, positionPda } from "@/lib/pda";
import type { MarketAccount } from "./decode";

const IX = {
  openPosition: [135, 128, 47, 77, 15, 152, 240, 49],
  modifyPosition: [48, 249, 6, 139, 14, 95, 106, 88],
  closePosition: [123, 134, 81, 0, 49, 68, 98, 98],
  depositCollateral: [156, 131, 142, 116, 146, 247, 162, 120],
  withdrawCollateral: [115, 135, 168, 106, 139, 214, 138, 150],
  claimTestUsdc: [230, 231, 225, 254, 229, 14, 175, 214],
} as const;

function le(value: bigint, bytes: number, signed: boolean): Uint8Array {
  const bits = BigInt(bytes * 8);
  const min = signed ? -(1n << (bits - 1n)) : 0n;
  const max = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (value < min || value > max) throw new RangeError(`value ${value} out of range for ${signed ? "i" : "u"}${bits}`);
  let v = value < 0n ? value + (1n << bits) : value;
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function data(disc: readonly number[], ...parts: Uint8Array[]): Buffer {
  return Buffer.concat([Buffer.from(disc), ...parts.map((p) => Buffer.from(p))]);
}

const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });

const ix = (keys: AccountMeta[], body: Buffer) => new TransactionInstruction({ programId: ASTRAEA_PROGRAM_ID, keys, data: body });

export interface TradeAccounts {
  owner: PublicKey;
  marketAddress: PublicKey;
  market: MarketAccount;
}

export const userCollateral = (a: TradeAccounts): PublicKey => ata(a.market.collateralMint, a.owner);

/** Idempotent ATA creation for the trader's test-USDC account (no-op when it exists). */
export function ensureUserCollateralIx(a: TradeAccounts): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(a.owner, userCollateral(a), a.owner, a.market.collateralMint);
}

export function openPositionIx(a: TradeAccounts, side: Side, size: bigint, marginDeposit: bigint): TransactionInstruction {
  const position = positionPda(a.marketAddress, a.owner);
  return ix(
    [
      w(a.owner, true),
      w(a.marketAddress),
      w(position),
      w(insurancePda(a.marketAddress)),
      w(a.market.vault),
      w(userCollateral(a)),
      r(a.market.oracle),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data(IX.openPosition, Uint8Array.of(side === "LONG" ? 0 : 1), le(size, 8, false), le(marginDeposit, 8, false)),
  );
}

export function modifyPositionIx(a: TradeAccounts, sizeDelta: bigint): TransactionInstruction {
  return ix(
    [
      r(a.owner, true),
      w(a.marketAddress),
      w(positionPda(a.marketAddress, a.owner)),
      w(insurancePda(a.marketAddress)),
      r(a.market.oracle),
    ],
    data(IX.modifyPosition, le(sizeDelta, 8, true)),
  );
}

export function closePositionIx(a: TradeAccounts): TransactionInstruction {
  return ix(
    [
      w(a.owner, true),
      w(a.marketAddress),
      w(positionPda(a.marketAddress, a.owner)),
      w(insurancePda(a.marketAddress)),
      w(a.market.vault),
      w(userCollateral(a)),
      r(a.market.oracle),
      r(TOKEN_PROGRAM_ID),
    ],
    data(IX.closePosition),
  );
}

export function depositCollateralIx(a: TradeAccounts, amount: bigint): TransactionInstruction {
  return ix(
    [
      w(a.owner, true),
      w(a.marketAddress),
      w(positionPda(a.marketAddress, a.owner)),
      w(a.market.vault),
      w(userCollateral(a)),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data(IX.depositCollateral, le(amount, 8, false)),
  );
}

export function withdrawCollateralIx(a: TradeAccounts, amount: bigint): TransactionInstruction {
  return ix(
    [
      w(a.owner, true),
      w(a.marketAddress),
      w(positionPda(a.marketAddress, a.owner)),
      w(a.market.vault),
      r(insurancePda(a.marketAddress)),
      w(userCollateral(a)),
      r(a.market.oracle),
      r(TOKEN_PROGRAM_ID),
    ],
    data(IX.withdrawCollateral, le(amount, 8, false)),
  );
}

/** Devnet faucet: 1,000 test USDC per wallet every 12 h (fails unless the mint authority is the faucet PDA). */
export function claimTestUsdcIx(a: TradeAccounts): TransactionInstruction {
  const mint = a.market.collateralMint;
  return ix(
    [
      w(a.owner, true),
      w(mint),
      r(faucetAuthorityPda(mint)),
      w(faucetClaimPda(mint, a.owner)),
      w(userCollateral(a)),
      r(TOKEN_PROGRAM_ID),
      r(ASSOCIATED_TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    data(IX.claimTestUsdc),
  );
}
