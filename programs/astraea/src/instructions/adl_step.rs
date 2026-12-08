use core::cmp::Ordering;

use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::{AdlExecuted, SocializedLoss};
use crate::math::adl::{self, Candidate};
use crate::math::fixed::{mul_div_floor, to_i64, to_u64};
use crate::math::position;
use crate::state::{AdlCursor, AdlRanking, AdlRule, Market, Position, Side};

/// Anyone: advance an open ADL event by one batch (<= ADL_BATCH positions in
/// `remaining_accounts`, all writable `Position` PDAs of this market). Every ADL quantity is
/// valued at the frozen `cursor.mark_price` (taken by `liquidate` from an oracle price that passed
/// hygiene at that moment), so the whole event is deterministic and no oracle is read here.
/// Price freshness: the event deliberately keeps using that accepted price for its whole
/// duration, however long it takes; this is safe because trading, liquidation, withdrawals and
/// deposits into open positions are all halted while `market.adl_in_progress`, so no account can
/// be valued against a newer price in the meantime (see docs/DOCS.md, ADL).
///
/// An event runs in two passes over the cursor (the "two-pass scheme"):
///
/// PASS 1: SNAPSHOT. The caller lists every open position on the candidate side
/// (`cursor.bankrupt_side.opposite()`, size > 0), profitable or not, in strictly ascending pubkey
/// byte order, across as many steps as needed. Each one is checked (program-owned Position,
/// stored PDA seeds, this market, candidate side, open). Its size is added to a running total
/// kept in `cursor.last_score`, and `cursor.last_key` enforces the ascending order, so no
/// account can be counted twice. Positions with pnl > 0 at mark are candidates. For those,
/// `candidate_count`, `total_candidate_pnl` and `total_weight` (sum of
/// `math::adl::pro_rata_weight`) are accumulated, AND each candidate is inserted into the
/// event's `AdlRanking` account (PDA `["adl_rank", cursor]`, created by the first step with
/// payer = caller and grown as needed) at its processing position: QUEUE by (score desc, key
/// asc) = exact `rank_queue` order, PRO_RATA_RISK by key asc. The snapshot is complete exactly
/// when the size total equals the candidate side's open interest
/// (`market.open_interest_long/short`), which proves no position was left out. This check does
/// not depend on the caller: trading, liquidation and deposits into open positions are all
/// blocked while `adl_in_progress`, so open interest, sizes, margins and the funding index are
/// frozen during the event. On completion `last_score` is set to the sentinel `u128::MAX` and
/// `last_key` is reset. That is how a cursor with `ranked_until == 0` tells PASS 2 from PASS 1.
/// If the snapshot finds no candidates, the whole shortfall is socialised at once.
///
/// PASS 2: APPLY. Each candidate i gets a take `t_i <= pnl_i`. Its size is cut at mark by
/// `r_i = math::adl::size_reduction_for_take(size, pnl, t_i)`, which realises
/// `R_i >= t_i` (proved: `r_i >= size*t_i/pnl_i`, and the floors keep `R_i >= t_i`). `t_i` covers
/// the shortfall. `R_i - t_i` (rounding excess, in the trader's favour by < 1 base unit of
/// price) is credited to margin, and funding owed on the closed part `r_i` is settled from
/// margin. Funding the margin cannot pay is never dropped silently: it is added to
/// `market.total_socialized_loss` and reported as `AdlExecuted.funding_unpaid`. Open interest of
/// the candidate side drops by `r_i`.
///  * Exact mode (`candidate_count <= ADL_BATCH`): the full candidate set fits one batch, so
///    the program runs the reference allocator `math::adl::allocate(rule, ..)` (bit-identical to
///    `packages/core` `allocate` and the golden vectors). The caller must pass all candidates in
///    one call. QUEUE: in exact `rank_queue` order (score desc, key asc), otherwise
///    `AdlOrderViolation`. PRO_RATA_RISK: in strictly ascending key order. Count, pnl total and
///    weight total must equal the snapshot. If the snapshot finishes in the same call it started
///    in (all candidate-side positions fit one batch), exact mode runs right away in that call,
///    and the program ranks the batch itself.
///  * Batched modes (`candidate_count > ADL_BATCH`): the processing order is not chosen by the
///    caller. Candidate `j` of a call must be exactly `AdlRanking` entry `ranked_until + j`
///    (otherwise `AdlRankingMismatch`), so no candidate can be skipped, reordered or started
///    below the top, and every event can always be driven to completion by anyone (each
///    expected candidate is a frozen, valid position): `ranked_until` reaches `candidate_count`
///    or the shortfall reaches 0, and the event finalises.
///  * Batched QUEUE: `t_i = min(pnl_i, shortfall_remaining)` in ranking order. This equals
///    `allocate_queue` exactly.
///  * Batched PRO_RATA_RISK: exact water-filling would need the whole set at once, so a
///    deterministic sequential water-fill uses the snapshot totals instead, in key order. With
///    `S` = shortfall_remaining, `W` = weight of the not-yet-processed candidates, `P` = their pnl:
///    `share_i = floor(S * w_i / W)` (or `floor(S * pnl_i / P)` when `W == 0`);
///    `needed_i = S - (P - pnl_i)` saturating at 0 (the least that keeps the rest coverable);
///    `t_i = min(pnl_i, max(share_i, needed_i))`;
///    then `S -= t_i; W -= w_i; P -= pnl_i`. The invariant `S <= P` holds whenever
///    `sum(pnl) >= shortfall`, so the last candidate always closes the gap
///    (`sum(t) == shortfall`). Excess from capped candidates spreads to later ones in the same
///    weight proportion. If `sum(pnl) < shortfall`, every candidate gives its full pnl and the
///    rest is socialised. If `S * w_i` overflows u128, `w_i` and `W` are both shifted right by
///    the same smallest k until it fits (deterministic, mirrored in TS). Here `total_weight` and
///    `total_candidate_pnl` are decremented in place, so during PASS 2 they hold the remaining
///    (unprocessed) totals. All modes decrement them the same way.
///
/// `market.adl_count` is incremented by `liquidate` when it opens the event (not here).
/// `AdlExecuted` is emitted per position with a non-zero take (`rank` = 0-based processing /
/// queue rank). Every processed position gets `last_adl_event_id = event_id + 1`. The event ends
/// when `shortfall_remaining` reaches 0, or when every candidate is processed. In that second
/// case the remainder moves to `cursor.socialized`, `market.total_socialized_loss` and a
/// `SocializedLoss` event (never silently). The cursor is then marked done and
/// `market.adl_in_progress` cleared.
#[derive(Accounts)]
pub struct AdlStep<'info> {
    /// Pays rent for the event's `AdlRanking` buffer (created / grown during PASS 1).
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [ADL_SEED, market.key().as_ref(), &adl_cursor.event_id.to_le_bytes()],
        bump = adl_cursor.bump,
        has_one = market,
    )]
    pub adl_cursor: Box<Account<'info, AdlCursor>>,

    /// CHECK: `AdlRanking` PDA `["adl_rank", adl_cursor]` of this event (seeds checked here; created,
    /// grown and validated in the handler: owner, discriminator, cursor).
    #[account(mut, seeds = [ADL_RANK_SEED, adl_cursor.key().as_ref()], bump)]
    pub adl_ranking: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

