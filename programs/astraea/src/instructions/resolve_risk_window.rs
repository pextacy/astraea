use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::RiskMarketResolved;
use crate::pm_amm::program::PmAmm;
use crate::pm_amm::types::Side as PmSide;
use crate::state::{Market, RiskWindow};

/// Anyone, after `risk_window.end_ts`: outcome is derived from program state:
/// YES iff an ADL event was triggered inside the window, i.e.
/// `start_ts <= market.window_first_adl_ts < end_ts`. `liquidate` records that trigger time when
/// it opens the ADL event (and bumps `adl_count`), and `open_risk_window` resets it, so the
/// outcome does not depend on when anyone calls `adl_step` or this instruction: an event opened
/// before `end_ts` but not yet stepped still counts (YES), and an ADL triggered after `end_ts`
/// (before this call) never counts for this window. CPIs pm_amm::resolve_market
/// (Side::Yes = 0 / Side::No = 1) signed by the `["pm_authority"]` PDA. No argument can choose
/// the outcome. Emits `RiskMarketResolved`.
#[derive(Accounts)]
pub struct ResolveRiskWindow<'info> {
    pub caller: Signer<'info>,

    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [WINDOW_SEED, market.key().as_ref(), &risk_window.window_id.to_le_bytes()],
        bump = risk_window.bump,
        has_one = market @ AstraeaError::RiskWindowMismatch,
        has_one = pm_market @ AstraeaError::PmMarketMismatch,
    )]
    pub risk_window: Box<Account<'info, RiskWindow>>,

    /// CHECK: data-less System-owned PDA ["pm_authority"] (pm-AMM market authority).
    #[account(seeds = [PM_AUTHORITY_SEED], bump)]
    pub pm_authority: UncheckedAccount<'info>,

    /// CHECK: pm-AMM market of this window (checked by has_one; owner checked below).
    #[account(mut, owner = PM_AMM_PROGRAM_ID @ AstraeaError::PmMarketMismatch)]
    pub pm_market: UncheckedAccount<'info>,

    pub pm_amm_program: Program<'info, PmAmm>,
}

pub fn handler(ctx: Context<ResolveRiskWindow>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let w = &ctx.accounts.risk_window;

    require!(!w.resolved, AstraeaError::RiskWindowResolved);
    require!(now >= w.end_ts, AstraeaError::RiskWindowNotEnded);

    let adl_count_at_start = w.adl_count_at_start;
    let adl_count_at_end = ctx.accounts.market.adl_count;
    let first_adl_ts = ctx.accounts.market.window_first_adl_ts;
    let outcome_yes = adl_triggered_in_window(first_adl_ts, w.start_ts, w.end_ts);
    let adl_event_ts = if outcome_yes { first_adl_ts } else { 0 };
    let winning_side = if outcome_yes { PmSide::Yes } else { PmSide::No };

    let signer_seeds: &[&[&[u8]]] = &[&[PM_AUTHORITY_SEED, &[ctx.bumps.pm_authority]]];
    crate::pm_amm::cpi::resolve_market(
        CpiContext::new_with_signer(
            ctx.accounts.pm_amm_program.key(),
            crate::pm_amm::cpi::accounts::ResolveMarket {
                signer: ctx.accounts.pm_authority.to_account_info(),
                market: ctx.accounts.pm_market.to_account_info(),
            },
            signer_seeds,
        ),
        winning_side,
    )?;

    let market_key = ctx.accounts.market.key();
    let window_key = ctx.accounts.risk_window.key();
    let w = &mut ctx.accounts.risk_window;
    w.resolved = true;
    w.outcome_yes = outcome_yes;
    w.resolved_ts = now;
    w.adl_event_ts = adl_event_ts;

    emit!(RiskMarketResolved {
        market: market_key,
        risk_window: window_key,
        window_id: w.window_id,
        pm_market: w.pm_market,
        outcome_yes,
        adl_count_at_start,
        adl_count_at_end,
        ts: now,
        adl_event_ts,
    });

    Ok(())
}

/// YES iff the first ADL trigger recorded since the window opened lies in `[start_ts, end_ts)`
/// (0 = none recorded).
pub fn adl_triggered_in_window(first_adl_ts: i64, start_ts: i64, end_ts: i64) -> bool {
    first_adl_ts != 0 && first_adl_ts >= start_ts && first_adl_ts < end_ts
}

#[cfg(test)]
mod tests {
    use super::adl_triggered_in_window;

    #[test]
    fn outcome_from_trigger_time() {
        assert!(!adl_triggered_in_window(0, 100, 200));
        assert!(adl_triggered_in_window(100, 100, 200));
        assert!(adl_triggered_in_window(199, 100, 200));
        assert!(!adl_triggered_in_window(200, 100, 200));
        assert!(!adl_triggered_in_window(250, 100, 200));
        assert!(!adl_triggered_in_window(99, 100, 200));
    }
}
