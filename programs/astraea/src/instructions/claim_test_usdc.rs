use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_option::COption;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::TestUsdcClaimed;
use crate::state::FaucetClaim;

/// Anyone (devnet): claim `FAUCET_CLAIM_AMOUNT` test USDC, at most once per
/// `FAUCET_COOLDOWN_SECS` per wallet and mint. Works only for a mint whose mint authority was
/// handed to the data-less `["faucet", mint]` PDA (scripts/create-usdc.ts `--faucet`), so it can
/// never mint a real asset: a mint the PDA does not control fails the `mint_authority` check.
/// Creates the claimer's associated token account and `FaucetClaim` record on first use.
#[derive(Accounts)]
pub struct ClaimTestUsdc<'info> {
    #[account(mut)]
    pub claimer: Signer<'info>,

    #[account(
        mut,
        constraint = mint.decimals == COLLATERAL_DECIMALS @ AstraeaError::InvalidCollateralMint,
        constraint = mint.mint_authority == COption::Some(faucet_authority.key()) @ AstraeaError::Unauthorized,
    )]
    pub mint: Box<Account<'info, Mint>>,

    /// CHECK: data-less PDA; only signs the MintTo via invoke_signed.
    #[account(seeds = [FAUCET_SEED, mint.key().as_ref()], bump)]
    pub faucet_authority: UncheckedAccount<'info>,

    #[account(
        init_if_needed,
        payer = claimer,
        space = 8 + FaucetClaim::INIT_SPACE,
        seeds = [FAUCET_CLAIM_SEED, mint.key().as_ref(), claimer.key().as_ref()],
        bump
    )]
    pub claim: Box<Account<'info, FaucetClaim>>,

    #[account(
        init_if_needed,
        payer = claimer,
        associated_token::mint = mint,
        associated_token::authority = claimer,
    )]
    pub claimer_collateral: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<ClaimTestUsdc>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let mint_key = ctx.accounts.mint.key();
    let claimer_key = ctx.accounts.claimer.key();

    let claim = &mut ctx.accounts.claim;
    if claim.claimer == Pubkey::default() {
        claim.claimer = claimer_key;
        claim.mint = mint_key;
        claim.bump = ctx.bumps.claim;
    } else {
        let next = claim
            .last_claim_ts
            .checked_add(FAUCET_COOLDOWN_SECS)
            .ok_or(AstraeaError::MathOverflow)?;
        require!(now >= next, AstraeaError::FaucetCooldown);
    }
    claim.last_claim_ts = now;
    claim.claims = claim.claims.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
    claim.total_claimed = claim
        .total_claimed
        .checked_add(FAUCET_CLAIM_AMOUNT)
        .ok_or(AstraeaError::MathOverflow)?;
    let claims = claim.claims;

    let bump = ctx.bumps.faucet_authority;
    let signer_seeds: &[&[&[u8]]] = &[&[FAUCET_SEED, mint_key.as_ref(), &[bump]]];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.claimer_collateral.to_account_info(),
                authority: ctx.accounts.faucet_authority.to_account_info(),
            },
            signer_seeds,
        ),
        FAUCET_CLAIM_AMOUNT,
    )?;

    emit!(TestUsdcClaimed {
        mint: mint_key,
        claimer: claimer_key,
        amount: FAUCET_CLAIM_AMOUNT,
        claims,
        ts: now,
    });
    Ok(())
}