/// Sentinel stored in `cursor.last_score` once PASS 1 is complete (see handler docs).
const SNAPSHOT_DONE: u128 = u128::MAX;

/// One validated position from `remaining_accounts`, valued at the frozen mark.
struct Loaded<'info> {
    pos: Account<'info, Position>,
    /// Some(..) iff pnl > 0 (an ADL candidate).
    cand: Option<Candidate>,
}

pub fn handler<'info>(ctx: Context<'info, AdlStep<'info>>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let cursor_key = ctx.accounts.adl_cursor.key();
    let batch: &'info [AccountInfo<'info>] = ctx.remaining_accounts;
    let ranking = RankingCtx {
        ai: ctx.accounts.adl_ranking.to_account_info(),
        payer: ctx.accounts.caller.to_account_info(),
        system: ctx.accounts.system_program.to_account_info(),
        cursor: cursor_key,
        bump: ctx.bumps.adl_ranking,
    };

    let market: &mut Market = &mut ctx.accounts.market;
    let cursor: &mut AdlCursor = &mut ctx.accounts.adl_cursor;

    require!(!cursor.done, AstraeaError::AdlCursorDone);
    require!(market.adl_in_progress, AstraeaError::AdlCursorDone);
    if market.active_adl_cursor != Pubkey::default() {
        require_keys_eq!(market.active_adl_cursor, cursor_key, AstraeaError::InvalidArgument);
    }
    require!(batch.len() <= ADL_BATCH, AstraeaError::AdlBatchTooLarge);

    let mut loaded = load_batch(batch, market, cursor, &market_key)?;

    let in_snapshot = cursor.ranked_until == 0 && cursor.last_score != SNAPSHOT_DONE;
    if in_snapshot {
        let new_cands = loaded.iter().filter(|l| l.cand.is_some()).count();
        ranking.ensure(new_cands)?;
        snapshot_pass(market, cursor, loaded, &ranking, &market_key, now)?;
    } else {
        ranking.ensure(0)?;
        apply_pass(market, cursor, &mut loaded, &ranking, &market_key, now)?;
    }

    cursor.steps = cursor.steps.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
    Ok(())
}

// ------------------------------------------------------------------------------- AdlRanking

/// Header size of `AdlRanking` (discriminator + cursor + bump + len).
const RANK_HEADER: usize = 8 + AdlRanking::INIT_SPACE;
/// Byte offset of `AdlRanking.len` (u32 LE).
const RANK_LEN_OFFSET: usize = 8 + 32 + 1;

/// The event's `AdlRanking` buffer (see `state::AdlRanking` for the layout).
struct RankingCtx<'info> {
    ai: AccountInfo<'info>,
    payer: AccountInfo<'info>,
    system: AccountInfo<'info>,
    cursor: Pubkey,
    bump: u8,
}

impl<'info> RankingCtx<'info> {
    /// Create the buffer if missing, validate it, and make room for `add` more entries
    /// (rent top-up paid by the caller).
    fn ensure(&self, add: usize) -> Result<()> {
        if self.ai.owner == &system_program::ID && self.ai.data_is_empty() {
            let space = RANK_HEADER
                .checked_add(add.checked_mul(ADL_RANK_ENTRY_LEN).ok_or(AstraeaError::MathOverflow)?)
                .ok_or(AstraeaError::MathOverflow)?;
            crate::instructions::liquidate::create_pda_account(
                &self.payer,
                &self.ai,
                &self.system,
                space,
                &[ADL_RANK_SEED, self.cursor.as_ref(), &[self.bump]],
            )?;
            let hdr = AdlRanking { cursor: self.cursor, bump: self.bump, len: 0 };
            let mut data = self.ai.try_borrow_mut_data()?;
            let mut dst: &mut [u8] = &mut data;
            hdr.try_serialize(&mut dst)?;
            return Ok(());
        }
        require_keys_eq!(*self.ai.owner, crate::ID, AstraeaError::AdlRankingMismatch);
        {
            let data = self.ai.try_borrow_data()?;
            let hdr = AdlRanking::try_deserialize(&mut &data[..]).map_err(|_| error!(AstraeaError::AdlRankingMismatch))?;
            require_keys_eq!(hdr.cursor, self.cursor, AstraeaError::AdlRankingMismatch);
            let need = RANK_HEADER + (hdr.len as usize) * ADL_RANK_ENTRY_LEN;
            require!(data.len() >= need, AstraeaError::AdlRankingMismatch);
        }
        if add == 0 {
            return Ok(());
        }
        let len = self.len()? as usize;
        let new_len = RANK_HEADER
            .checked_add(
                len.checked_add(add)
                    .and_then(|n| n.checked_mul(ADL_RANK_ENTRY_LEN))
                    .ok_or(AstraeaError::MathOverflow)?,
            )
            .ok_or(AstraeaError::MathOverflow)?;
        if new_len <= self.ai.data_len() {
            return Ok(());
        }
        let rent = Rent::get()?.minimum_balance(new_len);
        let current = self.ai.lamports();
        if current < rent {
            system_program::transfer(
                CpiContext::new(
                    self.system.key(),
                    system_program::Transfer { from: self.payer.clone(), to: self.ai.clone() },
                ),
                rent - current,
            )?;
        }
        self.ai.resize(new_len)?;
        Ok(())
    }

