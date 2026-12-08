use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::RiskAddonUpdated;
use crate::math::risk::{addon_twap, can_step, insurance_fee_share_bps, step_addon, target_addon_bps};
use crate::state::{Market, RiskWindow};

/// Anyone, rate-limited (ADDON_STEP_SECS): compute p_twap = math::risk::twap over TWAP_WINDOW
/// from the current window's ring buffer, target = target_addon_bps(p_twap, P0, MM_ADDON_MAX_BPS),
/// move `market.mm_addon_bps` toward it by <= MAX_ADDON_STEP_BPS, and set `market.fee_ins_bps`
/// = insurance_fee_share_bps(p_twap, P0, FEE_INS_BASE_BPS, FEE_INS_MAX_BPS). Never reads spot.
/// Requires the newest sample to lie inside the TWAP window (stale data never moves the add-on)
/// and the samples to cover the WHOLE TWAP window (`math::risk::addon_twap`: some sample at or
/// before `now - TWAP_WINDOW`), so a fresh window, whose few samples could all be supplied by one
/// actor, cannot move margins until a full TWAP_WINDOW of history exists.
/// Emits `RiskAddonUpdated`.
#[derive(Accounts)]
pub struct UpdateRiskAddon<'info> {
    pub caller: Signer<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    #[account(
        address = market.current_risk_window @ AstraeaError::RiskWindowMismatch,
        has_one = market @ AstraeaError::RiskWindowMismatch,
    )]
    pub risk_window: Box<Account<'info, RiskWindow>>,
}

fn to_u16(x: u64) -> Result<u16> {
    u16::try_from(x).map_err(|_| error!(AstraeaError::MathOverflow))
}

pub fn handler(ctx: Context<UpdateRiskAddon>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let window = &ctx.accounts.risk_window;
    let market = &mut ctx.accounts.market;

    require!(
        can_step(market.last_addon_update_ts, now, ADDON_STEP_SECS),
        AstraeaError::AddonRateLimited
    );

    // Freshness: the latest sample must be within the TWAP window.
    require!(window.sample_count > 0, AstraeaError::InsufficientTwapData);
    let age = (now as i128) - (window.last_sample_ts as i128);
    require!(age >= 0 && age <= TWAP_WINDOW as i128, AstraeaError::InsufficientTwapData);

    let samples = window.samples_chronological();
    let p_twap = addon_twap(&samples, now, TWAP_WINDOW).ok_or(AstraeaError::InsufficientTwapData)?;

    let target = target_addon_bps(p_twap, P0, MM_ADDON_MAX_BPS as u64);
    let old_bps = market.mm_addon_bps;
    let new_bps = step_addon(old_bps as u64, target, MAX_ADDON_STEP_BPS as u64);
    let fee_ins = insurance_fee_share_bps(p_twap, P0, FEE_INS_BASE_BPS as u64, FEE_INS_MAX_BPS as u64);

    let target_bps = to_u16(target)?;
    let new_bps = to_u16(new_bps)?;
    let fee_ins_bps = to_u16(fee_ins)?;

    market.mm_addon_target_bps = target_bps;
    market.mm_addon_bps = new_bps;
    market.fee_ins_bps = fee_ins_bps;
    market.last_addon_update_ts = now;

    emit!(RiskAddonUpdated {
        market: market_key,
        twap_prob: p_twap,
        target_bps,
        old_bps,
        new_bps,
        fee_ins_bps,
        ts: now,
    });
    Ok(())
}
