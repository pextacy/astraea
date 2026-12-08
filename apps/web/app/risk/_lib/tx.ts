// Write side of /risk: pm-AMM buy (mint_pair + swap_yes_no), LP deposit / withdraw / residuals,
// redeem_pair, claim_winnings, and the permissionless Astraea resolve_risk_window. Amounts are raw u64 bigints (USDC / outcome tokens, 6 dp).
import { BN } from "@coral-xyz/anchor";
import { createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { PmMarketView, RiskWindowView } from "@/lib/accounts";
import { ata, pmAuthorityPda, pmLpPositionPda } from "@/lib/pda";
import { makeAstraeaProgram, makePmAmmProgram, makeProvider, PM_AMM_PROGRAM } from "@/lib/program";
import { decodeLpPosition, tokenAmount } from "./data";
import { priorityFeeIxs } from "@/lib/settings";

export type Outcome = "YES" | "NO";

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const bn = (x: bigint, max: bigint = U64_MAX): BN => {
  if (x < 0n || x > max) throw new RangeError("amount out of range");
  return new BN(x.toString(10));
};

/** pm-AMM `YesNoDirection` argument. Buying YES swaps the minted NO into YES (NoToYes), and vice versa. */
const directionFor = (outcome: Outcome) => (outcome === "YES" ? { noToYes: {} } : { yesToNo: {} });

interface UserPmAccounts {
  userCollateral: PublicKey;
  userYes: PublicKey;
  userNo: PublicKey;
}

function userAccounts(pm: PmMarketView, owner: PublicKey): UserPmAccounts {
  return { userCollateral: ata(pm.collateralMint, owner), userYes: ata(pm.yesMint, owner), userNo: ata(pm.noMint, owner) };
}

/**
 * Instructions for "buy `outcome` with `budget` USDC":
 *   1. create the YES / NO ATAs if missing,
 *   2. mint_pair(budget)  -> budget YES + budget NO,
 *   3. swap_yes_no(opposite -> outcome, budget, minSwapOut).
 * The viewer ends with budget + swapOut tokens of `outcome`, each paying 1 USDC if it wins.
 */
export async function buildBuyIxs(
  connection: Connection,
  pm: PmMarketView,
  owner: PublicKey,
  outcome: Outcome,
  budget: bigint,
  minSwapOut: bigint,
): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const createYes = createAssociatedTokenAccountIdempotentInstruction(owner, u.userYes, owner, pm.yesMint);
  const createNo = createAssociatedTokenAccountIdempotentInstruction(owner, u.userNo, owner, pm.noMint);
  const mint = await program.methods
    .mintPair(bn(budget))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      collateralMint: pm.collateralMint,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      vault: pm.vault,
      userCollateral: u.userCollateral,
      userYes: u.userYes,
      userNo: u.userNo,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  const swap = await program.methods
    .swapYesNo(directionFor(outcome), bn(budget), bn(minSwapOut))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      poolYes: pm.poolYes,
      poolNo: pm.poolNo,
      userYes: u.userYes,
      userNo: u.userNo,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [createYes, createNo, mint, swap];
}

/**
 * Sell `amount` tokens of `outcome` for USDC in one transaction: swap part of them into the other
 * side so both balances match, then redeem the pairs 1:1. At implied YES price p, swapping
 * x = amount * (1 - p_side) leaves about amount * p_side of each side. `redeem` is the USDC
 * received; the swap's min output is set to it, so the redeem can always be paid in full.
 */
export function planSell(amount: bigint, prob1e6: bigint, outcome: Outcome, slippageBps: bigint): { swapIn: bigint; redeem: bigint } {
  const pSide = outcome === "YES" ? prob1e6 : 1_000_000n - prob1e6;
  if (amount <= 0n || pSide <= 0n || pSide >= 1_000_000n) return { swapIn: 0n, redeem: 0n };
  const swapIn = (amount * (1_000_000n - pSide)) / 1_000_000n;
  const keep = amount - swapIn;
  return { swapIn, redeem: (keep * (10_000n - slippageBps)) / 10_000n };
}

