use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};
use anchor_lang::solana_program::bpf_loader_upgradeable;
use pyth_solana_receiver_sdk::price_update::{PriceUpdateV2, VerificationLevel};

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::MarketInitialized;
use crate::state::{AdlRule, InsuranceFund, Market, OracleMode};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct InitMarketArgs {
    /// e.g. "SOL-PERP" (<= MAX_SYMBOL_LEN bytes). PDA seed.
    pub symbol: String,
    pub oracle_mode: OracleMode,
    /// Pyth feed id (ignored for Mock; store zeros).
    pub pyth_feed: [u8; 32],
    pub adl_rule: AdlRule,
    /// 0 = use defaults (IM_BASE_BPS / MM_BASE_BPS / TAKER_FEE_BPS).
    pub im_bps: u16,
    pub mm_base_bps: u16,
    pub taker_fee_bps: u16,
}

/// Admin, once per market: creates Market, InsuranceFund, the collateral vault and the
/// per-market protocol pool used to seed pm-AMM liquidity.
///
/// Access control: `authority` must be the program's upgrade authority (checked through the
/// program's ProgramData account), so nobody can front-run the deployer and squat a symbol
/// (market PDAs are seeded only by symbol) with their own collateral mint / oracle.
#[derive(Accounts)]
#[instruction(args: InitMarketArgs)]
pub struct InitMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    /// This program's ProgramData (BPF upgradeable loader); its upgrade authority is the admin.
    #[account(
        seeds = [crate::ID.as_ref()],
        bump,
        seeds::program = bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ AstraeaError::Unauthorized,
    )]
    pub program_data: Box<Account<'info, ProgramData>>,

    #[account(
        init,
        payer = authority,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, args.symbol.as_bytes()],
        bump
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        init,
        payer = authority,
        space = 8 + InsuranceFund::INIT_SPACE,
        seeds = [INSURANCE_SEED, market.key().as_ref()],
        bump
    )]
    pub insurance_fund: Box<Account<'info, InsuranceFund>>,

    #[account(constraint = collateral_mint.decimals == COLLATERAL_DECIMALS @ AstraeaError::InvalidCollateralMint)]
    pub collateral_mint: Box<Account<'info, Mint>>,

    #[account(
        init,
        payer = authority,
        seeds = [VAULT_SEED, market.key().as_ref()],
        bump,
        token::mint = collateral_mint,
        token::authority = market,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,

    /// CHECK: data-less System-owned PDA ["pm_authority"]; only its address is used here.
    #[account(seeds = [PM_AUTHORITY_SEED], bump)]
    pub pm_authority: UncheckedAccount<'info>,

    #[account(
        init,
        payer = authority,
        seeds = [PM_POOL_SEED, market.key().as_ref()],
        bump,
        token::mint = collateral_mint,
        token::authority = pm_authority,
    )]
    pub pm_pool: Box<Account<'info, TokenAccount>>,

    /// CHECK: Pyth mode: the push-oracle SPONSORED price feed account for `args.pyth_feed`
    /// (PDA `[PYTH_FEED_SHARD_ID u16 LE, feed_id]` under the Pyth push-oracle program, owner = Pyth
    /// receiver, feed id = `args.pyth_feed`, Full verification). Never a user-posted ephemeral
    /// PriceUpdateV2 (its poster could pick prices or close it). Mock mode: the not-yet-created MockOracle PDA ["mock_oracle", market] (Mock mode,
    /// feature `mock-oracle` only). Validated in the handler; stored as `market.oracle`.
    pub oracle: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handler(ctx: Context<InitMarket>, args: InitMarketArgs) -> Result<()> {
    // ---- symbol
    let symbol_len = args.symbol.len();
    require!(symbol_len > 0, AstraeaError::InvalidArgument);
    require!(symbol_len <= MAX_SYMBOL_LEN, AstraeaError::SymbolTooLong);

    // ---- margin / fee parameters (0 = default)
    let im_bps = if args.im_bps == 0 { IM_BASE_BPS } else { args.im_bps };
    let mm_base_bps = if args.mm_base_bps == 0 { MM_BASE_BPS } else { args.mm_base_bps };
    let taker_fee_bps = if args.taker_fee_bps == 0 { TAKER_FEE_BPS } else { args.taker_fee_bps };
    // Maintenance (incl. the maximum risk add-on) must stay strictly below initial margin,
    // otherwise a freshly opened position could be liquidatable once the add-on ramps up.
    let mm_max_bps = (mm_base_bps as u64)
        .checked_add(MM_ADDON_MAX_BPS as u64)
        .ok_or(AstraeaError::MathOverflow)?;
    require!(mm_base_bps > 0, AstraeaError::InvalidArgument);
    require!((im_bps as u64) > mm_max_bps, AstraeaError::InvalidArgument);
    require!((im_bps as u64) <= BPS_SCALE, AstraeaError::InvalidArgument);
    // Taker fee capped at 1% of notional.
    require!((taker_fee_bps as u64) <= BPS_SCALE / 100, AstraeaError::InvalidArgument);

    let market_key = ctx.accounts.market.key();
    let oracle_key = ctx.accounts.oracle.key();

    // ---- oracle
    let pyth_feed = match args.oracle_mode {
        OracleMode::Pyth => {
            require!(args.pyth_feed != [0u8; 32], AstraeaError::InvalidArgument);
            let oracle_ai = ctx.accounts.oracle.to_account_info();
            // Only the push-oracle sponsored feed PDA (stable address, updatable by anyone with a
            // verified update, never closable by a single poster).
            let (sponsored, _) = Pubkey::find_program_address(
                &[&PYTH_FEED_SHARD_ID.to_le_bytes(), &args.pyth_feed],
                &PYTH_PUSH_ORACLE_PROGRAM_ID,
            );
            require_keys_eq!(oracle_key, sponsored, AstraeaError::OracleMismatch);
            require_keys_eq!(*oracle_ai.owner, PYTH_RECEIVER_PROGRAM_ID, AstraeaError::OracleMismatch);
            let data = oracle_ai.try_borrow_data()?;
            let update = PriceUpdateV2::try_deserialize(&mut &data[..])
                .map_err(|_| error!(AstraeaError::OracleMismatch))?;
            require!(update.price_message.feed_id == args.pyth_feed, AstraeaError::OracleMismatch);
            require!(
                matches!(update.verification_level, VerificationLevel::Full),
                AstraeaError::OracleMismatch
            );
            args.pyth_feed
        }
        OracleMode::Mock => {
            require!(cfg!(feature = "mock-oracle"), AstraeaError::MockOracleDisabled);
            let (expected, _) =
                Pubkey::find_program_address(&[MOCK_ORACLE_SEED, market_key.as_ref()], ctx.program_id);
            require_keys_eq!(oracle_key, expected, AstraeaError::OracleMismatch);
            [0u8; 32]
        }
    };

    let now = Clock::get()?.unix_timestamp;

    // ---- Market
    let market = &mut ctx.accounts.market;
    market.authority = ctx.accounts.authority.key();
    market.symbol = args.symbol;
    market.bump = ctx.bumps.market;
    market.collateral_mint = ctx.accounts.collateral_mint.key();
    market.vault = ctx.accounts.vault.key();
    market.vault_bump = ctx.bumps.vault;
    market.insurance_fund = ctx.accounts.insurance_fund.key();
    market.oracle_mode = args.oracle_mode;
    market.pyth_feed = pyth_feed;
    market.oracle = oracle_key;
    market.last_price = 0;
    market.last_price_ts = 0;
    market.im_bps = im_bps;
    market.mm_base_bps = mm_base_bps;
    market.mm_addon_bps = 0;
    market.mm_addon_target_bps = 0;
    market.last_addon_update_ts = 0;
    market.taker_fee_bps = taker_fee_bps;
    market.fee_ins_bps = FEE_INS_BASE_BPS;
    market.adl_rule = args.adl_rule;
    market.adl_count = 0;
    market.next_adl_event_id = 0;
    market.adl_in_progress = false;
    market.active_adl_cursor = Pubkey::default();
    market.total_adl_taken = 0;
    market.total_socialized_loss = 0;
    market.open_interest_long = 0;
    market.open_interest_short = 0;
    market.funding_index = 0;
    market.last_funding_ts = now;
    market.total_margin = 0;
    market.position_count = 0;
    market.current_window_id = 0;
    market.current_risk_window = Pubkey::default();
    market.pm_pool = ctx.accounts.pm_pool.key();
    market.created_ts = now;
    market.window_first_adl_ts = 0;

    // ---- InsuranceFund
    let fund = &mut ctx.accounts.insurance_fund;
    fund.market = market_key;
    fund.bump = ctx.bumps.insurance_fund;
    fund.balance = 0;
    fund.total_deposits = 0;
    fund.total_fees_in = 0;
    fund.total_liquidation_in = 0;
    fund.total_paid_out = 0;

    msg!(
        "astraea: market {} symbol={} oracle={} mode={:?} rule={:?} im={} mm={} fee={}",
        market_key,
        market.symbol,
        oracle_key,
        market.oracle_mode,
        market.adl_rule,
        im_bps,
        mm_base_bps,
        taker_fee_bps
    );
    emit!(MarketInitialized {
        market: market_key,
        authority: market.authority,
        symbol: market.symbol.clone(),
        oracle_mode: market.oracle_mode,
        oracle: oracle_key,
        pyth_feed,
        adl_rule: market.adl_rule,
        im_bps,
        mm_base_bps,
        taker_fee_bps,
        ts: now,
    });
    Ok(())
}
