//! Astraea: a Solana perps venue where deleveraging risk is transparent, priced and hedgeable.
//! See docs/PLAN.md. Scales: price/quote 1e6, probability 1e6 = 100%, bps 1e4.

#![allow(unexpected_cfgs)]
#![allow(ambiguous_glob_reexports)]

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod oracle;
pub mod pm_amm_helpers;
pub mod state;

pub use constants::*;
pub use errors::*;
pub use events::*;
pub use instructions::*;
pub use state::*;

// pm-AMM CPI client generated from idls/pm_amm.json (Sprint 20 deployed interface).
declare_program!(pm_amm);

declare_id!("BscgHPBcPdy1rSqAFxo3z8fv5UBWXGmQRpHqqit94tvh");

#[program]
pub mod astraea {
    use super::*;

    // ------------------------------------------------------------ admin / setup
    pub fn init_market(ctx: Context<InitMarket>, args: InitMarketArgs) -> Result<()> {
        instructions::init_market::handler(ctx, args)
    }

    /// Devnet mock oracle (feature `mock-oracle`).
    pub fn init_mock_oracle(ctx: Context<InitMockOracle>, price: u64, conf: u64) -> Result<()> {
        instructions::init_mock_oracle::handler(ctx, price, conf)
    }

    /// Devnet mock oracle (feature `mock-oracle`).
    pub fn set_mock_price(ctx: Context<SetMockPrice>, price: u64, conf: u64) -> Result<()> {
        instructions::set_mock_price::handler(ctx, price, conf)
    }

    // ------------------------------------------------------------ collateral / insurance
    pub fn deposit_collateral(ctx: Context<DepositCollateral>, amount: u64) -> Result<()> {
        instructions::deposit_collateral::handler(ctx, amount)
    }

    pub fn withdraw_collateral(ctx: Context<WithdrawCollateral>, amount: u64) -> Result<()> {
        instructions::withdraw_collateral::handler(ctx, amount)
    }

    pub fn top_up_insurance(ctx: Context<TopUpInsurance>, amount: u64) -> Result<()> {
        instructions::top_up_insurance::handler(ctx, amount)
    }

    /// Devnet faucet: 1,000 test USDC per wallet every 12 h (mint authority = `["faucet", mint]` PDA).
    pub fn claim_test_usdc(ctx: Context<ClaimTestUsdc>) -> Result<()> {
        instructions::claim_test_usdc::handler(ctx)
    }

    pub fn fund_pm_pool(ctx: Context<FundPmPool>, amount: u64) -> Result<()> {
        instructions::fund_pm_pool::handler(ctx, amount)
    }

    // ------------------------------------------------------------ trading
    pub fn open_position(ctx: Context<OpenPosition>, side: Side, size: u64, margin_deposit: u64) -> Result<()> {
        instructions::open_position::handler(ctx, side, size, margin_deposit)
    }

    pub fn modify_position(ctx: Context<ModifyPosition>, size_delta: i64) -> Result<()> {
        instructions::modify_position::handler(ctx, size_delta)
    }

    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        instructions::close_position::handler(ctx)
    }

    // ------------------------------------------------------------ liquidation / ADL
    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        instructions::liquidate::handler(ctx)
    }

    pub fn adl_step<'info>(ctx: Context<'info, AdlStep<'info>>) -> Result<()> {
        instructions::adl_step::handler(ctx)
    }

    // ------------------------------------------------------------ ADL-risk markets
    pub fn open_risk_window(ctx: Context<OpenRiskWindow>, pm_market_id: u64) -> Result<()> {
        instructions::open_risk_window::handler(ctx, pm_market_id)
    }

    pub fn resolve_risk_window(ctx: Context<ResolveRiskWindow>) -> Result<()> {
        instructions::resolve_risk_window::handler(ctx)
    }

    pub fn sample_twap(ctx: Context<SampleTwap>) -> Result<()> {
        instructions::sample_twap::handler(ctx)
    }

    pub fn update_risk_addon(ctx: Context<UpdateRiskAddon>) -> Result<()> {
        instructions::update_risk_addon::handler(ctx)
    }
}
