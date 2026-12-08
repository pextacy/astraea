use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::PositionModified;
use crate::math::fixed::{bps_of_floor, mul_div_ceil, to_i64, to_u64};
use crate::math::position::{
    equity, funding_owed, initial_margin, is_liquidatable, maintenance_margin, new_entry_price, realized_pnl_on_reduce,
    unrealized_pnl,
};
use crate::oracle::load_price;
use crate::state::{InsuranceFund, Market, Position, Side};

/// Trader: change size by a signed delta in the position's own direction
/// (`size_delta > 0` increases, `< 0` reduces; flipping through zero is rejected (close first)).
/// Increase: new average entry, initial-margin check. Reduce: realise PnL into margin.
/// Funding settled first. Emits `PositionModified`.
///
/// Margin rules (all at a validated oracle price, maintenance = mm_base_bps + mm_addon_bps):
/// - increase: post-trade equity >= initial margin and >= maintenance on the new size;
/// - reduce: realised PnL and fee must not push margin below zero, and a remaining (non-zero)
///   position must not be liquidatable afterwards. Reducing to exactly zero leaves the position
///   flat with its margin kept (withdrawable via `withdraw_collateral`).
/// Fees: insurance share (`fee_ins_bps`) credited to `InsuranceFund.balance`; the rest stays in
/// the vault as protocol revenue. Rejected while an ADL event is in progress.
#[derive(Accounts)]
pub struct ModifyPosition<'info> {
    pub owner: Signer<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump = position.bump,
        has_one = owner,
        has_one = market,
    )]
    pub position: Box<Account<'info, Position>>,

    #[account(
        mut,
        seeds = [INSURANCE_SEED, market.key().as_ref()],
        bump = insurance_fund.bump,
        has_one = market,
    )]
    pub insurance_fund: Box<Account<'info, InsuranceFund>>,

    /// CHECK: validated by `oracle::load_price` (must equal market.oracle).
    #[account(address = market.oracle)]
    pub oracle: UncheckedAccount<'info>,
}

/// Taker fee: ceil(size * price * fee_bps / (1e6 * 1e4)) (rounded against the trader).
fn taker_fee(size: u64, price: u64, fee_bps: u16) -> Option<u64> {
    let sp = (size as u128).checked_mul(price as u128)?;
    let denom = (BASE_SCALE as u128).checked_mul(BPS_SCALE as u128)?;
    to_u64(mul_div_ceil(sp, fee_bps as u128, denom)?)
}

