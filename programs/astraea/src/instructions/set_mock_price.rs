use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::AstraeaError;
use crate::events::MockPriceSet;
use crate::state::{Market, MockOracle, OracleMode};

/// Admin, devnet only (feature `mock-oracle`): set the mock price. Emits `MockPriceSet`.
/// Only valid for a market created with `OracleMode::Mock` whose `market.oracle` is this PDA.
/// The confidence is not validated here: readers (`oracle::read_mock`) apply the same
/// MAX_PRICE_AGE / MAX_CONF_BPS hygiene as for Pyth, so the demo can show a rejected price.
#[derive(Accounts)]
pub struct SetMockPrice<'info> {
    pub authority: Signer<'info>,

    #[account(
        has_one = authority @ AstraeaError::Unauthorized,
        constraint = market.oracle_mode == OracleMode::Mock @ AstraeaError::MockOracleDisabled,
        constraint = market.oracle == mock_oracle.key() @ AstraeaError::OracleMismatch,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [MOCK_ORACLE_SEED, market.key().as_ref()],
        bump = mock_oracle.bump,
        has_one = market @ AstraeaError::OracleMismatch,
        has_one = authority @ AstraeaError::Unauthorized,
    )]
    pub mock_oracle: Account<'info, MockOracle>,
}

/// `price`, `conf` scaled 1e6.
pub fn handler(ctx: Context<SetMockPrice>, price: u64, conf: u64) -> Result<()> {
    require!(cfg!(feature = "mock-oracle"), AstraeaError::MockOracleDisabled);
    require!(price > 0, AstraeaError::InvalidPrice);

    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();

    let oracle = &mut ctx.accounts.mock_oracle;
    oracle.price = price;
    oracle.conf = conf;
    oracle.publish_ts = now;

    emit!(MockPriceSet { market: market_key, price, conf, ts: now });
    Ok(())
}
