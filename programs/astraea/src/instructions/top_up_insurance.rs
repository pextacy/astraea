use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::InsuranceToppedUp;
use crate::state::{InsuranceFund, Market};

/// Anyone: donate test USDC to the market's insurance fund (tokens -> market vault,
/// insurance_fund.balance += amount). Emits `InsuranceToppedUp`. Donations are irrevocable.
#[derive(Accounts)]
pub struct TopUpInsurance<'info> {
    pub depositor: Signer<'info>,

    #[account(
        seeds = [MARKET_SEED, market.symbol.as_bytes()],
        bump = market.bump,
        has_one = insurance_fund,
    )]
    pub market: Box<Account<'info, Market>>,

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
        token::authority = depositor,
    )]
    pub depositor_collateral: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn handler(ctx: Context<TopUpInsurance>, amount: u64) -> Result<()> {
    require!(amount > 0, AstraeaError::InvalidArgument);

    token::transfer(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.depositor_collateral.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        amount,
    )?;

    let fund = &mut ctx.accounts.insurance_fund;
    fund.balance = fund.balance.checked_add(amount).ok_or(AstraeaError::MathOverflow)?;
    fund.total_deposits = fund.total_deposits.checked_add(amount).ok_or(AstraeaError::MathOverflow)?;

    emit!(InsuranceToppedUp {
        market: ctx.accounts.market.key(),
        depositor: ctx.accounts.depositor.key(),
        amount,
        balance: fund.balance,
    });
    Ok(())
}
