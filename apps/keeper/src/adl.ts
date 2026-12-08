/**
 * Keeper duty 3: drive `adl_step` until the active AdlCursor is done (PLAN 4.2 - 4.5, section 6).
 *
 * Candidates (PLAN 4.2): Positions of the market on the side opposite to `cursor.bankrupt_side`,
 * size > 0, unrealised PnL > 0 at the cursor's FROZEN mark price, not yet processed in this event.
 * Each is valued with @astraea/core exactly like the program (unrealizedPnl, fundingOwed against
 * market.funding_index, equity clamped >= 0, notional = floor(size * mark / 1e6)).
 *
 * Protocol (two passes, mirrors programs/astraea/src/instructions/adl_step.rs):
 *   1. SNAPSHOT (cursor.ranked_until == 0 and cursor.last_score != u128::MAX): send every open
 *      position (size > 0) on the candidate side, profitable or not, sorted by pubkey bytes
 *      ascending and strictly after cursor.last_key, ADL_BATCH per instruction. An empty batch is
 *      sent only when that side's open interest is 0. If the snapshot finishes inside its first
 *      instruction the program applies the allocation in that same instruction.
 *      During the snapshot the program writes every candidate into the event's on-chain
 *      `AdlRanking` buffer (PDA ["adl_rank", cursor]) in processing order.
 *   2. APPLY: the order is the on-chain `AdlRanking`, never computed or filtered here.
 *      - candidate_count <= ADL_BATCH: all of them in one instruction (ranking order = `rankQueue`
 *        order for QUEUE, key ascending for PRO_RATA_RISK).
 *      - candidate_count > ADL_BATCH: ranking entries [ranked_until, ranked_until + ADL_BATCH);
 *        the program requires exactly these (AdlRankingMismatch otherwise) and runs the
 *        sequential water-fill for PRO_RATA_RISK (`allocateProRataSequential` in @astraea/core).
 *      - Every candidate processed but the cursor still open: an empty batch finalises (PLAN 4.5).
 *   The cursor is re-read after every instruction.
 *
 * Safe with multiple instances: state is re-read before every step and the batch is read from
 * chain state, so concurrent keepers send the same batch; the loser's transaction fails on-chain
 * (AdlRankingMismatch / InvalidAdlCandidate / AdlCursorDone) and is treated as a race when the
 * cursor moved. A candidate is never skipped or excluded in the apply phase (skipping would let a
 * winner escape ADL and could keep the event from finalising): if a step is rejected without the
 * cursor moving, the loop stops and reports the error for an operator to investigate.
 *
 * All money math is bigint fixed-point. No floats.
 */
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { createHash } from "node:crypto";
import {
  allocate,
  allocateProRataSequential,
  compareKeys,
  equity as positionEquity,
  fundingOwed,
  notional,
  proRataWeight,
  rankQueue,
  queueScore,
  unrealizedPnl,
  ADL_BATCH,
  U64_MAX,
  type AdlResult,
  type Candidate,
  type Side,
} from "@astraea/core";
import {
  DISC,
  decodeAdlCursor,
  fetchMarket,
  fetchPositions,
  keyHex,
  logOf,
  programIdOf,
  sendIxs,
  type AdlCursorAccount,
  type KeeperContext,
  type MarketAccount,
  type PositionAccount,
} from "./liquidator.js";

// =============================================================================================
// Candidate selection (pure)
// =============================================================================================

export interface AdlCandidate {
  position: PositionAccount;
  candidate: Candidate;
  /** QUEUE score or PRO_RATA weight, depending on the cursor rule. */
  score: bigint;
}

function opposite(side: Side): Side {
  return side === "LONG" ? "SHORT" : "LONG";
}

/**
 * True if `pos` was already processed in this ADL event. The program stores
 * `Position.last_adl_event_id = event_id + 1` (0 = never processed), so this is exact for every
 * event id including 0.
 */
export function processedInEvent(pos: PositionAccount, cursor: AdlCursorAccount): boolean {
  return pos.lastAdlEventId === cursor.eventId + 1n;
}

