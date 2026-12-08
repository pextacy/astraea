use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::Liquidated;
use crate::math::fixed::{to_i64, to_u64};
use crate::math::position as pm;
use crate::oracle;
use crate::state::{AdlCursor, InsuranceFund, Market, Position, Side};

/// Anyone: liquidate `position` if equity < maintenance (mm_base_bps + mm_addon_bps) at a VALID
/// oracle price (rejected price -> error, never liquidate). Closes the position at mark.
/// Positive remaining equity goes entirely (100%) to the insurance fund: the liquidated trader
/// forfeits the residual margin (there is no partial penalty split). Negative equity (bad debt)
/// is paid from the insurance fund; any deficit beyond its balance is the shortfall: the handler
/// then creates the `AdlCursor` at `adl_cursor` (PDA ["adl", market, next_adl_event_id LE],
/// created manually with invoke_signed, payer = liquidator), sets market.adl_in_progress,
/// increments market.next_adl_event_id and market.adl_count (the ADL event is triggered NOW),
/// and records the trigger time in `market.window_first_adl_ts` if no event was recorded since
/// the current risk window opened. If shortfall == 0 `adl_cursor` is left untouched.
/// Rejected while another ADL event is in progress. Emits `Liquidated`.
#[derive(Accounts)]
pub struct Liquidate<'info> {
    #[account(mut)]
    pub liquidator: Signer<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), position.owner.as_ref()],
        bump = position.bump,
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

    /// CHECK: AdlCursor PDA for the next event id; created in the handler only if shortfall > 0.
    #[account(
        mut,
        seeds = [ADL_SEED, market.key().as_ref(), &market.next_adl_event_id.to_le_bytes()],
        bump
    )]
    pub adl_cursor: UncheckedAccount<'info>,

    /// CHECK: validated by `oracle::load_price` (must equal market.oracle).
    #[account(address = market.oracle)]
    pub oracle: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<Liquidate>) -> Result<()> {
    let clock = Clock::get()?;
    let now = clock.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let position_key = ctx.accounts.position.key();

    require!(!ctx.accounts.market.adl_in_progress, AstraeaError::AdlInProgress);
    require!(ctx.accounts.position.size > 0, AstraeaError::PositionFlat);

    // Valid oracle price or nothing (never liquidate on a rejected price).
    let px = oracle::load_price(&ctx.accounts.market, &market_key, &ctx.accounts.oracle.to_account_info(), &clock)?;
    let mark = px.price;

    let market = &mut ctx.accounts.market;
    let position = &mut ctx.accounts.position;
    let insurance = &mut ctx.accounts.insurance_fund;
    market.accrue_funding(mark, now).ok_or(AstraeaError::MathOverflow)?;

    let side = position.side;
    let size = position.size;
    let margin = position.margin;

    // Equity at mark, settling funding against the current index.
    let pnl = pm::unrealized_pnl(side, size, position.entry_price, mark).ok_or(AstraeaError::MathOverflow)?;
    let funding = pm::funding_owed(side, size, position.last_funding_index, market.funding_index)
        .ok_or(AstraeaError::MathOverflow)?;
    let equity = pm::equity(margin, pnl, funding).ok_or(AstraeaError::MathOverflow)?;
    let mm_bps = (market.mm_base_bps as u64)
        .checked_add(market.mm_addon_bps as u64)
        .ok_or(AstraeaError::MathOverflow)?;
    let maintenance = pm::maintenance_margin(size, mark, mm_bps).ok_or(AstraeaError::MathOverflow)?;
    require!(pm::is_liquidatable(equity, maintenance), AstraeaError::NotLiquidatable);

    // Close at mark. Positive remaining equity goes entirely to the insurance fund (it is the
    // liquidation penalty: the liquidated trader forfeits the residual margin). Negative equity is
    // bad debt: paid from insurance, any remainder is the ADL shortfall.
    let (to_insurance, insurance_used, shortfall) = if equity >= 0 {
        let gain = u64::try_from(equity).map_err(|_| error!(AstraeaError::MathOverflow))?;
        insurance.balance = insurance.balance.checked_add(gain).ok_or(AstraeaError::MathOverflow)?;
        insurance.total_liquidation_in =
            insurance.total_liquidation_in.checked_add(gain).ok_or(AstraeaError::MathOverflow)?;
        (gain, 0u64, 0u64)
    } else {
        let deficit = to_u64(equity.unsigned_abs()).ok_or(AstraeaError::MathOverflow)?;
        let used = deficit.min(insurance.balance);
        insurance.balance -= used;
        insurance.total_paid_out = insurance.total_paid_out.checked_add(used).ok_or(AstraeaError::MathOverflow)?;
        (0u64, used, deficit - used)
    };

    // Market bookkeeping.
    market.total_margin = market.total_margin.saturating_sub(margin);
    match side {
        Side::Long => market.open_interest_long = market.open_interest_long.saturating_sub(size),
        Side::Short => market.open_interest_short = market.open_interest_short.saturating_sub(size),
    }
    // position_count = number of currently open (non-flat) positions.
    market.position_count = market.position_count.saturating_sub(1);
    market.last_price = mark;
    market.last_price_ts = px.publish_ts;

    // Position becomes flat; the account is kept for the ledger.
    let realized = to_i64(pnl.checked_sub(funding).ok_or(AstraeaError::MathOverflow)?).ok_or(AstraeaError::MathOverflow)?;
    position.realized_pnl = position.realized_pnl.checked_add(realized).ok_or(AstraeaError::MathOverflow)?;
    position.size = 0;
    position.entry_price = 0;
    position.margin = 0;
    position.last_funding_index = market.funding_index;
    position.last_update_ts = now;

    // Shortfall -> open an ADL event.
    let mut adl_event_id = 0u64;
    if shortfall > 0 {
        let event_id = market.next_adl_event_id;
        let bump = ctx.bumps.adl_cursor;
        let cursor_ai = ctx.accounts.adl_cursor.to_account_info();
        create_pda_account(
            &ctx.accounts.liquidator.to_account_info(),
            &cursor_ai,
            &ctx.accounts.system_program.to_account_info(),
            8 + AdlCursor::INIT_SPACE,
            &[ADL_SEED, market_key.as_ref(), &event_id.to_le_bytes(), &[bump]],
        )?;
        let cursor = AdlCursor {
            market: market_key,
            event_id,
            bump,
            rule: market.adl_rule,
            bankrupt_position: position_key,
            bankrupt_side: side,
            mark_price: mark,
            shortfall_total: shortfall,
            shortfall_remaining: shortfall,
            ranked_until: 0,
            // Fresh snapshot marker for adl_step PASS 1 (last_score == 0 && last_key == default).
            // adl_step itself sets the u128::MAX sentinel once the snapshot is complete.
            last_score: 0,
            last_key: Pubkey::default(),
            total_weight: 0,
            total_candidate_pnl: 0,
            candidate_count: 0,
            total_taken: 0,
            socialized: 0,
            steps: 0,
            done: false,
            created_ts: now,
        };
        {
            let mut data = cursor_ai.try_borrow_mut_data()?;
            let mut dst: &mut [u8] = &mut data;
            cursor.try_serialize(&mut dst)?;
        }
        market.adl_in_progress = true;
        market.active_adl_cursor = cursor_ai.key();
        market.next_adl_event_id = event_id.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
        // The ADL event is triggered here (the insurance fund could not cover the bankruptcy):
        // count it and fix its time now, independent of when anyone calls adl_step / resolve.
        market.adl_count = market.adl_count.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
        if market.window_first_adl_ts == 0 {
            market.window_first_adl_ts = now;
        }
        adl_event_id = event_id;
    }

    emit!(Liquidated {
        market: market_key,
        position: position_key,
        owner: position.owner,
        liquidator: ctx.accounts.liquidator.key(),
        side,
        size,
        mark_price: mark,
        equity: to_i64(equity).ok_or(AstraeaError::MathOverflow)?,
        to_insurance,
        insurance_used,
        shortfall,
        adl_event_id,
        ts: now,
    });
    Ok(())
}

