//! Oracle reads with hygiene (CLAUDE.md invariant 4). Never liquidate / ADL on a rejected price.
//!
//! - Pyth: `PriceUpdateV2` (owner = Pyth receiver, checked before deserialize), feed id must equal
//!   `Market.pyth_feed`, `get_price_no_older_than(clock, MAX_PRICE_AGE, feed_id)` (also requires
//!   Full verification), price > 0, `conf * 10_000 <= price * MAX_CONF_BPS` (u128 math).
//! - Mock (devnet demo only: feature `mock-oracle` and `Market.oracle_mode == Mock`): program-owned
//!   `MockOracle` PDA `["mock_oracle", market]`, same age / confidence checks against `publish_ts`.
//!   This is the clearly-labelled fallback of PLAN section 8 ("Pyth devnet feed availability").
//!   A market's oracle mode is fixed at `init_market`; a Pyth market can never read a mock.
//! Conversion to 1e6: `price * 10^(6 + exponent)` or `price / 10^-(6 + exponent)` (floor), integer only.

use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

use crate::constants::{MAX_CONF_BPS, MAX_PRICE_AGE, MOCK_ORACLE_SEED, PYTH_RECEIVER_PROGRAM_ID};
use crate::errors::AstraeaError;
use crate::state::{Market, MockOracle, OracleMode};

/// Target decimal exponent: values are scaled 1e6.
const TARGET_DECIMALS: i32 = 6;

/// A validated oracle reading. All values scaled 1e6.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OraclePrice {
    pub price: u64,
    pub conf: u64,
    pub publish_ts: i64,
}

/// Load and validate the price for `market` from `oracle_ai` (must equal `market.oracle`),
/// dispatching on `market.oracle_mode`.
pub fn load_price(market: &Market, market_key: &Pubkey, oracle_ai: &AccountInfo, clock: &Clock) -> Result<OraclePrice> {
    require_keys_eq!(*oracle_ai.key, market.oracle, AstraeaError::OracleMismatch);
    match market.oracle_mode {
        OracleMode::Pyth => read_pyth(oracle_ai, &market.pyth_feed, clock),
        OracleMode::Mock => read_mock(oracle_ai, market_key, clock),
    }
}

/// Read a Pyth `PriceUpdateV2` account for `feed_id`, enforcing MAX_PRICE_AGE / MAX_CONF_BPS.
pub fn read_pyth(oracle_ai: &AccountInfo, feed_id: &[u8; 32], clock: &Clock) -> Result<OraclePrice> {
    require_keys_eq!(*oracle_ai.owner, PYTH_RECEIVER_PROGRAM_ID, AstraeaError::OracleMismatch);
    let update = {
        let data = oracle_ai.try_borrow_data()?;
        // try_deserialize checks the PriceUpdateV2 discriminator.
        PriceUpdateV2::try_deserialize(&mut &data[..]).map_err(|_| error!(AstraeaError::OracleMismatch))?
    };
    // Checks feed id, age (publish_time + MAX_PRICE_AGE >= now) and Full verification.
    let p = update.get_price_no_older_than(clock, MAX_PRICE_AGE, feed_id)?;
    require!(p.price > 0, AstraeaError::InvalidPrice);
    // Confidence check on raw values (same exponent), exact.
    require!(confidence_ok(p.price as u64, p.conf, MAX_CONF_BPS), AstraeaError::ConfidenceTooWide);

    let price = scale_to_1e6(p.price, p.exponent)?;
    let conf = scale_conf_ceil(p.conf, p.exponent)?;
    Ok(OraclePrice { price, conf, publish_ts: p.publish_time })
}