/** Build the @astraea/core Candidate for `pos` at the cursor's frozen mark, or null if ineligible. */
export function toCandidate(pos: PositionAccount, market: MarketAccount, cursor: AdlCursorAccount): Candidate | null {
  if (pos.size === 0n) return null;
  if (pos.side !== opposite(cursor.bankruptSide)) return null;
  if (pos.address.equals(cursor.bankruptPosition)) return null;
  const mark = cursor.markPrice;
  const pnl = unrealizedPnl(pos.side, pos.size, pos.entryPrice, mark);
  if (pnl <= 0n) return null;
  const funding = fundingOwed(pos.side, pos.size, pos.lastFundingIndex, market.fundingIndex);
  const eqRaw = positionEquity(pos.margin, pnl, funding);
  const eq = eqRaw < 0n ? 0n : eqRaw;
  const notionalAmt = notional(pos.size, mark);
  if (pnl > U64_MAX || eq > U64_MAX || notionalAmt > U64_MAX) return null;
  return { key: keyHex(pos.address), pnl, margin: pos.margin, equity: eq, notional: notionalAmt };
}

const U128_MAX = (1n << 128n) - 1n;
const ZERO_KEY = new PublicKey(new Uint8Array(32));

/** True while the cursor is still in PASS 1 (snapshot). */
export function inSnapshot(cursor: AdlCursorAccount): boolean {
  return cursor.rankedUntil === 0n && cursor.lastScore !== U128_MAX;
}

function byKeyAsc(a: PublicKey, b: PublicKey): number {
  return compareKeys(keyHex(a), keyHex(b));
}

/** Is (score, key) strictly after the cursor's last processed (score, key) in QUEUE order? */
function afterCursor(score: bigint, key: string, cursor: AdlCursorAccount): boolean {
  if (cursor.rankedUntil === 0n) return true;
  if (score !== cursor.lastScore) return score < cursor.lastScore;
  return compareKeys(key, keyHex(cursor.lastKey)) > 0;
}

/** Open positions on the candidate side not yet listed in the snapshot (key ascending). */
export function snapshotRemaining(positions: PositionAccount[], cursor: AdlCursorAccount): PositionAccount[] {
  const side = opposite(cursor.bankruptSide);
  const last = cursor.lastKey;
  const fresh = last.equals(ZERO_KEY);
  return positions
    .filter((p) => p.market.equals(cursor.market) && p.size > 0n && p.side === side)
    .filter((p) => fresh || byKeyAsc(p.address, last) > 0)
    .sort((a, b) => byKeyAsc(a.address, b.address));
}

/**
 * All remaining APPLY-phase candidates in processing order, computed off-chain (used for previews
 * and as a cross-check of the on-chain `AdlRanking`; the batch sent is always read from the
 * ranking). `exclude` holds position addresses (base58) to leave out of the preview.
 */
export function orderedCandidates(
  positions: PositionAccount[],
  market: MarketAccount,
  cursor: AdlCursorAccount,
  exclude: ReadonlySet<string> = new Set(),
  onError?: (pos: PositionAccount, e: unknown) => void,
): AdlCandidate[] {
  const list: { position: PositionAccount; candidate: Candidate }[] = [];
  for (const p of positions) {
    if (!p.market.equals(cursor.market)) continue;
    if (exclude.has(p.address.toBase58())) continue;
    if (cursor.rankedUntil > 0n && processedInEvent(p, cursor)) continue;
    try {
      const c = toCandidate(p, market, cursor);
      if (c) list.push({ position: p, candidate: c });
    } catch (e) {
      onError?.(p, e);
    }
  }
  const cands = list.map((x) => x.candidate);

  if (cursor.rule === "QUEUE") {
    const out: AdlCandidate[] = [];
    for (const i of rankQueue(cands)) {
      const x = list[i]!;
      const score = queueScore(x.candidate);
      if (!afterCursor(score, x.candidate.key, cursor)) continue;
      out.push({ ...x, score });
    }
    return out;
  }

  // PRO_RATA_RISK: key ascending (both exact and batched modes), strictly after last_key.
  const lastHex = keyHex(cursor.lastKey);
  return list
    .filter((x) => cursor.rankedUntil === 0n || compareKeys(x.candidate.key, lastHex) > 0)
    .sort((a, b) => compareKeys(a.candidate.key, b.candidate.key))
    .map((x) => ({ ...x, score: proRataWeight(x.candidate) }));
}

/** The next APPLY batch for this cursor. */
export function nextBatch(ordered: AdlCandidate[], cursor: AdlCursorAccount, batchSize = ADL_BATCH): AdlCandidate[] {
  // Exact mode: the program requires the whole candidate set in one instruction.
  if (cursor.candidateCount <= BigInt(ADL_BATCH)) return ordered;
  const max = Math.max(1, Math.min(batchSize, ADL_BATCH));
  if (cursor.rule !== "QUEUE") return ordered.slice(0, max);
  // Batched QUEUE takes from the top until the shortfall is covered; later candidates take 0.
  const out: AdlCandidate[] = [];
  let covered = 0n;
  for (const c of ordered) {
    if (out.length >= max || covered >= cursor.shortfallRemaining) break;
    out.push(c);
    covered += c.candidate.pnl;
  }
  return out;
}