export async function buildSellIxs(
  connection: Connection,
  pm: PmMarketView,
  owner: PublicKey,
  outcome: Outcome,
  swapIn: bigint,
  redeem: bigint,
): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const swap = await program.methods
    .swapYesNo(outcome === "YES" ? { yesToNo: {} } : { noToYes: {} }, bn(swapIn), bn(redeem))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      poolYes: pm.poolYes,
      poolNo: pm.poolNo,
      userYes: u.userYes,
      userNo: u.userNo,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userYes, owner, pm.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userNo, owner, pm.noMint),
    swap,
    ...(await buildRedeemPairIxs(connection, pm, owner, redeem)),
  ];
}

export interface BuyQuote {
  /** Tokens of `outcome` received from the swap leg alone. */
  swapOut: bigint;
  /** Total tokens of `outcome` after the buy (budget + swapOut). */
  totalOut: bigint;
  /** budget * 1e6 / totalOut: average USDC paid per token (1e6 = 1 USDC). */
  avgPrice1e6: bigint;
}

/**
 * Simulate `ixs` against current chain state (no signature) and return the post-transaction data
 * of `watch` (null for accounts that do not exist afterwards). Throws with logs on failure.
 */
async function simulate(connection: Connection, payer: PublicKey, ixs: TransactionInstruction[], watch: PublicKey[]): Promise<(Uint8Array | null)[]> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
  const sim = await connection.simulateTransaction(new VersionedTransaction(msg), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    accounts: { encoding: "base64", addresses: watch.map((k) => k.toBase58()) },
  });
  if (sim.value.err) {
    const err = new Error(`Simulation failed: ${JSON.stringify(sim.value.err)}`) as Error & { logs?: string[] };
    err.logs = sim.value.logs ?? [];
    throw err;
  }
  return watch.map((_, i) => {
    const acc = sim.value.accounts?.[i];
    return acc && Array.isArray(acc.data) ? Uint8Array.from(atob(acc.data[0] ?? ""), (c) => c.charCodeAt(0)) : null;
  });
}

/**
 * Exact quote by simulating the buy (min output 0) against current chain state, reading the
 * viewer's post-transaction token balance. Needs a connected wallet holding the collateral.
 */
export async function quoteBuy(connection: Connection, pm: PmMarketView, owner: PublicKey, outcome: Outcome, budget: bigint): Promise<BuyQuote> {
  const ixs = await buildBuyIxs(connection, pm, owner, outcome, budget, 0n);
  const u = userAccounts(pm, owner);
  const target = outcome === "YES" ? u.userYes : u.userNo;
  const pre = tokenAmount(await connection.getAccountInfo(target, "confirmed")) ?? 0n;
  const [data] = await simulate(connection, owner, ixs, [target]);
  const post = tokenAmount(data ? { data } : null);
  if (post == null) throw new Error("Simulation returned no token balance");
  const totalOut = post - pre;
  const swapOut = totalOut > budget ? totalOut - budget : 0n;
  return { swapOut, totalOut, avgPrice1e6: totalOut > 0n ? (budget * 1_000_000n) / totalOut : 0n };
}

/**
 * Marginal-price estimate (no wallet needed): at implied YES price p, one NO swaps for about
 * (1 - p) / p YES, so the swap leg yields about budget * (1e6 - p) / p of YES (mirror for NO).
 * Ignores price impact; the simulated quote is authoritative.
 */
export function estimateSwapOut(budget: bigint, prob1e6: bigint, outcome: Outcome): bigint {
  const p = outcome === "YES" ? prob1e6 : 1_000_000n - prob1e6;
  if (p <= 0n) return 0n;
  return (budget * (1_000_000n - p)) / p;
}

/** min_output for the swap leg with slippage tolerance `slippageBps` (floor). */
export const minOutWithSlippage = (swapOut: bigint, slippageBps: bigint): bigint => (swapOut * (10_000n - slippageBps)) / 10_000n;

/**
 * claim_winnings: burns ALL of the viewer's YES and NO, pays the winning balance (capped at the
 * vault) and closes both token accounts. The `amount` argument is ignored by the program.
 */