/// Create a program-owned PDA account of `space` bytes, payer = `payer`. Works even if the
/// address was pre-funded by someone else (transfer top-up + allocate + assign).
pub(crate) fn create_pda_account<'info>(
    payer: &AccountInfo<'info>,
    target: &AccountInfo<'info>,
    system: &AccountInfo<'info>,
    space: usize,
    signer_seeds: &[&[u8]],
) -> Result<()> {
    require_keys_eq!(*target.owner, system_program::ID, AstraeaError::InvalidArgument);
    require!(target.data_is_empty(), AstraeaError::InvalidArgument);
    let rent = Rent::get()?.minimum_balance(space);
    let seeds = &[signer_seeds];
    let current = target.lamports();
    if current == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                system.key(),
                system_program::CreateAccount { from: payer.clone(), to: target.clone() },
                seeds,
            ),
            rent,
            space as u64,
            &crate::ID,
        )?;
    } else {
        if current < rent {
            system_program::transfer(
                CpiContext::new(system.key(), system_program::Transfer { from: payer.clone(), to: target.clone() }),
                rent - current,
            )?;
        }
        system_program::allocate(
            CpiContext::new_with_signer(system.key(), system_program::Allocate { account_to_allocate: target.clone() }, seeds),
            space as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(system.key(), system_program::Assign { account_to_assign: target.clone() }, seeds),
            &crate::ID,
        )?;
    }
    Ok(())
}