/** Off-chain preview of the allocation over the remaining candidates (for logs / UI). */
export function previewAllocation(ordered: AdlCandidate[], cursor: AdlCursorAccount): AdlResult {
  const cands = ordered.map((c) => c.candidate);
  if (cursor.rule === "PRO_RATA_RISK" && cursor.candidateCount > BigInt(ADL_BATCH)) {
    return allocateProRataSequential(cands, cursor.shortfallRemaining);
  }
  return allocate(cursor.rule, cands, cursor.shortfallRemaining);
}

/** Decoded on-chain `AdlRanking` of an event (entries in processing order). */
export interface AdlRankingAccount {
  address: PublicKey;
  cursor: PublicKey;
  entries: { score: bigint; key: PublicKey }[];
}

/**
 * Plan the next adl_step: which positions to send, or null if no valid step can be built.
 * In the apply phase the batch is taken from the on-chain ranking (`ranking`), never filtered.
 */
export function planStep(
  positions: PositionAccount[],
  market: MarketAccount,
  cursor: AdlCursorAccount,
  ranking: AdlRankingAccount | null,
  batchSize = ADL_BATCH,
  onError?: (pos: PositionAccount, e: unknown) => void,
): { phase: "snapshot" | "apply"; keys: PublicKey[]; ordered: AdlCandidate[] } | null {
  const max = Math.max(1, Math.min(batchSize, ADL_BATCH));
  if (inSnapshot(cursor)) {
    const oi = opposite(cursor.bankruptSide) === "LONG" ? market.openInterestLong : market.openInterestShort;
    const all = snapshotRemaining(positions, { ...cursor, lastKey: ZERO_KEY });
    let rest = snapshotRemaining(positions, cursor);
    if (!cursor.lastKey.equals(ZERO_KEY)) {
      // The program restarts the snapshot when a batch does not continue after `last_key`. Do that
      // when what was scanned so far does not match our list (a position was skipped by an earlier
      // caller or a stale read), or when nothing is left but the side's open interest is not covered.
      const scanned = all.filter((p) => byKeyAsc(p.address, cursor.lastKey) <= 0).reduce((s, p) => s + p.size, 0n);
      if (scanned !== cursor.lastScore || (rest.length === 0 && oi > 0n)) rest = all;
    }
    if (rest.length === 0) return oi === 0n ? { phase: "snapshot", keys: [], ordered: [] } : null;
    return { phase: "snapshot", keys: rest.slice(0, max).map((p) => p.address), ordered: [] };
  }
  const ordered = orderedCandidates(positions, market, cursor, new Set(), onError);
  if (cursor.rankedUntil >= cursor.candidateCount || cursor.shortfallRemaining === 0n) {
    return { phase: "apply", keys: [], ordered };
  }
  if (!ranking || BigInt(ranking.entries.length) !== cursor.candidateCount) return null;
  const from = Number(cursor.rankedUntil);
  // Exact mode: the program requires the whole candidate set in one instruction.
  if (cursor.candidateCount <= BigInt(ADL_BATCH)) {
    return { phase: "apply", keys: ranking.entries.map((e) => e.key), ordered };
  }
  const slice = ranking.entries.slice(from, from + max).map((e) => e.key);
  if (cursor.rule !== "QUEUE") return { phase: "apply", keys: slice, ordered };
  // Batched QUEUE takes from the top until the shortfall is covered; later candidates take 0,
  // so the batch can stop early (a prefix of the ranking slice is always valid).
  const pnlByKey = new Map(ordered.map((c) => [c.position.address.toBase58(), c.candidate.pnl]));
  const keys: PublicKey[] = [];
  let covered = 0n;
  for (const k of slice) {
    if (covered >= cursor.shortfallRemaining) break;
    keys.push(k);
    const pnl = pnlByKey.get(k.toBase58());
    // Unknown locally: keep sending the ranking slice (the program values it).
    covered += pnl ?? 0n;
    if (pnl === undefined) {
      return { phase: "apply", keys: slice, ordered };
    }
  }
  return { phase: "apply", keys, ordered };
}

// =============================================================================================
// Chain
// =============================================================================================

