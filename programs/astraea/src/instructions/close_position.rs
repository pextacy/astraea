use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::PositionClosed;
use crate::math::fixed::{bps_of_floor, mul_div_ceil, to_i64, to_u64};
use crate::math::position::{equity, funding_owed, realized_pnl_on_reduce};
use crate::oracle::load_price;
use crate::state::{InsuranceFund, Market, Position, Side};

/// Trader: close the whole position at a valid oracle price, realise PnL, pay fee, and send the
/// remaining margin (if > 0) back to `user_collateral`. The Position account is kept (flat) so
/// its history stays on the ledger. Emits `PositionClosed`.
///
/// Settlement: equity = margin + pnl - funding_owed. Negative equity means bad debt; such a
/// position cannot be closed by its owner and must go through `liquidate`. The fee is capped at
/// equity. The payout comes from the shared vault and may never touch the tokens backing
/// `InsuranceFund.balance`. Rejected while an ADL event is in progress (a candidate could
/// otherwise exit with the PnL the cursor is about to take).
#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(mut)]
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
}

/// Taker fee: ceil(size * price * fee_bps / (1e6 * 1e4)) (rounded against the trader).
fn taker_fee(size: u64, price: u64, fee_bps: u16) -> Option<u64> {
    let sp = (size as u128).checked_mul(price as u128)?;
    let denom = (BASE_SCALE as u128).checked_mul(BPS_SCALE as u128)?;
    to_u64(mul_div_ceil(sp, fee_bps as u128, denom)?)
}

pub fn handler(ctx: Context<ClosePosition>) -> Result<()> {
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

    let (payout, size, realized_net_i64, symbol, market_bump) = {
        let market = &mut ctx.accounts.market;
        let position = &mut ctx.accounts.position;
        let insurance = &mut ctx.accounts.insurance_fund;
        market.accrue_funding(price, now).ok_or(AstraeaError::MathOverflow)?;

        let side: Side = position.side;
        let size = position.size;
        let old_margin = position.margin;

        // ---- PnL, funding and equity at the validated price
        let pnl = realized_pnl_on_reduce(side, size, position.entry_price, price).ok_or(AstraeaError::MathOverflow)?;
        let owed = funding_owed(side, size, position.last_funding_index, market.funding_index)
            .ok_or(AstraeaError::MathOverflow)?;
        let eq = equity(old_margin, pnl, owed).ok_or(AstraeaError::MathOverflow)?;
        // Bad debt: owner cannot close; `liquidate` routes it to insurance / ADL.
        require!(eq >= 0, AstraeaError::InsufficientMargin);
        let eq_u = to_u64(eq as u128).ok_or(AstraeaError::MathOverflow)?;

        // ---- fee (capped at equity) and routing
        let fee_full = taker_fee(size, price, market.taker_fee_bps).ok_or(AstraeaError::MathOverflow)?;
        let fee = fee_full.min(eq_u);
        let ins_share = to_u64(bps_of_floor(fee as u128, market.fee_ins_bps as u64).ok_or(AstraeaError::MathOverflow)?)
            .ok_or(AstraeaError::MathOverflow)?;
        insurance.balance = insurance.balance.checked_add(ins_share).ok_or(AstraeaError::MathOverflow)?;
        insurance.total_fees_in = insurance.total_fees_in.checked_add(ins_share).ok_or(AstraeaError::MathOverflow)?;

        let payout = eq_u - fee;

        // ---- solvency: the payout may only use vault tokens not backing the insurance balance
        let free = ctx.accounts.vault.amount.saturating_sub(insurance.balance);
        require!(payout <= free, AstraeaError::InsufficientCollateral);

        // ---- market aggregates
        match side {
            Side::Long => market.open_interest_long = market.open_interest_long.saturating_sub(size),
            Side::Short => market.open_interest_short = market.open_interest_short.saturating_sub(size),
        }
        market.position_count = market.position_count.saturating_sub(1);
        // The position's whole recorded margin leaves trader accounting (paid out, fee, or loss).
        market.total_margin = market.total_margin.saturating_sub(old_margin);
        market.last_price = price;
        market.last_price_ts = px.publish_ts;

        // ---- flatten the position (account kept for the ledger)
        let realized_net = pnl.checked_sub(owed).ok_or(AstraeaError::MathOverflow)?;
        let realized_net_i64 = to_i64(realized_net).ok_or(AstraeaError::MathOverflow)?;
        position.realized_pnl = position.realized_pnl.checked_add(realized_net_i64).ok_or(AstraeaError::MathOverflow)?;
        position.size = 0;
        position.entry_price = 0;
        position.margin = 0;
        position.last_funding_index = market.funding_index;
        position.last_update_ts = now;

        (payout, size, realized_net_i64, market.symbol.clone(), market.bump)
    };

    // ---- pay out remaining margin (vault -> user), signed by the market PDA
    if payout > 0 {
        let bump = [market_bump];
        let seeds: &[&[u8]] = &[MARKET_SEED, symbol.as_bytes(), &bump];
        let signer: &[&[&[u8]]] = &[seeds];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.user_collateral.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                signer,
            ),
            payout,
        )?;
    }

    emit!(PositionClosed {
        market: market_key,
        position: position_key,
        owner: owner_key,
        size,
        exit_price: price,
        realized_pnl: realized_net_i64,
        margin_returned: payout,
        ts: now,
    });
    Ok(())
}
