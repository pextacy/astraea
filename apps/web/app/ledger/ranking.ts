// Live ADL ranking for the ledger page. All math goes through @astraea/core, the same
// deterministic bigint code the keeper and the replay use (mirror of programs/astraea math):
// candidates are built exactly like `adl_step::load_batch` (pnl > 0 at mark, equity clamped at 0,
// notional at mark), then ranked by the market's rule with pubkey-byte tie-breaks.
import {
  ADL_BATCH,
  BPS_SCALE,
  allocate,
  allocateProRataSequential,
  candidateLeverage1e6,
  compareKeys,
  equity as equityOf,
  fundingOwed,
  notional as notionalOf,
  proRataWeight,
  queueScore,
  rankQueue,
  unrealizedPnl,
  type AdlRule,
  type Candidate,
  type Side,
} from "@astraea/core";
import type { MarketAccount, PositionAccount } from "./decode";

export interface RankedRow {
  /** 1-based rank under the market rule. */
  rank: number;
  position: PositionAccount;
  candidate: Candidate;
  /** QUEUE: queue score. PRO_RATA_RISK: water-filling weight. */
  score: bigint;
  leverage1e6: bigint;
  /** PRO_RATA_RISK only: weight share of the side in bps (floor). QUEUE: 0n. */
  weightShareBps: bigint;
  /** Hypothetical PnL taken for the simulated shortfall (0n if none simulated). */
  simulatedTake: bigint;
}

export interface SideBook {
  /** Side whose winners are ranked (they get deleveraged when the OTHER side goes bankrupt). */
  side: Side;
  rows: RankedRow[];
  /** Open positions on this side that are not in profit at mark (not ADL-exposed). */
  notExposed: PositionAccount[];
  totalPnl: bigint;
  totalWeight: bigint;
  /** Simulated outcome for the given shortfall. */
  simulatedTaken: bigint;
  simulatedSocialized: bigint;
}

export interface MarketBook {
  long: SideBook;
  short: SideBook;
  /** Rows that failed to evaluate (overflow etc.); shown as a warning, never silently dropped. */
  errors: string[];
}

function rankOrder(rule: AdlRule, cands: Candidate[]): number[] {
  if (rule === "QUEUE") return rankQueue(cands);
  // PRO_RATA_RISK has no "queue", but the program hands out dust in w desc, key asc order, so that
  // is the deterministic order shown (largest share first).
  const w = cands.map((c) => proRataWeight(c));
  return cands
    .map((_, i) => i)
    .sort((a, b) => {
      if (w[a] !== w[b]) return w[a]! > w[b]! ? -1 : 1;
      const k = compareKeys(cands[a]!.key, cands[b]!.key);
      return k !== 0 ? k : a - b;
    });
}

function buildSide(market: MarketAccount, side: Side, positions: PositionAccount[], shortfall: bigint, errors: string[]): SideBook {
  const mark = market.lastPrice;
  const cands: Candidate[] = [];
  const owners: PositionAccount[] = [];
  const notExposed: PositionAccount[] = [];
  for (const p of positions) {
    if (p.side !== side || p.size === 0n) continue;
    try {
      const pnl = unrealizedPnl(p.side, p.size, p.entryPrice, mark);
      if (pnl <= 0n) {
        notExposed.push(p);
        continue;
      }
      const funding = fundingOwed(p.side, p.size, p.lastFundingIndex, market.fundingIndex);
      const eq = equityOf(p.margin, pnl, funding);
      cands.push({
        key: p.address.toBase58(),
        pnl,
        margin: p.margin,
        equity: eq > 0n ? eq : 0n,
        notional: notionalOf(p.size, mark),
      });
      owners.push(p);
    } catch (e) {
      errors.push(`${p.address.toBase58()}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const order = rankOrder(market.adlRule, cands);
  const weights = cands.map((c) => proRataWeight(c));
  const totalWeight = weights.reduce((a, b) => a + b, 0n);
  const totalPnl = cands.reduce((a, c) => a + c.pnl, 0n);
  // Same path as adl_step: batched PRO_RATA_RISK (> ADL_BATCH candidates) uses the sequential
  // water-fill in key order; QUEUE and exact mode use the one-shot reference allocator.
  const sim =
    shortfall > 0n
      ? market.adlRule === "PRO_RATA_RISK" && cands.length > ADL_BATCH
        ? allocateProRataSequential(cands, shortfall)
        : allocate(market.adlRule, cands, shortfall)
      : null;

  const rows: RankedRow[] = order.map((i, r) => {
    const c = cands[i]!;
    return {
      rank: r + 1,
      position: owners[i]!,
      candidate: c,
      score: market.adlRule === "QUEUE" ? queueScore(c) : weights[i]!,
      leverage1e6: candidateLeverage1e6(c),
      weightShareBps: market.adlRule === "PRO_RATA_RISK" && totalWeight > 0n ? (weights[i]! * BPS_SCALE) / totalWeight : 0n,
      simulatedTake: sim ? sim.allocations[i]!.take : 0n,
    };
  });

  return {
    side,
    rows,
    notExposed,
    totalPnl,
    totalWeight,
    simulatedTaken: sim ? sim.totalTaken : 0n,
    simulatedSocialized: sim ? sim.socialized : 0n,
  };
}

/**
 * Rank every open position of a market at its last oracle price. `long` ranks LONG winners
 * (exposed when a SHORT goes bankrupt) and `short` ranks SHORT winners. `shortfall` (quote 1e6)
 * runs a hypothetical allocation on both books with the same core `allocate` the program mirrors.
 */
export function buildMarketBook(market: MarketAccount, positions: PositionAccount[], shortfall: bigint): MarketBook {
  const errors: string[] = [];
  return {
    long: buildSide(market, "LONG", positions, shortfall, errors),
    short: buildSide(market, "SHORT", positions, shortfall, errors),
    errors,
  };
}