/// `size_delta` base 1e6, signed.
pub fn handler(ctx: Context<ModifyPosition>, size_delta: i64) -> Result<()> {
    require!(size_delta != 0, AstraeaError::InvalidArgument);
    require!(!ctx.accounts.market.adl_in_progress, AstraeaError::AdlInProgress);
    require!(ctx.accounts.position.size > 0, AstraeaError::PositionFlat);

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let position_key = ctx.accounts.position.key();
    let owner_key = ctx.accounts.owner.key();

    let px = load_price(&ctx.accounts.market, &market_key, &ctx.accounts.oracle.to_account_info(), &clock)?;
    let price = px.price;
    require!(price > 0, AstraeaError::InvalidPrice);
    // No round trip at one price: a reduce, increase or close must use a price published after
    // the position's last trade, so nobody can open at a lagging on-chain price, post a newer
    // one and close against it in the same transaction.
    require!(px.publish_ts > ctx.accounts.position.last_update_ts, AstraeaError::PriceNotNewerThanTrade);

    let market = &mut ctx.accounts.market;
    let position = &mut ctx.accounts.position;
    let insurance = &mut ctx.accounts.insurance_fund;
    market.accrue_funding(price, now).ok_or(AstraeaError::MathOverflow)?;

    let side: Side = position.side;
    let old_size = position.size;
    let old_margin = position.margin;

    // ---- 1. settle funding into margin (positive owed = trader pays)
    let owed = funding_owed(side, old_size, position.last_funding_index, market.funding_index)
        .ok_or(AstraeaError::MathOverflow)?;
    let mut margin_i: i128 = (old_margin as i128).checked_sub(owed).ok_or(AstraeaError::MathOverflow)?;
    require!(margin_i >= 0, AstraeaError::InsufficientMargin);
    position.last_funding_index = market.funding_index;

    let mm_bps = (market.mm_base_bps as u64).checked_add(market.mm_addon_bps as u64).ok_or(AstraeaError::MathOverflow)?;

    let mut realized: i128 = 0;
    let new_size: u64;
    let new_entry: u64;
    let fee: u64;

    if size_delta > 0 {
        // ---- 2a. increase on the same side
        let add = size_delta as u64;
        fee = taker_fee(add, price, market.taker_fee_bps).ok_or(AstraeaError::MathOverflow)?;
        margin_i = margin_i.checked_sub(fee as i128).ok_or(AstraeaError::MathOverflow)?;
        require!(margin_i >= 0, AstraeaError::InsufficientMargin);

        new_size = old_size.checked_add(add).ok_or(AstraeaError::MathOverflow)?;
        new_entry = new_entry_price(position.side, old_size, position.entry_price, add, price).ok_or(AstraeaError::MathOverflow)?;

        let m = to_u64(margin_i as u128).ok_or(AstraeaError::MathOverflow)?;
        let pnl = unrealized_pnl(side, new_size, new_entry, price).ok_or(AstraeaError::MathOverflow)?;
        let eq = equity(m, pnl, 0).ok_or(AstraeaError::MathOverflow)?;
        let im = initial_margin(new_size, price, market.im_bps as u64).ok_or(AstraeaError::MathOverflow)?;
        let mm = maintenance_margin(new_size, price, mm_bps).ok_or(AstraeaError::MathOverflow)?;
        require!(eq >= 0 && (eq as u128) >= im, AstraeaError::InsufficientMargin);
        require!(!is_liquidatable(eq, mm), AstraeaError::InsufficientMargin);

        match side {
            Side::Long => {
                market.open_interest_long = market.open_interest_long.checked_add(add).ok_or(AstraeaError::MathOverflow)?
            }
            Side::Short => {
                market.open_interest_short =
                    market.open_interest_short.checked_add(add).ok_or(AstraeaError::MathOverflow)?
            }
        }
    } else {
        // ---- 2b. reduce (never through zero)
        let reduce = size_delta.unsigned_abs();
        require!(reduce <= old_size, AstraeaError::InvalidArgument);

        realized = realized_pnl_on_reduce(side, reduce, position.entry_price, price).ok_or(AstraeaError::MathOverflow)?;
        fee = taker_fee(reduce, price, market.taker_fee_bps).ok_or(AstraeaError::MathOverflow)?;
        margin_i = margin_i
            .checked_add(realized)
            .and_then(|v| v.checked_sub(fee as i128))
            .ok_or(AstraeaError::MathOverflow)?;
        // A reduce that would leave negative margin is a bankrupt position: liquidate instead.
        require!(margin_i >= 0, AstraeaError::InsufficientMargin);

        new_size = old_size - reduce;
        new_entry = if new_size == 0 { 0 } else { position.entry_price };

        if new_size > 0 {
            let m = to_u64(margin_i as u128).ok_or(AstraeaError::MathOverflow)?;
            let pnl = unrealized_pnl(side, new_size, new_entry, price).ok_or(AstraeaError::MathOverflow)?;
            let eq = equity(m, pnl, 0).ok_or(AstraeaError::MathOverflow)?;
            let mm = maintenance_margin(new_size, price, mm_bps).ok_or(AstraeaError::MathOverflow)?;
            require!(!is_liquidatable(eq, mm), AstraeaError::InsufficientMargin);
        }

        match side {
            Side::Long => market.open_interest_long = market.open_interest_long.saturating_sub(reduce),
            Side::Short => market.open_interest_short = market.open_interest_short.saturating_sub(reduce),
        }
        if new_size == 0 {
            market.position_count = market.position_count.saturating_sub(1);
        }
    }

    // ---- 3. fee routing (insurance share; remainder = protocol revenue left in the vault)
    let ins_share = to_u64(bps_of_floor(fee as u128, market.fee_ins_bps as u64).ok_or(AstraeaError::MathOverflow)?)
        .ok_or(AstraeaError::MathOverflow)?;
    insurance.balance = insurance.balance.checked_add(ins_share).ok_or(AstraeaError::MathOverflow)?;
    insurance.total_fees_in = insurance.total_fees_in.checked_add(ins_share).ok_or(AstraeaError::MathOverflow)?;

    // ---- 4. write back margin and keep Market.total_margin in step with the change
    let new_margin = to_u64(margin_i as u128).ok_or(AstraeaError::MathOverflow)?;
    if new_margin >= old_margin {
        market.total_margin =
            market.total_margin.checked_add(new_margin - old_margin).ok_or(AstraeaError::MathOverflow)?;
    } else {
        market.total_margin = market.total_margin.saturating_sub(old_margin - new_margin);
    }

    // Realised = trade PnL minus funding paid (fees excluded), informational.
    let realized_net = realized.checked_sub(owed).ok_or(AstraeaError::MathOverflow)?;
    let realized_net_i64 = to_i64(realized_net).ok_or(AstraeaError::MathOverflow)?;
    position.realized_pnl = position.realized_pnl.checked_add(realized_net_i64).ok_or(AstraeaError::MathOverflow)?;
    position.margin = new_margin;
    position.size = new_size;
    position.entry_price = new_entry;
    position.last_update_ts = now;

    market.last_price = price;
    market.last_price_ts = px.publish_ts;

    emit!(PositionModified {
        market: market_key,
        position: position_key,
        owner: owner_key,
        side,
        size_delta,
        new_size,
        entry_price: new_entry,
        margin: new_margin,
        realized_pnl: realized_net_i64,
        price,
        ts: now,
    });
    Ok(())
}
