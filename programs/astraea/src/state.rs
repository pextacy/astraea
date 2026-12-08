//! Program accounts. Scales: price/quote 1e6, base size 1e6, probability 1e6 = 100%, bps 1e4.
//! Every account uses `#[derive(InitSpace)]`; allocate with `8 + T::INIT_SPACE`.
//! Do not reorder or remove fields (clients decode by layout); append new fields at the end.

use anchor_lang::prelude::*;

use crate::constants::{MAX_SYMBOL_LEN, TWAP_SAMPLES};

// ======================================================================= enums

/// Position direction. `sign()` = +1 for Long, -1 for Short.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum Side {
    Long,
    Short,
}

impl Side {
    pub fn sign(self) -> i128 {
        match self {
            Side::Long => 1,
            Side::Short => -1,
        }
    }
    pub fn opposite(self) -> Side {
        match self {
            Side::Long => Side::Short,
            Side::Short => Side::Long,
        }
    }
}

/// Per-market ADL rule (PLAN 4.3 / 4.4).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum AdlRule {
    /// Industry baseline: rank by (pnl/margin)*leverage, take from the top.
    Queue,
    /// Risk-aware pro-rata: water-filling on weights pnl*leverage, capped at pnl.
    ProRataRisk,
}

/// Price source for a market. `Mock` is only accepted when built with feature `mock-oracle`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum OracleMode {
    /// Pyth pull oracle `PriceUpdateV2` account; feed id must equal `Market.pyth_feed`.
    Pyth,
    /// Program-owned `MockOracle` account (devnet demo, clearly labelled in UI).
    Mock,
}

// ======================================================================= Market

/// Seeds: `["market", symbol.as_bytes()]`.
#[account]
#[derive(InitSpace, Debug)]
pub struct Market {
    /// Admin that ran `init_market` (may set mock prices; has NO power over outcomes or ADL).
    pub authority: Pubkey,
    #[max_len(MAX_SYMBOL_LEN)]
    pub symbol: String,
    pub bump: u8,

    /// Test-USDC mint (6 decimals).
    pub collateral_mint: Pubkey,
    /// Token account PDA `["vault", market]` (authority = market PDA) holding all trader margin
    /// and the insurance fund balance. Insurance is accounting only (`InsuranceFund.balance`).
    pub vault: Pubkey,
    pub vault_bump: u8,
    /// `["insurance", market]`.
    pub insurance_fund: Pubkey,

    // ---- oracle
    pub oracle_mode: OracleMode,
    /// Pyth feed id bytes (used when `oracle_mode == Pyth`).
    pub pyth_feed: [u8; 32],
    /// Oracle account the market reads: Pyth PriceUpdateV2 account or the MockOracle PDA.
    pub oracle: Pubkey,
    /// Last accepted oracle price (1e6) and its publish time; informational for UI/keeper.
    pub last_price: u64,
    pub last_price_ts: i64,

    // ---- margin parameters (bps)
    pub im_bps: u16,
    pub mm_base_bps: u16,
    /// Current applied risk surcharge (moves by <= MAX_ADDON_STEP_BPS per ADDON_STEP_SECS).
    pub mm_addon_bps: u16,
    /// Last computed target add-on (informational).
    pub mm_addon_target_bps: u16,
    pub last_addon_update_ts: i64,
    pub taker_fee_bps: u16,
    /// Current share of fees routed to insurance (bps of fee), driven by the same TWAP.
    pub fee_ins_bps: u16,

    // ---- ADL
    pub adl_rule: AdlRule,
    /// Number of ADL events triggered (incremented by `liquidate` when it opens an ADL event,
    /// i.e. when the insurance fund cannot cover a bankruptcy). Informational; risk windows
    /// resolve from `window_first_adl_ts` (the on-chain trigger time), not from this counter.
    pub adl_count: u64,
    /// Next ADL event id (seed for `AdlCursor`), incremented when `liquidate` opens a cursor.
    pub next_adl_event_id: u64,
    /// True while an `AdlCursor` with shortfall_remaining > 0 exists.
    pub adl_in_progress: bool,
    pub active_adl_cursor: Pubkey,
    /// Cumulative bad debt covered by ADL and socialised (quote 1e6).
    pub total_adl_taken: u64,
    pub total_socialized_loss: u64,

    // ---- open interest / funding
    /// Sum of long / short sizes (base 1e6).
    pub open_interest_long: u64,
    pub open_interest_short: u64,
    /// Cumulative funding index (quote per base unit, FUNDING_SCALE). Longs pay when it rises.
    pub funding_index: i128,
    pub last_funding_ts: i64,
    /// Total margin recorded across positions (quote 1e6), for vault reconciliation.
    pub total_margin: u64,
    /// Number of currently OPEN (size > 0) positions: open_position increments it; close,
    /// reduce-to-zero, liquidate and ADL-to-zero decrement it.
    pub position_count: u64,

