use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::PositionOpened;
use crate::math::fixed::{bps_of_floor, mul_div_ceil, to_u64};
use crate::math::position::{equity, initial_margin, is_liquidatable, maintenance_margin};
use crate::oracle::load_price;
use crate::state::{InsuranceFund, Market, Position, Side};

/// Trader: open a position from flat. Optionally deposits `margin_deposit` first (0 = none).
/// Checks: valid oracle price, equity after fee >= initial margin (im_bps) and >= maintenance
/// (mm_base_bps + mm_addon_bps). Taker fee -> insurance share (fee_ins_bps) is credited to
/// `InsuranceFund.balance`; the rest of the fee stays in the vault as untracked protocol revenue
/// (it leaves `Market.total_margin`, so it acts as a solvency buffer). Emits `PositionOpened`.
/// Rejected while an ADL event is in progress (ranking state must stay frozen).
#[derive(Accounts)]
pub struct OpenPosition<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub position: Box<Account<'info, Position>>,

    #[account(
        mut,
        seeds = [INSURANCE_SEED, market.key().as_ref()],
        bump = insurance_fund.bump,
        has_one = market,
    )]
    pub insurance_fund: Box<Account<'info, InsuranceFund>>,

    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = market.collateral_mint,
        token::authority = owner,
    )]
    pub user_collateral: Box<Account<'info, TokenAccount>>,

    /// CHECK: validated by `oracle::load_price` (must equal market.oracle).
    #[account(address = market.oracle)]
    pub oracle: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Taker fee: ceil(size * price * fee_bps / (1e6 * 1e4)) (rounded against the trader).
fn taker_fee(size: u64, price: u64, fee_bps: u16) -> Option<u64> {
    let sp = (size as u128).checked_mul(price as u128)?;
    let denom = (BASE_SCALE as u128).checked_mul(BPS_SCALE as u128)?;
    to_u64(mul_div_ceil(sp, fee_bps as u128, denom)?)
}

/// `size` base 1e6 (> 0); `margin_deposit` quote 1e6.
pub fn handler(ctx: Context<OpenPosition>, side: Side, size: u64, margin_deposit: u64) -> Result<()> {
    require!(size > 0, AstraeaError::InvalidArgument);
    require!(!ctx.accounts.market.adl_in_progress, AstraeaError::AdlInProgress);

    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let owner_key = ctx.accounts.owner.key();
    let position_key = ctx.accounts.position.key();

    // ---- initialise a freshly created Position (init_if_needed leaves it zeroed)
    {
        let position = &mut ctx.accounts.position;
        if position.market == Pubkey::default() {
            position.market = market_key;
            position.owner = owner_key;
            position.bump = ctx.bumps.position;
            position.side = side;
            position.size = 0;
            position.entry_price = 0;
            position.margin = 0;
            position.last_funding_index = ctx.accounts.market.funding_index;
            position.realized_pnl = 0;
            position.adl_taken_total = 0;
            position.last_adl_event_id = 0;
            position.open_ts = now;
            position.last_update_ts = now;
        }
        require_keys_eq!(position.market, market_key, AstraeaError::InvalidArgument);
        require_keys_eq!(position.owner, owner_key, AstraeaError::Unauthorized);
        require!(position.size == 0, AstraeaError::PositionNotFlat);
    }

    // ---- optional margin deposit (user -> vault)
    if margin_deposit > 0 {
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_collateral.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            margin_deposit,
        )?;
        let position = &mut ctx.accounts.position;
        position.margin = position.margin.checked_add(margin_deposit).ok_or(AstraeaError::MathOverflow)?;
        let market = &mut ctx.accounts.market;
        market.total_margin = market.total_margin.checked_add(margin_deposit).ok_or(AstraeaError::MathOverflow)?;
    }

    // ---- validated oracle price (stale / wide-confidence prices are rejected)
    let px = load_price(&ctx.accounts.market, &market_key, &ctx.accounts.oracle.to_account_info(), &clock)?;
    let price = px.price;
    require!(price > 0, AstraeaError::InvalidPrice);

    let market = &mut ctx.accounts.market;
    let position = &mut ctx.accounts.position;
    let insurance = &mut ctx.accounts.insurance_fund;
    market.accrue_funding(price, now).ok_or(AstraeaError::MathOverflow)?;

    // ---- taker fee (paid out of margin)
    let fee = taker_fee(size, price, market.taker_fee_bps).ok_or(AstraeaError::MathOverflow)?;
    require!(position.margin >= fee, AstraeaError::InsufficientMargin);
    let margin_after_fee = position.margin - fee;

    // ---- margin checks at entry (pnl = 0, funding = 0 since index is snapshotted now)
    let eq = equity(margin_after_fee, 0, 0).ok_or(AstraeaError::MathOverflow)?;
    let im = initial_margin(size, price, market.im_bps as u64).ok_or(AstraeaError::MathOverflow)?;
    let mm_bps = (market.mm_base_bps as u64).checked_add(market.mm_addon_bps as u64).ok_or(AstraeaError::MathOverflow)?;
    let mm = maintenance_margin(size, price, mm_bps).ok_or(AstraeaError::MathOverflow)?;
    require!(eq >= 0 && (eq as u128) >= im, AstraeaError::InsufficientMargin);
    require!(!is_liquidatable(eq, mm), AstraeaError::InsufficientMargin);

    // ---- fee routing
    let ins_share = to_u64(bps_of_floor(fee as u128, market.fee_ins_bps as u64).ok_or(AstraeaError::MathOverflow)?)
        .ok_or(AstraeaError::MathOverflow)?;
    insurance.balance = insurance.balance.checked_add(ins_share).ok_or(AstraeaError::MathOverflow)?;
    insurance.total_fees_in = insurance.total_fees_in.checked_add(ins_share).ok_or(AstraeaError::MathOverflow)?;
    // The whole fee leaves trader margin; the non-insurance part is protocol revenue in the vault.
    market.total_margin = market.total_margin.saturating_sub(fee);

    // ---- position state
    position.side = side;
    position.size = size;
    position.entry_price = price;
    position.margin = margin_after_fee;
    position.last_funding_index = market.funding_index;
    position.open_ts = now;
    position.last_update_ts = now;

    // ---- market aggregates
    match side {
        Side::Long => {
            market.open_interest_long = market.open_interest_long.checked_add(size).ok_or(AstraeaError::MathOverflow)?
        }
        Side::Short => {
            market.open_interest_short = market.open_interest_short.checked_add(size).ok_or(AstraeaError::MathOverflow)?
        }
    }
    market.position_count = market.position_count.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
    market.last_price = price;
    market.last_price_ts = px.publish_ts;

    emit!(PositionOpened {
        market: market_key,
        position: position_key,
        owner: owner_key,
        side,
        size,
        entry_price: price,
        margin: position.margin,
        ts: now,
    });
    Ok(())
}