export async function buildClaimIxs(connection: Connection, pm: PmMarketView, owner: PublicKey): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const claim = await program.methods
    .claimWinnings(bn(0n))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      collateralMint: pm.collateralMint,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      vault: pm.vault,
      userYes: u.userYes,
      userNo: u.userNo,
      userCollateral: u.userCollateral,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userCollateral, owner, pm.collateralMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userYes, owner, pm.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userNo, owner, pm.noMint),
    claim,
  ];
}

// ------------------------------------------------------------------ liquidity provision

/** pm-AMM minimum `deposit_liquidity` amount (raw, 0.001 USDC). */
export const PM_MIN_DEPOSIT = 1_000n;

/**
 * Upper bound of max(x*, y*) / budget (1e6) at price P = m / 1e4, for the largest tabulated
 * m <= min(P, 1 - P). Same table and headroom as `open_risk_window.rs`, which seeds windows with it.
 */
const RESERVE_FACTOR_1E6: readonly (readonly [bigint, bigint])[] = [
  [100n, 87_412_732n],
  [150n, 57_443_483n],
  [200n, 42_568_597n],
  [250n, 33_696_768n],
  [300n, 27_812_427n],
  [400n, 20_503_134n],
  [500n, 16_151_028n],
  [750n, 10_406_681n],
  [1000n, 7_572_122n],
  [1500n, 4_778_406n],
  [2000n, 3_404_960n],
  [2500n, 2_591_897n],
  [3000n, 2_055_762n],
  [3500n, 1_676_186n],
  [4000n, 1_393_455n],
  [4500n, 1_174_616n],
  [5000n, 1_000_000n],
];
const SEED_HEADROOM_BPS = 200n;

/** `budget_usdc` for depositing `amount` at implied YES probability `prob1e6`; 0 if the price is outside 1%..99%. */
export function lpBudgetFor(amount: bigint, prob1e6: bigint): bigint {
  const bps = prob1e6 / 100n;
  if (bps < 100n || bps > 9_900n) return 0n;
  const m = bps < 10_000n - bps ? bps : 10_000n - bps;
  let factor = 0n;
  for (const [b, f] of RESERVE_FACTOR_1E6) if (b <= m) factor = f;
  if (factor === 0n) return 0n;
  return (amount * 1_000_000n * 10_000n) / (factor * (10_000n + SEED_HEADROOM_BPS));
}

/**
 * deposit_liquidity(amount, budget): moves `amount` USDC into the pool. The share of it the pool
 * does not need at the current price comes back as YES / NO tokens, so the ATAs are created first.
 */
export async function buildLpDepositIxs(connection: Connection, pm: PmMarketView, owner: PublicKey, amount: bigint, budget: bigint): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const ix = await program.methods
    .depositLiquidity(bn(amount), bn(budget))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      collateralMint: pm.collateralMint,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      vault: pm.vault,
      poolYes: pm.poolYes,
      poolNo: pm.poolNo,
      userCollateral: u.userCollateral,
      userYes: u.userYes,
      userNo: u.userNo,
      lpPosition: pmLpPositionPda(pm.address, owner),
      systemProgram: SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userYes, owner, pm.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userNo, owner, pm.noMint),
    ix,
  ];
}

export interface LpQuote {
  /** LP shares minted by the deposit. */
  shares: bigint;
  /** YES / NO returned to the wallet as the excess over what the pool takes. */
  yesBack: bigint;
  noBack: bigint;
}