    fn len(&self) -> Result<u32> {
        let data = self.ai.try_borrow_data()?;
        let b: [u8; 4] = data[RANK_LEN_OFFSET..RANK_LEN_OFFSET + 4].try_into().unwrap();
        Ok(u32::from_le_bytes(b))
    }

    /// Entry `i` as (score, key).
    fn entry(&self, i: u32) -> Result<(u128, Pubkey)> {
        let data = self.ai.try_borrow_data()?;
        let len = u32::from_le_bytes(data[RANK_LEN_OFFSET..RANK_LEN_OFFSET + 4].try_into().unwrap());
        require!(i < len, AstraeaError::AdlRankingMismatch);
        Ok(read_entry(&data, i as usize))
    }

    /// Insert (score, key) at its processing position (QUEUE: score desc, key asc; PRO_RATA_RISK:
    /// key asc). Room must have been reserved with `ensure`.
    /// Empty the buffer (snapshot restart); capacity and rent stay.
    fn clear(&self) -> Result<()> {
        let mut data = self.ai.try_borrow_mut_data()?;
        data[RANK_LEN_OFFSET..RANK_LEN_OFFSET + 4].copy_from_slice(&0u32.to_le_bytes());
        Ok(())
    }

    fn insert(&self, rule: AdlRule, score: u128, key: &Pubkey) -> Result<()> {
        let mut data = self.ai.try_borrow_mut_data()?;
        insert_entry(&mut data, rule, score, key)
    }
}

