use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::CollateralDeposited;
use crate::state::{Market, Position, Side};

/// Trader: move test USDC into the market vault and credit isolated margin. Creates the
/// Position (flat) on first use. Emits `CollateralDeposited`.
///
/// While an ADL event is in progress, deposits into an OPEN position are rejected: margin feeds
/// the QUEUE score / PRO_RATA weight, so changing it mid-event would break the frozen ranking.
/// Flat positions may still be funded.
#[derive(Accounts)]
pub struct DepositCollateral<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        mut,
        seeds = [MARKET_SEED, market.symbol.as_bytes()],
        bump = market.bump,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump
    )]
    pub position: Box<Account<'info, Position>>,

    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = market.collateral_mint,
        token::authority = owner,
    )]
    pub user_collateral: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<DepositCollateral>, amount: u64) -> Result<()> {
    require!(amount > 0, AstraeaError::InvalidArgument);

    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let owner_key = ctx.accounts.owner.key();
    let position_key = ctx.accounts.position.key();

    // ---- first use: initialise the flat position
    let is_new = ctx.accounts.position.market == Pubkey::default();
    if is_new {
        let funding_index = ctx.accounts.market.funding_index;
        let position = &mut ctx.accounts.position;
        position.market = market_key;
        position.owner = owner_key;
        position.bump = ctx.bumps.position;
        position.side = Side::Long;
        position.size = 0;
        position.entry_price = 0;
        position.margin = 0;
        position.last_funding_index = funding_index;
        position.realized_pnl = 0;
        position.adl_taken_total = 0;
        position.last_adl_event_id = 0;
        position.open_ts = now;
        position.last_update_ts = now;
        // market.position_count counts OPEN positions only: open_position increments it.
    } else {
        // Seeds already bind the PDA to (market, owner); keep the explicit check anyway.
        require_keys_eq!(ctx.accounts.position.market, market_key, AstraeaError::InvalidArgument);
        require_keys_eq!(ctx.accounts.position.owner, owner_key, AstraeaError::Unauthorized);
    }

    if ctx.accounts.market.adl_in_progress {
        require!(ctx.accounts.position.size == 0, AstraeaError::AdlInProgress);
    }

    // ---- tokens: user -> vault
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.user_collateral.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        amount,
    )?;

    // ---- accounting
    let position = &mut ctx.accounts.position;
    position.margin = position.margin.checked_add(amount).ok_or(AstraeaError::MathOverflow)?;
    // `last_update_ts` tracks the last size change (trade); margin moves do not touch it.
    let new_margin = position.margin;

    let market = &mut ctx.accounts.market;
    market.total_margin = market.total_margin.checked_add(amount).ok_or(AstraeaError::MathOverflow)?;

    emit!(CollateralDeposited {
        market: market_key,
        position: position_key,
        owner: owner_key,
        amount,
        margin: new_margin,
    });
    Ok(())
}
