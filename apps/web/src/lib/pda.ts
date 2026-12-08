// PDA derivations. Seeds mirror programs/astraea/src/constants.rs and programs/astraea/src/pm_amm_helpers.rs.
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ASTRAEA_PROGRAM_ID, PM_AMM_PROGRAM } from "./program";
import { TOKEN_METADATA_PROGRAM_ID } from "./config";

const enc = new TextEncoder();
const seed = (s: string): Uint8Array => enc.encode(s);

export function u64Le(n: bigint | number): Uint8Array {
  let v = BigInt(n);
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new RangeError("u64 out of range");
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

const find = (seeds: Uint8Array[], program: PublicKey = ASTRAEA_PROGRAM_ID): PublicKey =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

/** ["market", symbol] */
export const marketPda = (symbol: string) => find([seed("market"), seed(symbol)]);
/** ["pos", market, owner] */
export const positionPda = (market: PublicKey, owner: PublicKey) => find([seed("pos"), market.toBytes(), owner.toBytes()]);
/** ["insurance", market] */
export const insurancePda = (market: PublicKey) => find([seed("insurance"), market.toBytes()]);
/** ["window", market, id LE] (ids start at 1) */
export const riskWindowPda = (market: PublicKey, windowId: bigint | number) => find([seed("window"), market.toBytes(), u64Le(windowId)]);
/** ["adl", market, event_id LE] */
export const adlCursorPda = (market: PublicKey, eventId: bigint | number) => find([seed("adl"), market.toBytes(), u64Le(eventId)]);
/** ["vault", market] (token account; authority = market PDA) */
export const vaultPda = (market: PublicKey) => find([seed("vault"), market.toBytes()]);
/** ["mock_oracle", market] */
export const mockOraclePda = (market: PublicKey) => find([seed("mock_oracle"), market.toBytes()]);
/** ["pm_authority"] (data-less, System-owned SOL holder that is the pm-AMM market authority) */
export const pmAuthorityPda = () => find([seed("pm_authority")]);
/** ["pm_pool", market] (USDC token account owned by pm_authority) */
export const pmPoolPda = (market: PublicKey) => find([seed("pm_pool"), market.toBytes()]);

/** ["faucet", mint] (data-less PDA holding the test-USDC mint authority) */
export const faucetAuthorityPda = (mint: PublicKey) => find([seed("faucet"), mint.toBytes()]);
/** ["faucet_claim", mint, claimer] (per-wallet faucet cooldown record) */
export const faucetClaimPda = (mint: PublicKey, claimer: PublicKey) => find([seed("faucet_claim"), mint.toBytes(), claimer.toBytes()]);

/** pm-AMM accounts for a market id. */
export interface PmAmmPdas {
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  yesMetadata: PublicKey;
  noMetadata: PublicKey;
}

export function pmAmmPdas(pmMarketId: bigint | number): PmAmmPdas {
  const market = find([seed("market"), u64Le(pmMarketId)], PM_AMM_PROGRAM);
  return pmAmmPdasForMarket(market);
}

export function pmAmmPdasForMarket(market: PublicKey): PmAmmPdas {
  const sub = (name: string) => find([seed(name), market.toBytes()], PM_AMM_PROGRAM);
  const yesMint = sub("yes_mint");
  const noMint = sub("no_mint");
  const metaplex = new PublicKey(TOKEN_METADATA_PROGRAM_ID);
  const meta = (mint: PublicKey) => find([seed("metadata"), metaplex.toBytes(), mint.toBytes()], metaplex);
  return {
    market,
    yesMint,
    noMint,
    vault: sub("vault"),
    poolYes: sub("pool_yes"),
    poolNo: sub("pool_no"),
    yesMetadata: meta(yesMint),
    noMetadata: meta(noMint),
  };
}

/** pm-AMM LP position ["lp", market, owner]. */
export const pmLpPositionPda = (pmMarket: PublicKey, owner: PublicKey) =>
  find([seed("lp"), pmMarket.toBytes(), owner.toBytes()], PM_AMM_PROGRAM);

/** Associated token account (classic SPL Token program). PDA owners allowed. */
export const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);