/// Insert (score, key) into a raw AdlRanking buffer at its processing position and bump `len`.
/// The buffer must already have room for one more entry.
fn insert_entry(data: &mut [u8], rule: AdlRule, score: u128, key: &Pubkey) -> Result<()> {
    let len = u32::from_le_bytes(data[RANK_LEN_OFFSET..RANK_LEN_OFFSET + 4].try_into().unwrap()) as usize;
    let end = RANK_HEADER + (len + 1) * ADL_RANK_ENTRY_LEN;
    require!(data.len() >= end, AstraeaError::AdlRankingMismatch);
    // Binary search: first index whose entry comes after the new one.
    let (mut lo, mut hi) = (0usize, len);
    while lo < hi {
        let mid = (lo + hi) / 2;
        let (ms, mk) = read_entry(data, mid);
        if rank_before(rule, ms, &mk, score, key) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let at = RANK_HEADER + lo * ADL_RANK_ENTRY_LEN;
    let tail_end = RANK_HEADER + len * ADL_RANK_ENTRY_LEN;
    data.copy_within(at..tail_end, at + ADL_RANK_ENTRY_LEN);
    data[at..at + 16].copy_from_slice(&score.to_le_bytes());
    data[at + 16..at + ADL_RANK_ENTRY_LEN].copy_from_slice(key.as_ref());
    let new_len = u32::try_from(len + 1).map_err(|_| error!(AstraeaError::MathOverflow))?;
    data[RANK_LEN_OFFSET..RANK_LEN_OFFSET + 4].copy_from_slice(&new_len.to_le_bytes());
    Ok(())
}

fn read_entry(data: &[u8], i: usize) -> (u128, Pubkey) {
    let at = RANK_HEADER + i * ADL_RANK_ENTRY_LEN;
    let score = u128::from_le_bytes(data[at..at + 16].try_into().unwrap());
    let key = Pubkey::new_from_array(data[at + 16..at + ADL_RANK_ENTRY_LEN].try_into().unwrap());
    (score, key)
}

/// True iff (a_score, a_key) is processed strictly before (b_score, b_key) under `rule`.
fn rank_before(rule: AdlRule, a_score: u128, a_key: &Pubkey, b_score: u128, b_key: &Pubkey) -> bool {
    match rule {
        AdlRule::Queue => {
            a_score > b_score || (a_score == b_score && adl::cmp_keys(a_key, b_key) == Ordering::Less)
        }
        AdlRule::ProRataRisk => adl::cmp_keys(a_key, b_key) == Ordering::Less,
    }
}

/// Ranking score stored for a candidate: QUEUE score or PRO_RATA_RISK weight.
fn ranking_score(rule: AdlRule, c: &Candidate) -> u128 {
    match rule {
        AdlRule::Queue => adl::queue_score(c),
        AdlRule::ProRataRisk => adl::pro_rata_weight(c),
    }
}

// ------------------------------------------------------------------------------- PASS 1

fn snapshot_pass<'info>(
    market: &mut Market,
    cursor: &mut AdlCursor,
    loaded: Vec<Loaded<'info>>,
    ranking: &RankingCtx<'info>,
    market_key: &Pubkey,
    now: i64,
) -> Result<()> {
    // Restart: a batch whose first key does not follow the last scanned key starts the snapshot
    // over. Without this, a caller who skips positions (an attacker, or a keeper reading a stale
    // account list) would leave the snapshot unable to reach the side's open interest and the
    // market halted forever. Safe because every input is frozen while `adl_in_progress`.
    let started = cursor.last_key != Pubkey::default() || cursor.last_score != 0;
    if started {
        if let Some(first) = loaded.first() {
            if adl::cmp_keys(&first.pos.key(), &cursor.last_key) != Ordering::Greater {
                msg!("adl snapshot: restart");
                cursor.last_key = Pubkey::default();
                cursor.last_score = 0;
                cursor.candidate_count = 0;
                cursor.total_candidate_pnl = 0;
                cursor.total_weight = 0;
                ranking.clear()?;
            }
        }
    }
    // A snapshot that has not seen any account yet starts in this call.
    let fresh = cursor.last_key == Pubkey::default() && cursor.last_score == 0;
    let side_oi = candidate_side_oi(market, cursor.bankrupt_side) as u128;

    let mut scanned = cursor.last_score;
    for l in loaded.iter() {
        let key = l.pos.key();
        require!(
            adl::cmp_keys(&key, &cursor.last_key) == Ordering::Greater,
            AstraeaError::AdlOrderViolation
        );
        cursor.last_key = key;
        scanned = scanned.checked_add(l.pos.size as u128).ok_or(AstraeaError::MathOverflow)?;
        if let Some(c) = l.cand {
            cursor.candidate_count = cursor.candidate_count.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
            cursor.total_candidate_pnl =
                cursor.total_candidate_pnl.checked_add(c.pnl).ok_or(AstraeaError::MathOverflow)?;
            cursor.total_weight = cursor
                .total_weight
                .checked_add(adl::pro_rata_weight(&c))
                .ok_or(AstraeaError::MathOverflow)?;
            // Commit the candidate's processing position on chain (PASS 2 is checked against it).
            ranking.insert(cursor.rule, ranking_score(cursor.rule, &c), &key)?;
        }
    }
    // More size than the side's open interest: duplicated/foreign data or broken OI accounting.
    require!(scanned <= side_oi, AstraeaError::InvalidAdlCandidate);

    if scanned < side_oi {
        // Snapshot continues next step; an empty batch would make no progress.
        require!(!loaded.is_empty(), AstraeaError::InvalidArgument);
        cursor.last_score = scanned;
        return Ok(());
    }

    // Snapshot complete.
    cursor.last_score = SNAPSHOT_DONE;
    cursor.last_key = Pubkey::default();
    msg!(
        "adl snapshot: candidates={} pnl={} weight={}",
        cursor.candidate_count,
        cursor.total_candidate_pnl,
        cursor.total_weight
    );

    require!(ranking.len()? == cursor.candidate_count, AstraeaError::AdlRankingMismatch);
    if cursor.candidate_count == 0 {
        return finalize(market, cursor, market_key, now);
    }
    if fresh {
        // Every candidate-side position is in this batch, so it holds the full candidate set:
        // run the reference allocator now (the program ranks it itself).
        let mut cands: Vec<Loaded<'info>> = loaded.into_iter().filter(|l| l.cand.is_some()).collect();
        let rank_internally = true;
        apply_exact(market, cursor, &mut cands, market_key, now, rank_internally)?;
    }
    Ok(())
}

// ------------------------------------------------------------------------------- PASS 2

fn apply_pass<'info>(
    market: &mut Market,
    cursor: &mut AdlCursor,
    loaded: &mut [Loaded<'info>],
    ranking: &RankingCtx<'info>,
    market_key: &Pubkey,
    now: i64,
) -> Result<()> {
    if cursor.shortfall_remaining == 0 || cursor.ranked_until >= cursor.candidate_count {
        // Nothing left to process (normally finalised eagerly; kept for robustness).
        return finalize(market, cursor, market_key, now);
    }
    require!(!loaded.is_empty(), AstraeaError::InvalidArgument);
    for l in loaded.iter() {
        require!(l.cand.is_some(), AstraeaError::InvalidAdlCandidate);
    }

    if cursor.candidate_count as usize <= ADL_BATCH {
        // Exact mode: the whole set in one call, in canonical order.
        require!(cursor.ranked_until == 0, AstraeaError::InvalidArgument);
        require!(loaded.len() == cursor.candidate_count as usize, AstraeaError::InvalidAdlCandidate);
        let cands: Vec<Candidate> = loaded.iter().filter_map(|l| l.cand).collect();
        match cursor.rule {
            AdlRule::Queue => {
                // Caller order must be exactly the strict rank order.
                for k in 1..cands.len() {
                    require!(
                        queue_follows(adl::queue_score(&cands[k - 1]), &cands[k - 1].key, &cands[k]),
                        AstraeaError::AdlOrderViolation
                    );
                }
                let rank = adl::rank_queue(&cands);
                for (k, &i) in rank.iter().enumerate() {
                    require!(k == i, AstraeaError::AdlOrderViolation);
                }
            }
            AdlRule::ProRataRisk => {
                for k in 1..cands.len() {
                    require!(
                        adl::cmp_keys(&cands[k].key, &cands[k - 1].key) == Ordering::Greater,
                        AstraeaError::AdlOrderViolation
                    );
                }
            }
        }
        // Distinct valid candidates with the snapshot count: it is the snapshot set. The totals
        // check additionally proves nothing moved since the snapshot.
        let mut pnl_sum: u64 = 0;
        let mut w_sum: u128 = 0;
        for c in &cands {
            pnl_sum = pnl_sum.checked_add(c.pnl).ok_or(AstraeaError::MathOverflow)?;
            w_sum = w_sum.checked_add(adl::pro_rata_weight(c)).ok_or(AstraeaError::MathOverflow)?;
        }
        require!(pnl_sum == cursor.total_candidate_pnl, AstraeaError::InvalidAdlCandidate);
        require!(w_sum == cursor.total_weight, AstraeaError::InvalidAdlCandidate);
        let rank_internally = false;
        return apply_exact(market, cursor, loaded, market_key, now, rank_internally);
    }

    // Batched modes: the order is the on-chain AdlRanking committed in PASS 1. Candidate j of
    // this call must be ranking entry ranked_until + j (no skips, no reordering, no wrong start).
    for l in loaded.iter_mut() {
        if cursor.shortfall_remaining == 0 {
            break;
        }
        let c = l.cand.ok_or(AstraeaError::InvalidAdlCandidate)?;
        let (expected_score, expected_key) = ranking.entry(cursor.ranked_until)?;
        require_keys_eq!(c.key, expected_key, AstraeaError::AdlRankingMismatch);
        // Same frozen state as in the snapshot, so the score must be unchanged too.
        require!(ranking_score(cursor.rule, &c) == expected_score, AstraeaError::AdlRankingMismatch);
        let w = adl::pro_rata_weight(&c);
        let take = match cursor.rule {
            AdlRule::Queue => {
                cursor.last_score = adl::queue_score(&c);
                c.pnl.min(cursor.shortfall_remaining)
            }
            AdlRule::ProRataRisk => sequential_pro_rata_take(
                cursor.shortfall_remaining,
                c.pnl,
                w,
                cursor.total_weight,
                cursor.total_candidate_pnl,
            )?,
        };
        cursor.last_key = c.key;
        let rank = cursor.ranked_until;
        execute_take(market, cursor, l, &c, w, take, rank, market_key, now)?;
    }

    if cursor.shortfall_remaining == 0 || cursor.ranked_until >= cursor.candidate_count {
        finalize(market, cursor, market_key, now)?;
    }
    Ok(())
}

