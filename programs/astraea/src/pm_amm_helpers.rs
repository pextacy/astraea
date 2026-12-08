//! pm-AMM integration helpers. The CPI client itself is generated in lib.rs by
//! `declare_program!(pm_amm)` from `idls/pm_amm.json` (the deployed interface; the pm-amm
//! repo crate is older than the deployed program and does not match it).
//!
//! Generated items: `crate::pm_amm::cpi::{initialize_market, deposit_liquidity, resolve_market, ...}`,
//! `crate::pm_amm::cpi::accounts::{InitializeMarket, DepositLiquidity, ResolveMarket, ...}`,
//! `crate::pm_amm::accounts::Market` (507-byte account incl. discriminator),
//! `crate::pm_amm::types::{Side, YesNoDirection}`, `crate::pm_amm::program::PmAmm`, `crate::pm_amm::ID`.
//!
//! This module (`crate::pm_amm_helpers`) holds the PDA derivations and the price read.
//! Seeds (under PM_AMM_PROGRAM_ID): market ["market", market_id u64 LE]; yes_mint/no_mint/vault/
//! pool_yes/pool_no ["<name>", market]; lp ["lp", market, owner]; Metaplex metadata
//! ["metadata", metaplex_id, mint] under the metadata program.
//! Authority: the Astraea PDA ["pm_authority"] (data-less, System-owned, funded with SOL) signs
//! initialize_market / deposit_liquidity / resolve_market with invoke_signed.
//! resolve_market Side: Yes = 0, No = 1. Market.winning_side on-chain: 1 = Yes, 2 = No.

use anchor_lang::prelude::*;

use crate::constants::{PM_AMM_PROGRAM_ID, TOKEN_METADATA_PROGRAM_ID};

/// pm-AMM PDAs for one market id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PmAmmPdas {
    pub market: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub vault: Pubkey,
    pub pool_yes: Pubkey,
    pub pool_no: Pubkey,
    pub yes_metadata: Pubkey,
    pub no_metadata: Pubkey,
}

/// Derive every pm-AMM PDA for `market_id`.
pub fn derive_pdas(market_id: u64) -> PmAmmPdas {
    let (market, _) = Pubkey::find_program_address(&[b"market", &market_id.to_le_bytes()], &PM_AMM_PROGRAM_ID);
    let sub = |name: &[u8]| Pubkey::find_program_address(&[name, market.as_ref()], &PM_AMM_PROGRAM_ID).0;
    let yes_mint = sub(b"yes_mint");
    let no_mint = sub(b"no_mint");
    let meta = |mint: &Pubkey| {
        Pubkey::find_program_address(
            &[b"metadata", TOKEN_METADATA_PROGRAM_ID.as_ref(), mint.as_ref()],
            &TOKEN_METADATA_PROGRAM_ID,
        )
        .0
    };
    PmAmmPdas {
        market,
        yes_mint,
        no_mint,
        vault: sub(b"vault"),
        pool_yes: sub(b"pool_yes"),
        pool_no: sub(b"pool_no"),
        yes_metadata: meta(&yes_mint),
        no_metadata: meta(&no_mint),
    }
}

/// LP position PDA ["lp", market, owner].
pub fn lp_position(pm_market: &Pubkey, owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"lp", pm_market.as_ref(), owner.as_ref()], &PM_AMM_PROGRAM_ID).0
}

/// Implied YES probability (1e6) of a pm-AMM market. Resolved: 1e6 if winning_side == 1, 0 if 2.
/// l_zero == 0: initial_price (I80F48) converted. Otherwise `math::risk::pm_yes_probability_1e6`
/// on (l_zero, reserve_yes, reserve_no, end_ts, last_accrual_ts).
pub fn implied_yes_probability(m: &crate::pm_amm::accounts::Market) -> Option<u64> {
    use crate::math::risk::{i80f48_to_prob_1e6, pm_yes_probability_1e6};
    if m.resolved {
        return match m.winning_side {
            1 => Some(crate::constants::PROB_SCALE),
            2 => Some(0),
            _ => None,
        };
    }
    if m.l_zero == 0 {
        return i80f48_to_prob_1e6(m.initial_price);
    }
    pm_yes_probability_1e6(m.l_zero, m.reserve_yes, m.reserve_no, m.end_ts, m.last_accrual_ts)
}
