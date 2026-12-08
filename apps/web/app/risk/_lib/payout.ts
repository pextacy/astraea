// Insurance payout calculator (pure bigint). A YES token pays 1 USDC if ADL triggers on the perp
// market before the window ends, else 0. A trader with profitable exposure E (what ADL can take)
// buys YES to cover a fraction of it. Scales: USDC 1e6, probability 1e6, bps 1e4.
import { mulDivCeil, mulDivFloor } from "@astraea/core";

const P = 1_000_000n;
const BPS = 10_000n;

export interface CoverPlan {
  /** YES tokens needed (raw, = USDC paid out if ADL triggers). ceil(E * coverage). */
  yesNeeded: bigint;
  /** Premium at the quoted price per token, ceil(yes * price / 1e6) (against the buyer). */
  premium: bigint;
  /** Net result if ADL triggers: payout - premium. */
  netIfAdl: bigint;
  /** Net result if it does not: -premium. */
  netIfNoAdl: bigint;
  /** Premium as a share of covered exposure (bps). */
  premiumBpsOfExposure: bigint;
}

/**
 * Plan for covering `exposure` (USDC) at `coverageBps` with YES priced `price1e6` per token
 * (the implied probability for a small order, or the simulated average price for an exact fill).
 */
export function planCover(exposure: bigint, coverageBps: bigint, price1e6: bigint): CoverPlan {
  const e = exposure > 0n ? exposure : 0n;
  const c = coverageBps < 0n ? 0n : coverageBps > BPS ? BPS : coverageBps;
  const p = price1e6 < 0n ? 0n : price1e6 > P ? P : price1e6;
  const yesNeeded = mulDivCeil(e, c, BPS);
  const premium = mulDivCeil(yesNeeded, p, P);
  return {
    yesNeeded,
    premium,
    netIfAdl: yesNeeded - premium,
    netIfNoAdl: -premium,
    premiumBpsOfExposure: e > 0n ? mulDivCeil(premium, BPS, e) : 0n,
  };
}

/**
 * Expected value of holding `yes` tokens bought for `cost`, at a believed ADL probability
 * `belief1e6`: floor(yes * belief / 1e6) - cost. Positive means the hedge is cheap vs. your view.
 */
export function expectedValue(yes: bigint, cost: bigint, belief1e6: bigint): bigint {
  return mulDivFloor(yes, belief1e6 < 0n ? 0n : belief1e6 > P ? P : belief1e6, P) - cost;
}
