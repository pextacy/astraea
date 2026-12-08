use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::MockPriceSet;
use crate::state::{Market, MockOracle, OracleMode};

/// Admin, devnet only (feature `mock-oracle`, market.oracle_mode == Mock): create the MockOracle.
#[derive(Accounts)]
pub struct InitMockOracle<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,

    #[account(
        has_one = authority @ AstraeaError::Unauthorized,
        constraint = market.oracle_mode == OracleMode::Mock @ AstraeaError::MockOracleDisabled,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        init,
        payer = authority,
        space = 8 + MockOracle::INIT_SPACE,
        seeds = [MOCK_ORACLE_SEED, market.key().as_ref()],
        bump
    )]
    pub mock_oracle: Account<'info, MockOracle>,

    pub system_program: Program<'info, System>,
}

/// `price`, `conf` scaled 1e6. `authority` = market.authority (set_mock_price requires both
/// has_one checks). `publish_ts` = now.
pub fn handler(ctx: Context<InitMockOracle>, price: u64, conf: u64) -> Result<()> {
    require!(cfg!(feature = "mock-oracle"), AstraeaError::MockOracleDisabled);
    require!(price > 0, AstraeaError::InvalidPrice);
    let market_key = ctx.accounts.market.key();
    require_keys_eq!(ctx.accounts.market.oracle, ctx.accounts.mock_oracle.key(), AstraeaError::OracleMismatch);

    let now = Clock::get()?.unix_timestamp;
    let oracle = &mut ctx.accounts.mock_oracle;
    oracle.market = market_key;
    oracle.authority = ctx.accounts.market.authority;
    oracle.bump = ctx.bumps.mock_oracle;
    oracle.price = price;
    oracle.conf = conf;
    oracle.publish_ts = now;

    emit!(MockPriceSet { market: market_key, price, conf, ts: now });
    Ok(())
}