/** Simulate the deposit and read the minted shares and returned YES / NO. */
export async function quoteLpDeposit(connection: Connection, pm: PmMarketView, owner: PublicKey, amount: bigint, budget: bigint): Promise<LpQuote> {
  const ixs = await buildLpDepositIxs(connection, pm, owner, amount, budget);
  const u = userAccounts(pm, owner);
  const lpKey = pmLpPositionPda(pm.address, owner);
  const watch = [lpKey, u.userYes, u.userNo];
  const pre = await connection.getMultipleAccountsInfo(watch, "confirmed");
  const post = await simulate(connection, owner, ixs, watch);
  const sharesPre = decodeLpPosition(pre[0])?.shares ?? 0n;
  const sharesPost = decodeLpPosition(post[0] ? { data: post[0] } : null)?.shares ?? 0n;
  const bal = (d: { data: Uint8Array } | null | undefined) => tokenAmount(d) ?? 0n;
  return {
    shares: sharesPost - sharesPre,
    yesBack: bal(post[1] ? { data: post[1] } : null) - bal(pre[1]),
    noBack: bal(post[2] ? { data: post[2] } : null) - bal(pre[2]),
  };
}

/** claim_lp_residuals: collect the YES / NO the pool released to LPs as its liquidity decayed. */
export async function buildLpResidualsIxs(connection: Connection, pm: PmMarketView, owner: PublicKey): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const ix = await program.methods
    .claimLpResiduals()
    .accountsStrict({
      signer: owner,
      market: pm.address,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      poolYes: pm.poolYes,
      poolNo: pm.poolNo,
      lpPosition: pmLpPositionPda(pm.address, owner),
      userYes: u.userYes,
      userNo: u.userNo,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userYes, owner, pm.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userNo, owner, pm.noMint),
    ix,
  ];
}

/** withdraw_liquidity(shares): burns LP shares for the matching YES / NO from the pool. */
export async function buildLpWithdrawIxs(connection: Connection, pm: PmMarketView, owner: PublicKey, shares: bigint): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const ix = await program.methods
    .withdrawLiquidity(bn(shares, U128_MAX))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      collateralMint: pm.collateralMint,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      poolYes: pm.poolYes,
      poolNo: pm.poolNo,
      lpPosition: pmLpPositionPda(pm.address, owner),
      userYes: u.userYes,
      userNo: u.userNo,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userYes, owner, pm.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(owner, u.userNo, owner, pm.noMint),
    ix,
  ];
}

/** redeem_pair(amount): burns `amount` YES and `amount` NO for `amount` USDC (before or after resolution). */
export async function buildRedeemPairIxs(connection: Connection, pm: PmMarketView, owner: PublicKey, amount: bigint): Promise<TransactionInstruction[]> {
  const program = makePmAmmProgram(makeProvider(connection));
  const u = userAccounts(pm, owner);
  const ix = await program.methods
    .redeemPair(bn(amount))
    .accountsStrict({
      signer: owner,
      market: pm.address,
      collateralMint: pm.collateralMint,
      yesMint: pm.yesMint,
      noMint: pm.noMint,
      vault: pm.vault,
      userYes: u.userYes,
      userNo: u.userNo,
      userCollateral: u.userCollateral,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [createAssociatedTokenAccountIdempotentInstruction(owner, u.userCollateral, owner, pm.collateralMint), ix];
}

/** Astraea resolve_risk_window (anyone may call once end_ts has passed; outcome comes from adl_count). */
export async function buildResolveIxs(connection: Connection, window: RiskWindowView, caller: PublicKey): Promise<TransactionInstruction[]> {
  const program = makeAstraeaProgram(makeProvider(connection));
  const ix = await program.methods
    .resolveRiskWindow()
    .accountsStrict({
      caller,
      market: window.market,
      riskWindow: window.address,
      pmAuthority: pmAuthorityPda(),
      pmMarket: window.pmMarket,
      pmAmmProgram: PM_AMM_PROGRAM,
    })
    .instruction();
  return [ix];
}

export type SendFn = (tx: Transaction, connection: Connection) => Promise<string>;

/** Sign + send through the wallet adapter and wait for confirmation. Returns the signature. */
export async function sendAndConfirm(
  connection: Connection,
  send: SendFn,
  payer: PublicKey,
  ixs: TransactionInstruction[],
  onSent?: (signature: string) => void,
): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...priorityFeeIxs(), ...ixs);
  const signature = await send(tx, connection);
  onSent?.(signature);
  const res = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`Transaction failed: ${JSON.stringify(res.value.err)}`);
  return signature;
}