export function buildAdlStepIx(
  programId: PublicKey,
  caller: PublicKey,
  market: PublicKey,
  cursor: PublicKey,
  positions: PublicKey[],
): TransactionInstruction {
  if (positions.length > ADL_BATCH) throw new Error(`adl_step batch ${positions.length} > ADL_BATCH ${ADL_BATCH}`);
  const keys: AccountMeta[] = [
    // caller pays rent for the event's AdlRanking buffer (created / grown in the snapshot).
    { pubkey: caller, isSigner: true, isWritable: true },
    { pubkey: market, isSigner: false, isWritable: true },
    { pubkey: cursor, isSigner: false, isWritable: true },
    { pubkey: adlRankingAddress(programId, cursor), isSigner: false, isWritable: true },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ...positions.map((p) => ({ pubkey: p, isSigner: false, isWritable: true })),
  ];
  return new TransactionInstruction({ programId, keys, data: Buffer.from(DISC.ixAdlStep) });
}

export async function fetchAdlCursor(ctx: KeeperContext, address: PublicKey): Promise<AdlCursorAccount | null> {
  const ai = await ctx.connection.getAccountInfo(address, ctx.commitment ?? "confirmed");
  if (!ai || !ai.owner.equals(programIdOf(ctx))) return null;
  if (ai.data.length < 8 || !ai.data.subarray(0, 8).equals(DISC.adlCursor)) return null;
  return decodeAdlCursor(address, ai.data);
}

/** Compute units for adl_step: the worst case (fresh snapshot + exact allocation over ADL_BATCH
 * positions, ranking insertion, ADL_BATCH Position writes and events) needs well above the
 * 400k default; matches scripts/demo-cascade.ts. */
export const ADL_STEP_COMPUTE_UNITS = 1_400_000;

const ADL_RANK_SEED = Buffer.from("adl_rank");
const ADL_RANKING_DISC = createHash("sha256").update("account:AdlRanking").digest().subarray(0, 8);
/** AdlRanking header: discriminator(8) + cursor(32) + bump(1) + len(4). Entries: score u128 LE + key. */
const RANK_HEADER = 8 + 32 + 1 + 4;
const RANK_ENTRY = 48;

export function adlRankingAddress(programId: PublicKey, cursor: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([ADL_RANK_SEED, cursor.toBuffer()], programId)[0];
}

export function decodeAdlRanking(address: PublicKey, data: Buffer): AdlRankingAccount | null {
  if (data.length < RANK_HEADER || !data.subarray(0, 8).equals(ADL_RANKING_DISC)) return null;
  const cursor = new PublicKey(data.subarray(8, 40));
  const len = data.readUInt32LE(41);
  if (data.length < RANK_HEADER + len * RANK_ENTRY) return null;
  const entries: { score: bigint; key: PublicKey }[] = [];
  for (let i = 0; i < len; i++) {
    const at = RANK_HEADER + i * RANK_ENTRY;
    const lo = data.readBigUInt64LE(at);
    const hi = data.readBigUInt64LE(at + 8);
    entries.push({ score: (hi << 64n) | lo, key: new PublicKey(data.subarray(at + 16, at + RANK_ENTRY)) });
  }
  return { address, cursor, entries };
}

export async function fetchAdlRanking(ctx: KeeperContext, cursor: PublicKey): Promise<AdlRankingAccount | null> {
  const programId = programIdOf(ctx);
  const address = adlRankingAddress(programId, cursor);
  const ai = await ctx.connection.getAccountInfo(address, ctx.commitment ?? "confirmed");
  if (!ai || !ai.owner.equals(programId)) return null;
  const r = decodeAdlRanking(address, ai.data);
  return r && r.cursor.equals(cursor) ? r : null;
}

function cursorMoved(a: AdlCursorAccount, b: AdlCursorAccount | null): boolean {
  if (!b) return true;
  return (
    b.done !== a.done ||
    b.steps !== a.steps ||
    b.shortfallRemaining !== a.shortfallRemaining ||
    b.rankedUntil !== a.rankedUntil
  );
}

export interface AdlReport {
  market: PublicKey;
  cursor?: PublicKey;
  eventId?: bigint;
  steps: number;
  positionsProcessed: number;
  done: boolean;
  shortfallRemaining?: bigint;
  /** Set when the loop stopped before the cursor was done. */
  stoppedReason?: string;
}

