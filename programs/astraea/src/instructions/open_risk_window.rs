use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::{self, get_associated_token_address, AssociatedToken};
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::RiskMarketCreated;
use crate::pm_amm::program::PmAmm;
use crate::pm_amm_helpers::{derive_pdas, lp_position};
use crate::state::{Market, RiskWindow};

/// Anyone, when the previous window has ended AND been resolved (or none exists): open window
/// `market.current_window_id + 1`:
/// 1. snapshot `adl_count_at_start = market.adl_count`, start_ts = now, end_ts = now + RISK_WINDOW_SECS;
/// 2. CPI pm_amm::initialize_market(pm_market_id, end_ts, name, RISK_WINDOW_INITIAL_PRICE_BPS) signed
///    by the `["pm_authority"]` PDA (authority + payer; must hold enough SOL);
/// 3. create pm_authority's YES/NO associated token accounts (mints exist only after step 2, so
///    this is a CPI to the associated-token program, payer = pm_authority, invoke_signed);
/// 4. CPI pm_amm::deposit_liquidity from `pm_pool` (amount = min(pm_pool balance,
///    RISK_WINDOW_SEED_USDC), budget derived so that amount >= max(x*, y*)) signed by pm_authority.
///    If the pool holds less than the pm-AMM minimum deposit the window opens unseeded
///    (`seed_liquidity = 0`, price = initial_price) so the window cycle never bricks.
///
/// The previous window must be resolved, not just ended: `resolve_risk_window` derives its outcome
/// from `market.window_first_adl_ts` (trigger time of the first ADL event since the window
/// opened), which this instruction resets to 0 for the new window. The keeper batches
/// `resolve_risk_window` + `open_risk_window` in one transaction.
///
/// Rent: the shared `["pm_authority"]` PDA is the pm-AMM payer (pm-AMM requires authority ==
/// payer), but `caller` reimburses every lamport it spends in this instruction (measured before /
/// after the CPIs and transferred caller -> pm_authority), so opening windows can never drain it.
///
/// Mock-oracle markets (devnet demo build, feature `mock-oracle`): the market authority sets the
/// price, so it can force liquidations and therefore the outcome. The window records
/// `oracle_mode` (also in `RiskMarketCreated`) and UIs must label such windows as
/// admin-controlled demo markets.
///
/// `pm_market_id` is chosen by the caller (keeper derives it hard to predict); the handler checks
/// every pm-AMM account against the PDAs of `pm_market_id` and fails cleanly with
/// `PmMarketMismatch` if that pm-AMM market already exists (id squatted: retry with another id).
/// Emits `RiskMarketCreated`.
///
/// Compute: initialize_market ~135k CU + deposit_liquidity ~500-750k CU; clients should request
/// a 1.4M CU limit.
#[derive(Accounts)]
#[instruction(pm_market_id: u64)]
pub struct OpenRiskWindow<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(mut)]
    pub market: Box<Account<'info, Market>>,

    /// Previous window (`market.current_risk_window`); None only when `market.current_window_id == 0`.
    #[account(
        address = market.current_risk_window @ AstraeaError::RiskWindowMismatch,
        has_one = market @ AstraeaError::RiskWindowMismatch,
    )]
    pub previous_window: Option<Box<Account<'info, RiskWindow>>>,

    #[account(
        init,
        payer = caller,
        space = 8 + RiskWindow::INIT_SPACE,
        seeds = [WINDOW_SEED, market.key().as_ref(), &(market.current_window_id + 1).to_le_bytes()],
        bump
    )]
    pub risk_window: Box<Account<'info, RiskWindow>>,

    /// CHECK: data-less System-owned PDA ["pm_authority"], pm-AMM authority + payer
    /// (owner / data checked in the handler).
    #[account(mut, seeds = [PM_AUTHORITY_SEED], bump)]
    pub pm_authority: UncheckedAccount<'info>,

    #[account(
        mut,
        seeds = [PM_POOL_SEED, market.key().as_ref()],
        bump,
        address = market.pm_pool,
        token::mint = collateral_mint,
        token::authority = pm_authority,
    )]
    pub pm_pool: Box<Account<'info, TokenAccount>>,

    #[account(address = market.collateral_mint @ AstraeaError::InvalidCollateralMint)]
    pub collateral_mint: Box<Account<'info, Mint>>,

    // ---- pm-AMM accounts (validated against PDAs in the handler / by pm-AMM itself)
    /// CHECK: pm-AMM Market PDA ["market", pm_market_id LE] (created by the CPI).
    #[account(mut)]
    pub pm_market: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA ["yes_mint", pm_market].
    #[account(mut)]
    pub pm_yes_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA ["no_mint", pm_market].
    #[account(mut)]
    pub pm_no_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA ["vault", pm_market].
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA ["pool_yes", pm_market].
    #[account(mut)]
    pub pm_pool_yes: UncheckedAccount<'info>,
    /// CHECK: pm-AMM PDA ["pool_no", pm_market].
    #[account(mut)]
    pub pm_pool_no: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata PDA of the YES mint.
    #[account(mut)]
    pub pm_yes_metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata PDA of the NO mint.
    #[account(mut)]
    pub pm_no_metadata: UncheckedAccount<'info>,
    /// CHECK: pm-AMM LP position PDA ["lp", pm_market, pm_authority].
    #[account(mut)]
    pub pm_lp_position: UncheckedAccount<'info>,
    /// CHECK: ATA(pm_authority, pm_yes_mint), created in the handler.
    #[account(mut)]
    pub pm_authority_yes: UncheckedAccount<'info>,
    /// CHECK: ATA(pm_authority, pm_no_mint), created in the handler.
    #[account(mut)]
    pub pm_authority_no: UncheckedAccount<'info>,

    pub pm_amm_program: Program<'info, PmAmm>,
    /// CHECK: Metaplex token metadata program.
    #[account(address = TOKEN_METADATA_PROGRAM_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