/// Exact mode: `loaded` holds the full candidate set. Runs `math::adl::allocate` and applies the
/// takes in rank order (QUEUE) or input/key order (PRO_RATA_RISK), then finalises.
fn apply_exact<'info>(
    market: &mut Market,
    cursor: &mut AdlCursor,
    loaded: &mut [Loaded<'info>],
    market_key: &Pubkey,
    now: i64,
    rank_internally: bool,
) -> Result<()> {
    let cands: Vec<Candidate> = loaded
        .iter()
        .map(|l| l.cand.ok_or(error!(AstraeaError::InvalidAdlCandidate)))
        .collect::<Result<_>>()?;
    let result = adl::allocate(cursor.rule, &cands, cursor.shortfall_remaining);

    let order: Vec<usize> = match (cursor.rule, rank_internally) {
        (AdlRule::Queue, true) => adl::rank_queue(&cands),
        _ => (0..cands.len()).collect(),
    };
    for &i in &order {
        let take = result.allocations[i].take;
        let w = adl::pro_rata_weight(&cands[i]);
        let rank = cursor.ranked_until;
        if cursor.rule == AdlRule::Queue {
            cursor.last_score = adl::queue_score(&cands[i]);
        }
        cursor.last_key = cands[i].key;
        execute_take(market, cursor, &mut loaded[i], &cands[i], w, take, rank, market_key, now)?;
    }
    // The allocator never takes more than the shortfall; whatever is left is socialised.
    finalize(market, cursor, market_key, now)
}

/// Sequential water-fill take for batched PRO_RATA_RISK (see handler docs).
/// `s` = shortfall remaining, `w_rem` / `p_rem` = remaining (unprocessed, incl. this one) totals.
fn sequential_pro_rata_take(s: u64, pnl: u64, w: u128, w_rem: u128, p_rem: u64) -> Result<u64> {
    require!(p_rem >= pnl && w_rem >= w, AstraeaError::InvalidAdlCandidate);
    let share: u64 = if w_rem > 0 {
        prop_share_floor(s, w, w_rem)?
    } else if p_rem > 0 {
        prop_share_floor(s, pnl as u128, p_rem as u128)?
    } else {
        0
    };
    let needed = s.saturating_sub(p_rem - pnl);
    Ok(pnl.min(share.max(needed)).min(s))
}

/// floor(s * w / total) with w <= total, total > 0. If `s * w` overflows u128, shift `w` and
/// `total` right by the smallest k that makes it fit (deterministic; total >> k stays >= 1).
fn prop_share_floor(s: u64, w: u128, total: u128) -> Result<u64> {
    require!(total > 0 && w <= total, AstraeaError::DivisionByZero);
    let mut k: u32 = 0;
    loop {
        let wk = w >> k;
        let tk = total >> k;
        if tk == 0 {
            return Err(error!(AstraeaError::MathOverflow));
        }
        if let Some(q) = mul_div_floor(s as u128, wk, tk) {
            let q = to_u64(q).ok_or(AstraeaError::MathOverflow)?;
            return Ok(q.min(s));
        }
        k += 1;
        if k >= 128 {
            return Err(error!(AstraeaError::MathOverflow));
        }
    }
}

/// True iff candidate `c` comes strictly after (prev_score, prev_key) in QUEUE rank order
/// (score desc, then key bytes asc).
fn queue_follows(prev_score: u128, prev_key: &Pubkey, c: &Candidate) -> bool {
    let score = adl::queue_score(c);
    score < prev_score || (score == prev_score && adl::cmp_keys(&c.key, prev_key) == Ordering::Greater)
}

// ------------------------------------------------------------------------------- effects

