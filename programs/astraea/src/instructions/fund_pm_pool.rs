use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::state::Market;

/// Anyone: donate test USDC to the market's protocol pool `["pm_pool", market]`, which seeds
/// pm-AMM liquidity for each new risk window.
#[derive(Accounts)]
pub struct FundPmPool<'info> {
    pub funder: Signer<'info>,

    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [PM_POOL_SEED, market.key().as_ref()],
        bump,
        address = market.pm_pool,
    )]
    pub pm_pool: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = market.collateral_mint,
        token::authority = funder,
    )]
    pub funder_collateral: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn handler(ctx: Context<FundPmPool>, amount: u64) -> Result<()> {
    require!(amount > 0, AstraeaError::InvalidArgument);
    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.funder_collateral.to_account_info(),
                to: ctx.accounts.pm_pool.to_account_info(),
                authority: ctx.accounts.funder.to_account_info(),
            },
        ),
        amount,
    )?;
    msg!("astraea: pm_pool {} funded +{}", ctx.accounts.pm_pool.key(), amount);
    Ok(())
}