/// pm-AMM minimum `deposit_liquidity` amount (raw, 0.001 USDC).
const PM_MIN_DEPOSIT: u64 = 1_000;

/// Headroom on the reserve factor so pm-AMM's on-chain Phi/Phi^-1 approximations never make
/// `max(x*, y*)` exceed `amount` (error 6018). 2% (bps).
const SEED_HEADROOM_BPS: u64 = 200;

/// Max pm-AMM `name` length we pass (pm-AMM allows 64; Metaplex names are capped at 32 bytes and
/// pm-AMM may prefix them, so stay well below).
const MAX_PM_NAME_LEN: usize = 24;

/// `max(x*, y*) / budget` at price P, scaled 1e6, rounded UP, for P = m/1e4 and the mirrored
/// 1 - P (pm-AMM is symmetric). Sprint 20 calibrates L_0 on the first deposit so that the pool
/// value at the initial price equals the budget, i.e. L_eff = budget / phi(u) with u = Phi^-1(P);
/// then x* = L_eff (uP + phi(u) - u) and y* = L_eff (uP + phi(u)), so
/// factor(P) = 1 + |u| (1 - min(P, 1-P)) / phi(u).
/// Verified against devnet: P = 0.24, budget 100_000_000 -> x* = 272_671_592 (factor 2.72671675).
/// The factor grows toward the extremes, so the entry for the largest tabulated m <= min(P, 1-P)
/// is an upper bound for the true factor.
const RESERVE_FACTOR_1E6: [(u16, u64); 17] = [
    (100, 87_412_732),
    (150, 57_443_483),
    (200, 42_568_597),
    (250, 33_696_768),
    (300, 27_812_427),
    (400, 20_503_134),
    (500, 16_151_028),
    (750, 10_406_681),
    (1000, 7_572_122),
    (1500, 4_778_406),
    (2000, 3_404_960),
    (2500, 2_591_897),
    (3000, 2_055_762),
    (3500, 1_676_186),
    (4000, 1_393_455),
    (4500, 1_174_616),
    (5000, 1_000_000),
];

// pm-AMM accepts initial_price_bps in 100..=9900.
const _: () = assert!(RISK_WINDOW_INITIAL_PRICE_BPS >= 100 && RISK_WINDOW_INITIAL_PRICE_BPS <= 9_900);

/// Upper bound of `max(x*, y*) / budget` (1e6) for an initial price in bps (100..=9900).
fn reserve_factor_1e6(initial_price_bps: u16) -> Option<u64> {
    if !(100..=9_900).contains(&initial_price_bps) {
        return None;
    }
    let m = initial_price_bps.min(10_000 - initial_price_bps);
    RESERVE_FACTOR_1E6.iter().rev().find(|(bps, _)| *bps <= m).map(|(_, f)| *f)
}

/// Largest budget such that `budget * factor * (1 + headroom) <= amount` (floor), integer only.
fn budget_for_amount(amount: u64, initial_price_bps: u16) -> Option<u64> {
    let factor = reserve_factor_1e6(initial_price_bps)? as u128;
    let num = (amount as u128).checked_mul(PROB_SCALE as u128)?.checked_mul(BPS_SCALE as u128)?;
    let den = factor.checked_mul((BPS_SCALE + SEED_HEADROOM_BPS) as u128)?;
    if den == 0 {
        return None;
    }
    u64::try_from(num / den).ok()
}