/// Deleverage one candidate by `take` at the frozen mark and record it as processed.
#[allow(clippy::too_many_arguments)]
fn execute_take<'info>(
    market: &mut Market,
    cursor: &mut AdlCursor,
    l: &mut Loaded<'info>,
    c: &Candidate,
    weight: u128,
    take: u64,
    rank: u32,
    market_key: &Pubkey,
    now: i64,
) -> Result<()> {
    require!(take <= c.pnl && take <= cursor.shortfall_remaining, AstraeaError::MathOverflow);
    let mark = cursor.mark_price;
    let pos = &mut l.pos;
    let side = pos.side;
    let size = pos.size;

    let reduce = adl::size_reduction_for_take(size, c.pnl, take);
    let mut funding_unpaid: u64 = 0;
    if reduce > 0 {
        let realized = position::realized_pnl_on_reduce(side, reduce, pos.entry_price, mark)
            .ok_or(AstraeaError::MathOverflow)?;
        require!(realized >= take as i128, AstraeaError::MathOverflow);
        let excess = realized - take as i128;
        let funding = position::funding_owed(side, reduce, pos.last_funding_index, market.funding_index)
            .ok_or(AstraeaError::MathOverflow)?;

        let old_margin = pos.margin;
        let new_margin_signed = (old_margin as i128)
            .checked_add(excess)
            .and_then(|m| m.checked_sub(funding))
            .ok_or(AstraeaError::MathOverflow)?;
        let new_margin = to_u64(new_margin_signed.max(0) as u128).ok_or(AstraeaError::MathOverflow)?;
        if new_margin_signed < 0 {
            // Funding the margin cannot pay: explicit socialised loss, never dropped silently.
            funding_unpaid = to_u64(new_margin_signed.unsigned_abs()).ok_or(AstraeaError::MathOverflow)?;
            market.total_socialized_loss =
                market.total_socialized_loss.checked_add(funding_unpaid).ok_or(AstraeaError::MathOverflow)?;
            msg!("adl: funding unpaid {} on {} socialised", funding_unpaid, pos.key());
        }

        pos.margin = new_margin;
        pos.size = size - reduce;
        if pos.size == 0 {
            pos.entry_price = 0;
            // Funding on the whole (now closed) size has been settled above.
            pos.last_funding_index = market.funding_index;
            // position_count = number of currently open (non-flat) positions.
            market.position_count = market.position_count.saturating_sub(1);
        }
        let net_realized = to_i64(excess).ok_or(AstraeaError::MathOverflow)?;
        pos.realized_pnl = pos.realized_pnl.checked_add(net_realized).ok_or(AstraeaError::MathOverflow)?;
        pos.adl_taken_total = pos.adl_taken_total.checked_add(take).ok_or(AstraeaError::MathOverflow)?;
        pos.last_update_ts = now;

        market.total_margin = if new_margin >= old_margin {
            market.total_margin.checked_add(new_margin - old_margin)
        } else {
            market.total_margin.checked_sub(old_margin - new_margin)
        }
        .ok_or(AstraeaError::MathOverflow)?;
        match side {
            Side::Long => {
                market.open_interest_long =
                    market.open_interest_long.checked_sub(reduce).ok_or(AstraeaError::MathOverflow)?
            }
            Side::Short => {
                market.open_interest_short =
                    market.open_interest_short.checked_sub(reduce).ok_or(AstraeaError::MathOverflow)?
            }
        }
    }
    // event_id + 1 so that event 0 is distinguishable from the default 0 (= never processed).
    pos.last_adl_event_id = cursor.event_id.checked_add(1).ok_or(AstraeaError::MathOverflow)?;

    cursor.shortfall_remaining -= take;
    cursor.total_taken = cursor.total_taken.checked_add(take).ok_or(AstraeaError::MathOverflow)?;
    cursor.total_candidate_pnl =
        cursor.total_candidate_pnl.checked_sub(c.pnl).ok_or(AstraeaError::MathOverflow)?;
    cursor.total_weight = cursor.total_weight.checked_sub(weight).ok_or(AstraeaError::MathOverflow)?;
    cursor.ranked_until = cursor.ranked_until.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
    market.total_adl_taken = market.total_adl_taken.checked_add(take).ok_or(AstraeaError::MathOverflow)?;

    pos.exit(&crate::ID)?;

    if take > 0 || funding_unpaid > 0 {
        emit!(AdlExecuted {
            market: *market_key,
            event_id: cursor.event_id,
            position: pos.key(),
            owner: pos.owner,
            rule: cursor.rule,
            rank,
            taken: take,
            size_reduced: reduce,
            mark_price: mark,
            shortfall_remaining: cursor.shortfall_remaining,
            ts: now,
            funding_unpaid,
        });
    }
    Ok(())
}

/// Close the event: socialise whatever shortfall is left (explicitly), mark the cursor done and
/// release the market.
fn finalize(market: &mut Market, cursor: &mut AdlCursor, market_key: &Pubkey, now: i64) -> Result<()> {
    let rest = cursor.shortfall_remaining;
    cursor.socialized = cursor.socialized.checked_add(rest).ok_or(AstraeaError::MathOverflow)?;
    cursor.shortfall_remaining = 0;
    cursor.done = true;
    market.total_socialized_loss =
        market.total_socialized_loss.checked_add(rest).ok_or(AstraeaError::MathOverflow)?;
    market.adl_in_progress = false;
    market.active_adl_cursor = Pubkey::default();

    if rest > 0 {
        emit!(SocializedLoss {
            market: *market_key,
            event_id: cursor.event_id,
            shortfall_total: cursor.shortfall_total,
            covered: cursor.total_taken,
            socialized: cursor.socialized,
            ts: now,
        });
    }
    msg!(
        "adl event {} done: taken={} socialized={}",
        cursor.event_id,
        cursor.total_taken,
        cursor.socialized
    );
    Ok(())
}

