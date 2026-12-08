use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::CollateralWithdrawn;
use crate::math::position::{funding_owed, initial_margin, maintenance_margin, unrealized_pnl};
use crate::oracle;
use crate::state::{InsuranceFund, Market, Position};

/// Trader: withdraw free margin. If the position is open, remaining equity must stay >=
/// initial margin at a valid oracle price. Blocked while an ADL event is in progress.
/// Emits `CollateralWithdrawn`.
///
/// Conservative equity for the check (rounding against the trader): unrealised GAINS are not
/// counted (they can still be taken by ADL), unrealised losses and owed funding are:
/// `equity_after = margin - amount + min(pnl, 0) - funding_owed`, and it must be
/// `>= max(initial_margin(im_bps), maintenance(mm_base_bps + mm_addon_bps))` at the oracle price.
#[derive(Accounts)]
pub struct WithdrawCollateral<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        mut,
        seeds = [MARKET_SEED, market.symbol.as_bytes()],
        bump = market.bump,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump = position.bump,
        has_one = owner,
        has_one = market,
    )]
    pub position: Box<Account<'info, Position>>,

    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,

    /// Read-only: the withdrawal may never touch vault tokens backing `InsuranceFund.balance`.
    #[account(
        seeds = [INSURANCE_SEED, market.key().as_ref()],
        bump = insurance_fund.bump,
        has_one = market,
    )]
    pub insurance_fund: Box<Account<'info, InsuranceFund>>,

    #[account(
        mut,
        token::mint = market.collateral_mint,
        token::authority = owner,
    )]
    pub user_collateral: Box<Account<'info, TokenAccount>>,

    /// CHECK: validated by `oracle::load_price` (must equal market.oracle). Only read when the
    /// position is open.
    #[account(address = market.oracle)]
    pub oracle: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
}

pub fn handler(ctx: Context<WithdrawCollateral>, amount: u64) -> Result<()> {
    require!(amount > 0, AstraeaError::InvalidArgument);
    require!(!ctx.accounts.market.adl_in_progress, AstraeaError::AdlInProgress);

    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    let owner_key = ctx.accounts.owner.key();
    let position_key = ctx.accounts.position.key();

    let margin = ctx.accounts.position.margin;
    require!(amount <= margin, AstraeaError::InsufficientCollateral);
    let margin_after = margin - amount;

    // ---- margin check for open positions
    let size = ctx.accounts.position.size;
    if size > 0 {
        let oracle_ai = ctx.accounts.oracle.to_account_info();
        let px = oracle::load_price(&ctx.accounts.market, &market_key, &oracle_ai, &clock)?;
        let price = px.price;
        // Funding owed up to now counts against the withdrawal, not only what was last accrued.
        ctx.accounts.market.accrue_funding(price, clock.unix_timestamp).ok_or(AstraeaError::MathOverflow)?;

        let market = &ctx.accounts.market;
        let position = &ctx.accounts.position;

        let pnl = unrealized_pnl(position.side, size, position.entry_price, price)
            .ok_or(AstraeaError::MathOverflow)?;
        let pnl_counted = pnl.min(0);
        let funding = funding_owed(position.side, size, position.last_funding_index, market.funding_index)
            .ok_or(AstraeaError::MathOverflow)?;
        let equity_after = (margin_after as i128)
            .checked_add(pnl_counted)
            .and_then(|e| e.checked_sub(funding))
            .ok_or(AstraeaError::MathOverflow)?;

        let im = initial_margin(size, price, market.im_bps as u64).ok_or(AstraeaError::MathOverflow)?;
        let mm_bps = (market.mm_base_bps as u64)
            .checked_add(market.mm_addon_bps as u64)
            .ok_or(AstraeaError::MathOverflow)?;
        let mm = maintenance_margin(size, price, mm_bps).ok_or(AstraeaError::MathOverflow)?;
        let required = im.max(mm);
        let required_i = i128::try_from(required).map_err(|_| error!(AstraeaError::MathOverflow))?;
        require!(equity_after >= required_i, AstraeaError::WithdrawBreachesMargin);

        let market = &mut ctx.accounts.market;
        market.last_price = price;
        market.last_price_ts = px.publish_ts;
    }

    // ---- solvency: never pay out tokens backing the insurance balance (same rule as close)
    let free = ctx.accounts.vault.amount.saturating_sub(ctx.accounts.insurance_fund.balance);
    require!(amount <= free, AstraeaError::InsufficientCollateral);

    // ---- vault -> user, signed by the market PDA
    let symbol = ctx.accounts.market.symbol.clone();
    let bump = [ctx.accounts.market.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[MARKET_SEED, symbol.as_bytes(), &bump]];
    token::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.user_collateral.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
    )?;

    // ---- accounting
    let position = &mut ctx.accounts.position;
    position.margin = margin_after;

    let market = &mut ctx.accounts.market;
    market.total_margin = market.total_margin.checked_sub(amount).ok_or(AstraeaError::MathOverflow)?;

    emit!(CollateralWithdrawn {
        market: market_key,
        position: position_key,
        owner: owner_key,
        amount,
        margin: margin_after,
    });
    Ok(())
}
