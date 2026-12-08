use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT};
use anchor_lang::compat::solana_instructions_sysvar::{self as ix_sysvar, load_instruction_at_checked};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::TwapSampled;
use crate::math::risk::twap;
use crate::pm_amm_helpers::implied_yes_probability;
use crate::pm_amm::accounts::Market as PmMarket;
use crate::state::{Market, RiskWindow};

/// Anyone (keeper), at most once per MIN_SAMPLE_INTERVAL_SECS: read the implied YES probability
/// of the current window's pm-AMM market and push it into the window's TWAP ring buffer.
/// Rejected for a resolved window. Emits `TwapSampled`.
///
/// Anti-manipulation (the sample reads the pm-AMM SPOT price at a time the caller picks):
/// * must be a top-level instruction (no CPI wrapper can sandwich it);
/// * the transaction must not contain any pm-AMM instruction (instructions sysvar scan), so a
///   buy YES / sample / sell YES sandwich in one transaction is rejected;
/// * the pm-AMM market must not have been touched in the current second
///   (`pm.last_accrual_ts < now`): every pm-AMM trade accrues, so a price set in this
///   second/slot (e.g. by an earlier transaction of the same bundle) is never sampled.
/// The risk add-on additionally requires the samples to cover the whole TWAP window
/// (`update_risk_addon`), so a single sample can never set p_twap.
#[derive(Accounts)]
pub struct SampleTwap<'info> {
    pub caller: Signer<'info>,

    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        address = market.current_risk_window @ AstraeaError::RiskWindowMismatch,
        has_one = market @ AstraeaError::RiskWindowMismatch,
        has_one = pm_market @ AstraeaError::PmMarketMismatch,
    )]
    pub risk_window: Box<Account<'info, RiskWindow>>,

    /// CHECK: pm-AMM Market account. Owner = pm-AMM program is checked here; the discriminator
    /// is checked by `PmMarket::try_deserialize` in the handler. Kept as an UncheckedAccount so the
    /// pm-AMM `Market` type does not enter this program's IDL (it would collide with
    /// `state::Market` and force the qualified name `astraea::state::Market` on clients).
    #[account(owner = PM_AMM_PROGRAM_ID @ AstraeaError::PmMarketMismatch)]
    pub pm_market: UncheckedAccount<'info>,

    /// CHECK: the instructions sysvar (address checked).
    #[account(address = ix_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

pub fn handler(ctx: Context<SampleTwap>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let window_key = ctx.accounts.risk_window.key();
    let window = &mut ctx.accounts.risk_window;

    require!(!window.resolved, AstraeaError::RiskWindowResolved);

    // Rate limit (the first sample is always allowed). i128 to avoid overflow.
    if window.sample_count > 0 {
        let elapsed = (now as i128) - (window.last_sample_ts as i128);
        require!(elapsed >= MIN_SAMPLE_INTERVAL_SECS as i128, AstraeaError::SampleTooSoon);
    }

    // Top-level only: a CPI caller could move the pm-AMM price around this instruction.
    require!(get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT, AstraeaError::TwapSampleManipulable);
    // No pm-AMM instruction anywhere in this transaction.
    {
        let ixs = ctx.accounts.instructions.to_account_info();
        let mut i: usize = 0;
        loop {
            match load_instruction_at_checked(i, &ixs) {
                Ok(ix) => {
                    require!(ix.program_id != PM_AMM_PROGRAM_ID, AstraeaError::TwapSampleManipulable);
                    i += 1;
                }
                Err(_) => break,
            }
        }
    }

    let pm = {
        let data = ctx.accounts.pm_market.try_borrow_data()?;
        PmMarket::try_deserialize(&mut &data[..]).map_err(|_| error!(AstraeaError::PmMarketMismatch))?
    };
    // Not touched in this second (a trade in the same second / slot / bundle could be undone
    // right after the sample).
    require!(pm.last_accrual_ts < now, AstraeaError::TwapSampleManipulable);
    let prob = implied_yes_probability(&pm).ok_or(AstraeaError::PmMarketMismatch)?;
    require!(prob <= PROB_SCALE, AstraeaError::MathOverflow);

    window.push_sample(now, prob);

    let samples = window.samples_chronological();
    let p_twap = twap(&samples, now, TWAP_WINDOW).unwrap_or(prob);
    window.last_twap = p_twap;

    emit!(TwapSampled {
        market: market_key,
        risk_window: window_key,
        prob,
        twap: p_twap,
        sample_count: window.sample_count,
        ts: now,
    });
    Ok(())
}