// ------------------------------------------------------------------------------- loading

fn candidate_side_oi(market: &Market, bankrupt_side: Side) -> u64 {
    match bankrupt_side.opposite() {
        Side::Long => market.open_interest_long,
        Side::Short => market.open_interest_short,
    }
}

/// Deserialize and validate every account in the batch: writable, program-owned `Position`
/// (discriminator), stored PDA seeds, this market, candidate side, open (size > 0). Computes pnl,
/// equity and notional at the frozen mark.
fn load_batch<'info>(
    batch: &'info [AccountInfo<'info>],
    market: &Market,
    cursor: &AdlCursor,
    market_key: &Pubkey,
) -> Result<Vec<Loaded<'info>>> {
    let cand_side = cursor.bankrupt_side.opposite();
    let mark = cursor.mark_price;
    let mut out = Vec::with_capacity(batch.len());
    for ai in batch.iter() {
        require!(ai.is_writable, AstraeaError::InvalidAdlCandidate);
        require_keys_eq!(*ai.owner, crate::ID, AstraeaError::InvalidAdlCandidate);
        let pos: Account<'info, Position> = Account::try_from(ai)?;
        require_keys_eq!(pos.market, *market_key, AstraeaError::InvalidAdlCandidate);
        let expected = Pubkey::create_program_address(
            &[POSITION_SEED, market_key.as_ref(), pos.owner.as_ref(), &[pos.bump]],
            &crate::ID,
        )
        .map_err(|_| error!(AstraeaError::InvalidAdlCandidate))?;
        require_keys_eq!(expected, *ai.key, AstraeaError::InvalidAdlCandidate);
        require!(pos.size > 0, AstraeaError::InvalidAdlCandidate);
        require!(pos.side == cand_side, AstraeaError::InvalidAdlCandidate);

        let pnl = position::unrealized_pnl(pos.side, pos.size, pos.entry_price, mark)
            .ok_or(AstraeaError::MathOverflow)?;
        let cand = if pnl > 0 {
            let funding = position::funding_owed(pos.side, pos.size, pos.last_funding_index, market.funding_index)
                .ok_or(AstraeaError::MathOverflow)?;
            let eq = position::equity(pos.margin, pnl, funding).ok_or(AstraeaError::MathOverflow)?;
            let notional = position::notional(pos.size, mark).ok_or(AstraeaError::MathOverflow)?;
            Some(Candidate {
                key: *ai.key,
                pnl: to_u64(pnl as u128).ok_or(AstraeaError::MathOverflow)?,
                margin: pos.margin,
                equity: to_u64(eq.max(0) as u128).ok_or(AstraeaError::MathOverflow)?,
                notional: to_u64(notional).ok_or(AstraeaError::MathOverflow)?,
            })
        } else {
            None
        };
        out.push(Loaded { pos, cand });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The on-chain ranking buffer built by insertion (in snapshot = key order) must equal
    /// `rank_queue` order for QUEUE and key order for PRO_RATA_RISK.
    #[test]
    fn ranking_insertion_matches_rank_queue() {
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut rnd = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for n in [0usize, 1, 2, 9, 40] {
            let mut cands: Vec<Candidate> = (0..n)
                .map(|_| {
                    let mut k = [0u8; 32];
                    for b in k.iter_mut() {
                        *b = (rnd() & 0xff) as u8;
                    }
                    // Few distinct values so score ties (broken by key) happen.
                    let pnl = 1 + rnd() % 4;
                    let margin = 1 + rnd() % 3;
                    Candidate { key: Pubkey::new_from_array(k), pnl, margin, equity: margin + pnl, notional: 10 * (1 + rnd() % 3) }
                })
                .collect();
            // Snapshot order: key ascending.
            cands.sort_by(|a, b| adl::cmp_keys(&a.key, &b.key));
            for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
                let mut data = vec![0u8; RANK_HEADER + n * ADL_RANK_ENTRY_LEN];
                for c in &cands {
                    insert_entry(&mut data, rule, ranking_score(rule, c), &c.key).unwrap();
                }
                let got: Vec<Pubkey> = (0..n).map(|i| read_entry(&data, i).1).collect();
                let want: Vec<Pubkey> = match rule {
                    AdlRule::Queue => adl::rank_queue(&cands).into_iter().map(|i| cands[i].key).collect(),
                    AdlRule::ProRataRisk => cands.iter().map(|c| c.key).collect(),
                };
                assert_eq!(got, want, "n={n} rule={rule:?}");
                let len = u32::from_le_bytes(data[RANK_LEN_OFFSET..RANK_LEN_OFFSET + 4].try_into().unwrap());
                assert_eq!(len as usize, n);
            }
        }
    }

    /// Parity with packages/core `allocateProRataSequential` (vectors generated from TS; keys
    /// ascend with the index, so input order == key order).
    #[test]
    fn sequential_pro_rata_matches_core() {
        let cases: Vec<(Vec<(u64, u64, u64, u64)>, u64, Vec<u64>)> = vec![
(vec![(239609467u64,66744274u64,573626884u64,3856434188u64),(57433918u64,77549611u64,339733095u64,2894932799u64),(495263569u64,22352368u64,21384312u64,4242679299u64),(69052210u64,92717697u64,504220423u64,2677974140u64),(22378788u64,23096171u64,8344302u64,1266243129u64),(88307381u64,94984416u64,273917324u64,2807030450u64),(201105721u64,30493242u64,471833930u64,3314109891u64),(26310475u64,85902459u64,263270425u64,4752556085u64),(269386066u64,28731599u64,553449456u64,1909290037u64)], 587539038u64, vec![8775944u64,2666260u64,495263569u64,3960876u64,22378788u64,13250110u64,20682215u64,6954225u64,13607051u64]),
(vec![(318401106u64,25082330u64,162748341u64,4116013087u64),(313046981u64,52083619u64,513744193u64,1628221368u64),(194365530u64,2984693u64,3921444u64,3122762141u64),(231439659u64,98897312u64,463817769u64,4438620225u64),(37217752u64,87053657u64,82664165u64,4516030526u64),(80491528u64,92372288u64,374606900u64,3736617687u64),(368571117u64,62732635u64,552378555u64,2318438517u64),(53861823u64,90310169u64,467374182u64,4575962413u64),(446129726u64,65562063u64,124015338u64,1540513592u64)], 613057566u64, vec![27971377u64,3446316u64,194365530u64,67714394u64,37217752u64,26925772u64,51879424u64,17685358u64,185851643u64]),
(vec![(290195267u64,44694136u64,8034544u64,3412747784u64),(85549110u64,86523640u64,18997451u64,4240899392u64),(440678351u64,311403u64,47071653u64,2148169691u64),(342111971u64,54136492u64,260491880u64,2183384632u64),(415936398u64,99338044u64,417959299u64,4889747356u64),(351611574u64,96970950u64,418308463u64,4300475574u64),(412407941u64,86157981u64,356639021u64,3364025886u64),(166194417u64,94318906u64,535840965u64,1361288401u64),(156146486u64,80866242u64,292124615u64,2611001014u64)], 2394748363u64, vec![290195267u64,85549110u64,440678351u64,265348314u64,415936398u64,347819025u64,374306895u64,40625700u64,134289303u64]),
(vec![(8621516u64,19638043u64,128506023u64,545789024u64),(430872309u64,5337655u64,467665715u64,4488140676u64),(257641834u64,79839913u64,125411931u64,2641068715u64),(254716379u64,10061302u64,211927362u64,341958336u64),(271839745u64,80792590u64,310428246u64,4614822998u64),(72228381u64,31465415u64,73206218u64,2440333351u64),(198692727u64,86887775u64,580061724u64,1078870422u64),(265426912u64,71202813u64,35814543u64,2729060141u64),(257169199u64,72624176u64,400425905u64,2694457631u64),(403379911u64,96604013u64,125618134u64,489785798u64)], 242058891u64, vec![219635u64,24802592u64,32544289u64,2465246u64,24239537u64,14441976u64,2216636u64,121315480u64,10379721u64,9433779u64]),
(vec![(286239386u64,11816996u64,479703029u64,3678026602u64),(107953505u64,85595493u64,428656758u64,4769658912u64),(447399129u64,62043994u64,352949008u64,3776794058u64),(314938998u64,44253182u64,207541836u64,281152999u64),(60048628u64,52858868u64,479235131u64,4749014238u64),(417787351u64,76858631u64,265179381u64,2213729406u64),(319855341u64,12914088u64,127298330u64,3827356285u64),(321654986u64,44012658u64,450693203u64,3753119481u64),(10694730u64,86925991u64,349233617u64,4523925241u64),(112626962u64,34876083u64,592620748u64,2893698795u64),(386659342u64,82196648u64,375442693u64,2224417574u64),(356972787u64,26511807u64,34157891u64,3362036329u64),(186087357u64,65368541u64,344019416u64,1872552026u64),(487013681u64,97107210u64,330585372u64,4284418055u64)], 3815932190u64, vec![286239386u64,107953505u64,447399129u64,314938998u64,60048628u64,417787351u64,319855341u64,321654986u64,10694730u64,112626962u64,386659342u64,356972787u64,186087357u64,487013681u64]),
(vec![(885746998589178u64,50037744u64,566882919u64,4554930083334416u64),(1544608691063944u64,24524859u64,228588248u64,8442711873241453u64),(8230042489341237u64,83501680u64,385153441u64,3355528857489749u64),(6034615883817388u64,26804485u64,262510193u64,4321195753422837u64),(4149301612738623u64,95640827u64,98936541u64,1377744110816834u64),(830475338989418u64,30537820u64,590548709u64,4508183152575353u64),(6768009477406799u64,14759863u64,325681007u64,2441404211429789u64),(1863189813670200u64,67730342u64,501203145u64,8192785374765563u64),(4032038871201815u64,94817351u64,436462378u64,7897601041095081u64)], 13735211670727440u64, vec![215566417729620u64,1544608691063944u64,2205528722793249u64,3055560208268358u64,1777339080604634u64,195009609493511u64,1560600206982176u64,936824707942351u64,2244174025849597u64])
        ];
        for (ci, (cs, shortfall, expected)) in cases.into_iter().enumerate() {
            let cands: Vec<Candidate> = cs
                .iter()
                .enumerate()
                .map(|(i, &(pnl, margin, equity, notional))| Candidate {
                    key: Pubkey::new_from_array([(i + 1) as u8; 32]),
                    pnl,
                    margin,
                    equity,
                    notional,
                })
                .collect();
            let mut w_rem: u128 = cands.iter().map(adl::pro_rata_weight).sum();
            let mut p_rem: u64 = cands.iter().map(|c| c.pnl).sum();
            let mut s = shortfall;
            let mut takes = vec![0u64; cands.len()];
            for (i, c) in cands.iter().enumerate() {
                if s == 0 {
                    break;
                }
                let w = adl::pro_rata_weight(c);
                let t = sequential_pro_rata_take(s, c.pnl, w, w_rem, p_rem).unwrap();
                takes[i] = t;
                s -= t;
                w_rem -= w;
                p_rem -= c.pnl;
            }
            assert_eq!(takes, expected, "case {ci}");
        }
    }
}