    // ---- risk windows
    /// Id of the latest opened window (0 = none yet). Window ids start at 1.
    pub current_window_id: u64,
    pub current_risk_window: Pubkey,
    /// Per-market protocol USDC pool `["pm_pool", market]` owned by the `["pm_authority"]` PDA.
    pub pm_pool: Pubkey,

    pub created_ts: i64,

    /// Trigger time (unix seconds) of the first ADL event opened since the current risk window
    /// was opened; 0 = none. Set by `liquidate` when it opens an ADL event (if still 0), reset to
    /// 0 by `open_risk_window`. `resolve_risk_window` resolves YES iff
    /// `start_ts <= window_first_adl_ts < end_ts`, so neither the timing of `adl_step` /
    /// `resolve_risk_window` calls nor an ADL after `end_ts` can change an outcome.
    pub window_first_adl_ts: i64,
}

impl Market {
    /// Accrue funding from `last_funding_ts` to `now` at `price` with the open interest held over
    /// that interval. Call before any open-interest change. None on overflow.
    pub fn accrue_funding(&mut self, price: u64, now: i64) -> Option<()> {
        let dt = now.checked_sub(self.last_funding_ts)?;
        if dt <= 0 {
            return Some(());
        }
        let delta = crate::math::position::funding_index_delta(price, self.open_interest_long, self.open_interest_short, dt)?;
        // A skewed market whose delta truncated to 0 keeps its clock (bounded), so the time is
        // charged on a later accrual instead of being lost to rounding on every call.
        if delta == 0 && self.open_interest_long != self.open_interest_short && dt < crate::constants::FUNDING_CARRY_MAX_SECS {
            return Some(());
        }
        self.funding_index = self.funding_index.checked_add(delta)?;
        self.last_funding_ts = now;
        Some(())
    }
}

// ======================================================================= Position

/// Seeds: `["pos", market, owner]`. Isolated margin; `size == 0` means flat (side then ignored).
#[account]
#[derive(InitSpace, Debug)]
pub struct Position {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub bump: u8,
    pub side: Side,
    /// Base size, 1e6.
    pub size: u64,
    /// Average entry price, 1e6.
    pub entry_price: u64,
    /// Isolated margin, quote 1e6.
    pub margin: u64,
    /// `Market.funding_index` at last settlement.
    pub last_funding_index: i128,
    /// Realised PnL total (quote 1e6, signed), informational.
    pub realized_pnl: i64,
    /// Total PnL taken from this position by ADL (quote 1e6).
    pub adl_taken_total: u64,
    /// `event_id + 1` of the last ADL event this position was processed in (0 = never processed).
    /// Stored off by one so that event 0 is distinguishable from the default value.
    pub last_adl_event_id: u64,
    pub open_ts: i64,
    /// Time of the last size change (open, modify, close, liquidation, ADL). Close and modify
    /// require an oracle price published after it.
    pub last_update_ts: i64,
}

// ======================================================================= InsuranceFund

/// Seeds: `["insurance", market]`. Tokens live in `Market.vault`; this is the accounting balance.
#[account]
#[derive(InitSpace, Debug)]
pub struct InsuranceFund {
    pub market: Pubkey,
    pub bump: u8,
    /// Quote 1e6.
    pub balance: u64,
    pub total_deposits: u64,
    pub total_fees_in: u64,
    pub total_liquidation_in: u64,
    pub total_paid_out: u64,
}

// ======================================================================= RiskWindow

/// One TWAP sample of the implied ADL probability (pm-AMM YES price).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, Default, InitSpace)]
pub struct TwapSample {
    pub ts: i64,
    /// Probability, 1e6 = 100%.
    pub prob: u64,
}

/// Seeds: `["window", market, window_id.to_le_bytes()]`.
/// A rolling ADL-risk market: "Will ADL trigger on <symbol> before end_ts?"
#[account]
#[derive(InitSpace, Debug)]
pub struct RiskWindow {
    pub market: Pubkey,
    pub window_id: u64,
    pub bump: u8,
    pub start_ts: i64,
    pub end_ts: i64,
    /// Snapshot of `Market.adl_count` at open (informational). The outcome is derived from
    /// `Market.window_first_adl_ts` (see `resolve_risk_window`).
    pub adl_count_at_start: u64,
    /// pm-AMM Market PDA `["market", pm_market_id]` under the pm-AMM program.
    pub pm_market: Pubkey,
    pub pm_market_id: u64,
    pub resolved: bool,
    /// Valid only when resolved.
    pub outcome_yes: bool,
    pub resolved_ts: i64,
    /// Protocol seed liquidity deposited (quote 1e6).
    pub seed_liquidity: u64,

    // ---- TWAP ring buffer
    pub samples: [TwapSample; TWAP_SAMPLES],
    /// Index the NEXT sample is written to.
    pub sample_head: u16,
    /// Number of valid samples (<= TWAP_SAMPLES).
    pub sample_count: u16,
    pub last_sample_ts: i64,
    /// Last computed TWAP (prob 1e6), informational.
    pub last_twap: u64,