/// Read the program-owned MockOracle for `market_key`. Errors with MockOracleDisabled when the
/// program is built without feature `mock-oracle`.
/// Devnet demo only: the UI must label prices from this path as mock prices.
pub fn read_mock(oracle_ai: &AccountInfo, market_key: &Pubkey, clock: &Clock) -> Result<OraclePrice> {
    if !cfg!(feature = "mock-oracle") {
        return err!(AstraeaError::MockOracleDisabled);
    }
    require_keys_eq!(*oracle_ai.owner, crate::ID, AstraeaError::OracleMismatch);
    let (expected, _) = Pubkey::find_program_address(&[MOCK_ORACLE_SEED, market_key.as_ref()], &crate::ID);
    require_keys_eq!(*oracle_ai.key, expected, AstraeaError::OracleMismatch);

    let mock = {
        let data = oracle_ai.try_borrow_data()?;
        MockOracle::try_deserialize(&mut &data[..]).map_err(|_| error!(AstraeaError::OracleMismatch))?
    };
    require_keys_eq!(mock.market, *market_key, AstraeaError::OracleMismatch);

    // Same staleness rule as Pyth: publish_ts + MAX_PRICE_AGE >= now.
    let max_age = i64::try_from(MAX_PRICE_AGE).map_err(|_| error!(AstraeaError::MathOverflow))?;
    require!(mock.publish_ts.saturating_add(max_age) >= clock.unix_timestamp, AstraeaError::StalePrice);
    require!(mock.price > 0, AstraeaError::InvalidPrice);
    require!(confidence_ok(mock.price, mock.conf, MAX_CONF_BPS), AstraeaError::ConfidenceTooWide);

    Ok(OraclePrice { price: mock.price, conf: mock.conf, publish_ts: mock.publish_ts })
}

/// 10^n as u128 (n <= 38), None otherwise.
fn pow10(n: u32) -> Option<u128> {
    10u128.checked_pow(n)
}

/// Convert a Pyth (value, exponent) pair to 1e6 scale with floor rounding. Errors if value <= 0,
/// the scaled value is 0 (precision below 1e-6), or overflow.
pub fn scale_to_1e6(value: i64, exponent: i32) -> Result<u64> {
    require!(value > 0, AstraeaError::InvalidPrice);
    let v = value as u128;
    let shift = TARGET_DECIMALS.checked_add(exponent).ok_or(error!(AstraeaError::MathOverflow))?;
    let scaled = if shift >= 0 {
        let m = pow10(shift as u32).ok_or(error!(AstraeaError::MathOverflow))?;
        v.checked_mul(m).ok_or(error!(AstraeaError::MathOverflow))?
    } else {
        match pow10(shift.unsigned_abs()) {
            Some(d) => v / d,
            // 10^k > u128::MAX > v, so the floor is 0.
            None => 0,
        }
    };
    require!(scaled > 0, AstraeaError::InvalidPrice);
    u64::try_from(scaled).map_err(|_| error!(AstraeaError::MathOverflow))
}

/// Convert a Pyth confidence (same exponent as the price) to 1e6 scale, rounding UP
/// (conservative: never understate uncertainty).
fn scale_conf_ceil(conf: u64, exponent: i32) -> Result<u64> {
    let c = conf as u128;
    let shift = TARGET_DECIMALS.checked_add(exponent).ok_or(error!(AstraeaError::MathOverflow))?;
    let scaled = if shift >= 0 {
        let m = pow10(shift as u32).ok_or(error!(AstraeaError::MathOverflow))?;
        c.checked_mul(m).ok_or(error!(AstraeaError::MathOverflow))?
    } else {
        match pow10(shift.unsigned_abs()) {
            Some(d) => c.div_ceil(d),
            None => u128::from(c > 0),
        }
    };
    u64::try_from(scaled).map_err(|_| error!(AstraeaError::MathOverflow))
}

/// True iff `conf * 10_000 <= price * max_conf_bps` (u128 math, cannot overflow).
pub fn confidence_ok(price: u64, conf: u64, max_conf_bps: u64) -> bool {
    let lhs = (conf as u128) * (crate::constants::BPS_SCALE as u128);
    let rhs = (price as u128) * (max_conf_bps as u128);
    lhs <= rhs
}

fn hex_nibble(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

/// Parse a 0x-prefixed (or bare) 64-hex-char feed id into bytes.
pub fn feed_id_from_hex(hex: &str) -> Result<[u8; 32]> {
    let s = hex.strip_prefix("0x").or_else(|| hex.strip_prefix("0X")).unwrap_or(hex);
    let bytes = s.as_bytes();
    require!(bytes.len() == 64, AstraeaError::InvalidArgument);
    let mut out = [0u8; 32];
    for (i, pair) in bytes.chunks_exact(2).enumerate() {
        let hi = hex_nibble(pair[0]).ok_or(error!(AstraeaError::InvalidArgument))?;
        let lo = hex_nibble(pair[1]).ok_or(error!(AstraeaError::InvalidArgument))?;
        out[i] = (hi << 4) | lo;
    }
    Ok(out)
}