/// pm-AMM market name, e.g. "SOL-PERP ADL 7" (ASCII-safe truncation to MAX_PM_NAME_LEN bytes).
fn pm_market_name(symbol: &str, window_id: u64) -> String {
    let mut name = format!("{} ADL {}", symbol, window_id);
    if name.len() > MAX_PM_NAME_LEN {
        let mut cut = MAX_PM_NAME_LEN;
        while !name.is_char_boundary(cut) {
            cut -= 1;
        }
        name.truncate(cut);
    }
    name
}

pub fn handler(ctx: Context<OpenRiskWindow>, pm_market_id: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;

    // ------------------------------------------------------------ previous window
    let market = &ctx.accounts.market;
    if market.current_window_id == 0 {
        require!(ctx.accounts.previous_window.is_none(), AstraeaError::RiskWindowMismatch);
    } else {
        let prev = ctx.accounts.previous_window.as_ref().ok_or(AstraeaError::RiskWindowMismatch)?;
        require!(prev.window_id == market.current_window_id, AstraeaError::RiskWindowMismatch);
        require!(now >= prev.end_ts, AstraeaError::RiskWindowStillOpen);
        require!(prev.resolved, AstraeaError::RiskWindowStillOpen);
    }

    let window_id = market.current_window_id.checked_add(1).ok_or(AstraeaError::MathOverflow)?;
    let end_ts = now.checked_add(RISK_WINDOW_SECS).ok_or(AstraeaError::MathOverflow)?;
    let adl_count_at_start = market.adl_count;
    let name = pm_market_name(&market.symbol, window_id);

    // ------------------------------------------------------------ pm-AMM account checks
    let pdas = derive_pdas(pm_market_id);
    let a = &ctx.accounts;
    require_keys_eq!(a.pm_market.key(), pdas.market, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_yes_mint.key(), pdas.yes_mint, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_no_mint.key(), pdas.no_mint, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_vault.key(), pdas.vault, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_pool_yes.key(), pdas.pool_yes, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_pool_no.key(), pdas.pool_no, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_yes_metadata.key(), pdas.yes_metadata, AstraeaError::PmMarketMismatch);
    require_keys_eq!(a.pm_no_metadata.key(), pdas.no_metadata, AstraeaError::PmMarketMismatch);
    let pm_authority_key = a.pm_authority.key();
    require_keys_eq!(
        a.pm_lp_position.key(),
        lp_position(&pdas.market, &pm_authority_key),
        AstraeaError::PmMarketMismatch
    );
    require_keys_eq!(
        a.pm_authority_yes.key(),
        get_associated_token_address(&pm_authority_key, &pdas.yes_mint),
        AstraeaError::PmMarketMismatch
    );
    require_keys_eq!(
        a.pm_authority_no.key(),
        get_associated_token_address(&pm_authority_key, &pdas.no_mint),
        AstraeaError::PmMarketMismatch
    );
    // pm-AMM market id must be fresh (global namespace: anyone may have taken it).
    require!(
        a.pm_market.data_is_empty() && a.pm_market.owner == &anchor_lang::system_program::ID,
        AstraeaError::PmMarketMismatch
    );
    // pm_authority must be a data-less System account (it pays for pm-AMM / ATA inits).
    require!(
        a.pm_authority.data_is_empty() && a.pm_authority.owner == &anchor_lang::system_program::ID,
        AstraeaError::Unauthorized
    );

    let pm_authority_lamports_before = a.pm_authority.lamports();
    let pm_authority_bump = ctx.bumps.pm_authority;
    let signer_seeds: &[&[&[u8]]] = &[&[PM_AUTHORITY_SEED, &[pm_authority_bump]]];
    let pm_program_id = a.pm_amm_program.key();

    // ------------------------------------------------------------ 1. initialize_market
    crate::pm_amm::cpi::initialize_market(
        CpiContext::new_with_signer(
            pm_program_id,
            crate::pm_amm::cpi::accounts::InitializeMarket {
                authority: a.pm_authority.to_account_info(),
                market: a.pm_market.to_account_info(),
                collateral_mint: a.collateral_mint.to_account_info(),
                yes_mint: a.pm_yes_mint.to_account_info(),
                no_mint: a.pm_no_mint.to_account_info(),
                vault: a.pm_vault.to_account_info(),
                pool_yes: a.pm_pool_yes.to_account_info(),
                pool_no: a.pm_pool_no.to_account_info(),
                yes_metadata: a.pm_yes_metadata.to_account_info(),
                no_metadata: a.pm_no_metadata.to_account_info(),
                token_metadata_program: a.token_metadata_program.to_account_info(),
                system_program: a.system_program.to_account_info(),
                token_program: a.token_program.to_account_info(),
                rent: a.rent.to_account_info(),
            },
            signer_seeds,
        ),
        pm_market_id,
        end_ts,
        name,
        RISK_WINDOW_INITIAL_PRICE_BPS,
    )?;

    // ------------------------------------------------------------ 2. seed liquidity
    let seed_amount = a.pm_pool.amount.min(RISK_WINDOW_SEED_USDC);
    let budget = budget_for_amount(seed_amount, RISK_WINDOW_INITIAL_PRICE_BPS).ok_or(AstraeaError::MathOverflow)?;
    let seed_liquidity = if seed_amount >= PM_MIN_DEPOSIT && budget > 0 {
        // pm_authority's YES / NO accounts receive the excess (amount - x*, amount - y*).
        for (ata, mint) in [
            (&a.pm_authority_yes, &a.pm_yes_mint),
            (&a.pm_authority_no, &a.pm_no_mint),
        ] {
            associated_token::create_idempotent(CpiContext::new_with_signer(
                a.associated_token_program.key(),
                associated_token::Create {
                    payer: a.pm_authority.to_account_info(),
                    associated_token: ata.to_account_info(),
                    authority: a.pm_authority.to_account_info(),
                    mint: mint.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                signer_seeds,
            ))?;
        }

        crate::pm_amm::cpi::deposit_liquidity(
            CpiContext::new_with_signer(
                pm_program_id,
                crate::pm_amm::cpi::accounts::DepositLiquidity {
                    signer: a.pm_authority.to_account_info(),
                    market: a.pm_market.to_account_info(),
                    collateral_mint: a.collateral_mint.to_account_info(),
                    yes_mint: a.pm_yes_mint.to_account_info(),
                    no_mint: a.pm_no_mint.to_account_info(),
                    vault: a.pm_vault.to_account_info(),
                    pool_yes: a.pm_pool_yes.to_account_info(),
                    pool_no: a.pm_pool_no.to_account_info(),
                    user_collateral: a.pm_pool.to_account_info(),
                    user_yes: a.pm_authority_yes.to_account_info(),
                    user_no: a.pm_authority_no.to_account_info(),
                    lp_position: a.pm_lp_position.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                signer_seeds,
            ),
            seed_amount,
            budget,
        )?;
        seed_amount
    } else {
        msg!("pm_pool balance {} below minimum seed; window opens unseeded", a.pm_pool.amount);
        0
    };

    // ------------------------------------------------------------ 3. reimburse pm_authority
    // Everything pm_authority paid (pm-AMM accounts, metadata, ATAs) is refunded by the caller.
    let spent = pm_authority_lamports_before.saturating_sub(a.pm_authority.lamports());
    if spent > 0 {
        system_program::transfer(
            CpiContext::new(
                a.system_program.key(),
                system_program::Transfer {
                    from: a.caller.to_account_info(),
                    to: a.pm_authority.to_account_info(),
                },
            ),
            spent,
        )?;
    }

    // ------------------------------------------------------------ 4. state
    let oracle_mode = ctx.accounts.market.oracle_mode;
    let market_key = ctx.accounts.market.key();
    let window_key = ctx.accounts.risk_window.key();
    let window_bump = ctx.bumps.risk_window;

    let w = &mut ctx.accounts.risk_window;
    w.market = market_key;
    w.window_id = window_id;
    w.bump = window_bump;
    w.start_ts = now;
    w.end_ts = end_ts;
    w.adl_count_at_start = adl_count_at_start;
    w.pm_market = pdas.market;
    w.pm_market_id = pm_market_id;
    w.resolved = false;
    w.outcome_yes = false;
    w.resolved_ts = 0;
    w.seed_liquidity = seed_liquidity;
    w.sample_head = 0;
    w.sample_count = 0;
    w.last_sample_ts = 0;
    w.last_twap = 0;
    w.oracle_mode = oracle_mode;
    w.adl_event_ts = 0;

    let m = &mut ctx.accounts.market;
    m.current_window_id = window_id;
    m.current_risk_window = window_key;
    // New window: no ADL recorded inside it yet.
    m.window_first_adl_ts = 0;

    emit!(RiskMarketCreated {
        market: market_key,
        risk_window: window_key,
        window_id,
        pm_market: pdas.market,
        pm_market_id,
        start_ts: now,
        end_ts,
        adl_count_at_start,
        seed_liquidity,
        oracle_mode,
    });

    Ok(())
}
