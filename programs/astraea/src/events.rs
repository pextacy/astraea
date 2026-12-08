//! Events consumed by the keeper and the ledger UI. Amounts: quote 1e6; sizes: base 1e6; prob 1e6.
use anchor_lang::prelude::*;

use crate::state::{AdlRule, OracleMode, Side};

#[event]
pub struct PositionOpened {
    pub market: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub side: Side,
    pub size: u64,
    pub entry_price: u64,
    pub margin: u64,
    pub ts: i64,
}

#[event]
pub struct PositionModified {
    pub market: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub side: Side,
    /// Signed size change (base 1e6).
    pub size_delta: i64,
    pub new_size: u64,
    pub entry_price: u64,
    pub margin: u64,
    pub realized_pnl: i64,
    pub price: u64,
    pub ts: i64,
}

#[event]
pub struct PositionClosed {
    pub market: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub size: u64,
    pub exit_price: u64,
    pub realized_pnl: i64,
    pub margin_returned: u64,
    pub ts: i64,
}

#[event]
pub struct Liquidated {
    pub market: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub liquidator: Pubkey,
    pub side: Side,
    pub size: u64,
    pub mark_price: u64,
    /// Signed equity at liquidation (quote 1e6).
    pub equity: i64,
    pub to_insurance: u64,
    pub insurance_used: u64,
    /// Deficit the insurance fund could not cover (0 if none). >0 opens an AdlCursor.
    pub shortfall: u64,
    pub adl_event_id: u64,
    pub ts: i64,
}

#[event]
pub struct AdlExecuted {
    pub market: Pubkey,
    pub event_id: u64,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub rule: AdlRule,
    /// Rank index within the event (0-based).
    pub rank: u32,
    /// PnL taken (quote 1e6).
    pub taken: u64,
    pub size_reduced: u64,
    pub mark_price: u64,
    pub shortfall_remaining: u64,
    pub ts: i64,
    /// Funding owed on the reduced size that margin + rounding excess could not pay (quote 1e6).
    /// Never silently dropped: also added to `Market.total_socialized_loss`. Always 0 while the
    /// funding index is not updated.
    pub funding_unpaid: u64,
}

#[event]
pub struct SocializedLoss {
    pub market: Pubkey,
    pub event_id: u64,
    pub shortfall_total: u64,
    pub covered: u64,
    pub socialized: u64,
    pub ts: i64,
}

#[event]
pub struct RiskMarketCreated {
    pub market: Pubkey,
    pub risk_window: Pubkey,
    pub window_id: u64,
    pub pm_market: Pubkey,
    pub pm_market_id: u64,
    pub start_ts: i64,
    pub end_ts: i64,
    pub adl_count_at_start: u64,
    pub seed_liquidity: u64,
    /// `Mock` = admin-set demo price (outcome is admin-influenceable; UIs must label it).
    pub oracle_mode: OracleMode,
}

#[event]
pub struct RiskMarketResolved {
    pub market: Pubkey,
    pub risk_window: Pubkey,
    pub window_id: u64,
    pub pm_market: Pubkey,
    pub outcome_yes: bool,
    pub adl_count_at_start: u64,
    pub adl_count_at_end: u64,
    pub ts: i64,
    /// Trigger time of the first ADL event inside the window (0 = none); YES iff non-zero.
    pub adl_event_ts: i64,
}

#[event]
pub struct RiskAddonUpdated {
    pub market: Pubkey,
    pub twap_prob: u64,
    pub target_bps: u16,
    pub old_bps: u16,
    pub new_bps: u16,
    pub fee_ins_bps: u16,
    pub ts: i64,
}

#[event]
pub struct TwapSampled {
    pub market: Pubkey,
    pub risk_window: Pubkey,
    pub prob: u64,
    pub twap: u64,
    pub sample_count: u16,
    pub ts: i64,
}

#[event]
pub struct CollateralDeposited {
    pub market: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub margin: u64,
}

#[event]
pub struct CollateralWithdrawn {
    pub market: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub margin: u64,
}

#[event]
pub struct InsuranceToppedUp {
    pub market: Pubkey,
    pub depositor: Pubkey,
    pub amount: u64,
    pub balance: u64,
}

#[event]
pub struct MockPriceSet {
    pub market: Pubkey,
    pub price: u64,
    pub conf: u64,
    pub ts: i64,
}

#[event]
pub struct MarketInitialized {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub symbol: String,
    pub oracle_mode: crate::state::OracleMode,
    pub oracle: Pubkey,
    pub pyth_feed: [u8; 32],
    pub adl_rule: AdlRule,
    pub im_bps: u16,
    pub mm_base_bps: u16,
    pub taker_fee_bps: u16,
    pub ts: i64,
}

#[event]
pub struct TestUsdcClaimed {
    pub mint: Pubkey,
    pub claimer: Pubkey,
    pub amount: u64,
    pub claims: u32,
    pub ts: i64,
}