    /// Oracle mode of the market when the window was opened. `Mock` windows run on an
    /// admin-set price (devnet demo build, feature `mock-oracle`): the market authority can force
    /// liquidations and therefore the outcome, so UIs must label such windows as admin-controlled.
    pub oracle_mode: OracleMode,
    /// Trigger time of the first ADL event inside `[start_ts, end_ts)`; 0 = none. Written at
    /// resolve (copied from `Market.window_first_adl_ts`).
    pub adl_event_ts: i64,
}

impl RiskWindow {
    /// Append a sample, overwriting the oldest once full.
    pub fn push_sample(&mut self, ts: i64, prob: u64) {
        let head = self.sample_head as usize % TWAP_SAMPLES;
        self.samples[head] = TwapSample { ts, prob };
        self.sample_head = ((head + 1) % TWAP_SAMPLES) as u16;
        if (self.sample_count as usize) < TWAP_SAMPLES {
            self.sample_count += 1;
        }
        self.last_sample_ts = ts;
    }

    /// Valid samples, oldest first.
    pub fn samples_chronological(&self) -> Vec<TwapSample> {
        let count = self.sample_count as usize;
        let head = self.sample_head as usize % TWAP_SAMPLES;
        let start = (head + TWAP_SAMPLES - count) % TWAP_SAMPLES;
        (0..count).map(|i| self.samples[(start + i) % TWAP_SAMPLES]).collect()
    }
}

// ======================================================================= AdlCursor

/// Seeds: `["adl", market, event_id.to_le_bytes()]`. Created by `liquidate` when the insurance
/// fund cannot cover the bankrupt position's deficit; consumed by batched `adl_step` calls.
#[account]
#[derive(InitSpace, Debug)]
pub struct AdlCursor {
    pub market: Pubkey,
    pub event_id: u64,
    pub bump: u8,
    pub rule: AdlRule,
    /// Bankrupt position and its side; candidates are on the opposite side with pnl > 0.
    pub bankrupt_position: Pubkey,
    pub bankrupt_side: Side,
    /// Mark price (1e6) frozen for the whole event (deterministic ranking/allocation).
    pub mark_price: u64,
    pub shortfall_total: u64,
    pub shortfall_remaining: u64,
    /// Number of candidates processed so far (rank index reached).
    pub ranked_until: u32,
    /// Last processed (score, pubkey); enforces descending rank order across batches for QUEUE.
    pub last_score: u128,
    pub last_key: Pubkey,
    /// PRO_RATA_RISK: snapshot of the candidate set totals, committed on the first step.
    pub total_weight: u128,
    pub total_candidate_pnl: u64,
    pub candidate_count: u32,
    pub total_taken: u64,
    /// Remainder that could not be covered by profitable PnL (PLAN 4.5).
    pub socialized: u64,
    pub steps: u32,
    pub done: bool,
    pub created_ts: i64,
}

// ======================================================================= AdlRanking

/// Seeds: `["adl_rank", cursor]`. Created by the first `adl_step` of an event (payer = caller) and
/// grown by PASS 1 (snapshot). It commits the candidate set and its processing order ON CHAIN, so
/// PASS 2 is checked against data the program built itself, never against caller-supplied order.
///
/// Layout: this header (discriminator + `cursor`, `bump`, `len`), followed by `len` raw entries of
/// `ADL_RANK_ENTRY_LEN` = 48 bytes each: `score: u128 LE` (QUEUE: `math::adl::queue_score`;
/// PRO_RATA_RISK: `math::adl::pro_rata_weight`) then `key: [u8; 32]` (Position address).
/// Entries are kept sorted in processing order: QUEUE by (score desc, key bytes asc) = the exact
/// `rank_queue` order; PRO_RATA_RISK by key bytes asc. PASS 2 requires
/// `remaining_accounts[j] == entry[ranked_until + j]`.
#[account]
#[derive(InitSpace, Debug)]
pub struct AdlRanking {
    pub cursor: Pubkey,
    pub bump: u8,
    /// Number of entries that follow the header.
    pub len: u32,
}

// ======================================================================= MockOracle

/// Seeds: `["mock_oracle", market]`. Devnet demo only (feature `mock-oracle`).
#[account]
#[derive(InitSpace, Debug)]
pub struct MockOracle {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub bump: u8,
    /// Price, 1e6.
    pub price: u64,
    /// Confidence, 1e6.
    pub conf: u64,
    pub publish_ts: i64,
}

// ======================================================================= FaucetClaim

/// Seeds: `["faucet_claim", mint, claimer]`. Devnet test-USDC faucet rate limit.
#[account]
#[derive(InitSpace, Debug)]
pub struct FaucetClaim {
    pub claimer: Pubkey,
    pub mint: Pubkey,
    pub bump: u8,
    pub last_claim_ts: i64,
    pub claims: u32,
    /// Quote 1e6.
    pub total_claimed: u64,
}