export interface AdlOptions {
  /** Max adl_step transactions per call (default 64). */
  maxSteps?: number;
  /** Positions per adl_step (default and maximum ADL_BATCH). */
  batchSize?: number;
  /** Random delay up to this many ms before each send, to de-synchronise instances (default 0). */
  jitterMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Run `adl_step` on the market's active cursor until it is done (or `maxSteps` is reached).
 * Idempotent; safe to run concurrently with other keepers.
 */
export async function runAdl(ctx: KeeperContext, marketKey: PublicKey, opts: AdlOptions = {}): Promise<AdlReport> {
  const log = logOf(ctx);
  const programId = programIdOf(ctx);
  const maxSteps = opts.maxSteps ?? 64;
  const batchSize = opts.batchSize ?? ADL_BATCH;
  const report: AdlReport = { market: marketKey, steps: 0, positionsProcessed: 0, done: false };

  let stalls = 0;
  for (let iter = 0; iter < maxSteps; iter++) {
    const market = await fetchMarket(ctx, marketKey);
    if (!market) {
      report.stoppedReason = "market not found";
      return report;
    }
    if (!market.adlInProgress) {
      report.done = true;
      return report;
    }
    const cursor = await fetchAdlCursor(ctx, market.activeAdlCursor);
    if (!cursor) {
      report.stoppedReason = `active cursor ${market.activeAdlCursor.toBase58()} not readable`;
      return report;
    }
    report.cursor = cursor.address;
    report.eventId = cursor.eventId;
    report.shortfallRemaining = cursor.shortfallRemaining;
    if (cursor.done) {
      report.done = true;
      return report;
    }

    const positions = await fetchPositions(ctx, marketKey);
    const ranking = inSnapshot(cursor) ? null : await fetchAdlRanking(ctx, cursor.address);
    const plan = planStep(positions, market, cursor, ranking, batchSize, (p, e) => {
      log(`[adl] ${market.symbol}: cannot value ${p.address.toBase58()} for the preview (${(e as Error).message})`);
    });
    if (!plan) {
      report.stoppedReason = inSnapshot(cursor)
        ? "snapshot cannot complete: no listable positions left but candidate-side open interest > 0"
        : "on-chain AdlRanking missing or incomplete for the open cursor";
      return report;
    }

    if (iter === 0 || plan.phase === "apply") {
      if (plan.phase === "apply") {
        const preview = previewAllocation(plan.ordered, cursor);
        log(
          `[adl] ${market.symbol}: event ${cursor.eventId} rule ${cursor.rule} remaining ${cursor.shortfallRemaining} ` +
            `candidates ${plan.ordered.length}, preview take ${preview.totalTaken} socialised ${preview.socialized}`,
        );
      } else {
        log(`[adl] ${market.symbol}: event ${cursor.eventId} snapshot, listing ${plan.keys.length} position(s)`);
      }
    }

    if (opts.jitterMs && opts.jitterMs > 0) await sleep(Math.floor(Math.random() * opts.jitterMs));

    const keys = plan.keys;
    const res = await sendIxs(
      ctx,
      [buildAdlStepIx(programId, ctx.payer.publicKey, marketKey, cursor.address, keys)],
      ADL_STEP_COMPUTE_UNITS,
    );

    if (res.ok) {
      report.steps++;
      report.positionsProcessed += keys.length;
      stalls = 0;
      log(
        `[adl] ${market.symbol}: event ${cursor.eventId} step with ${keys.length} position(s)` +
          (res.signature ? ` sig ${res.signature}` : " (dry run)"),
      );
      if (ctx.dryRun) {
        report.stoppedReason = "dry run (one simulated step)";
        return report;
      }
      continue;
    }

    const after = await fetchAdlCursor(ctx, cursor.address);
    if (cursorMoved(cursor, after)) {
      // Another instance advanced the cursor first; recompute from fresh state.
      log(`[adl] ${market.symbol}: step lost a race (${res.error ?? "unknown"}), re-reading`);
      stalls = 0;
      continue;
    }

    // Never exclude / skip a candidate: a rejection without cursor movement is not a race.
    if (plan.phase === "apply" && !res.benign) {
      report.stoppedReason = `adl_step rejected (${res.error ?? "unknown"}); candidates are never skipped, operator attention needed`;
      log(`[adl] ${market.symbol}: ALERT ${report.stoppedReason}`);
      return report;
    }

    stalls++;
    log(`[adl] ${market.symbol}: adl_step failed (${res.benign ? "benign" : "error"}: ${res.error ?? "unknown"})`);
    if (stalls >= 3 || !res.benign) {
      report.stoppedReason = `adl_step failing: ${res.error ?? "unknown"}`;
      return report;
    }
  }

  report.stoppedReason = `maxSteps (${maxSteps}) reached`;
  return report;
}
