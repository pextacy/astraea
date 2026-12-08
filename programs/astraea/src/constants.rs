//! Astraea constants. Defaults from docs/DOCS.md section 5 unless marked "Astraea default".
//! Mirrored in packages/core/src/fixed.ts and packages/core/src/risk.ts (same names, camel/SCREAMING case).
//!
//! Scales (fixed-point, never floats):
//! - price and quote amounts: 1e6 (`PRICE_SCALE`, `QUOTE_SCALE`); base size: 1e6 (`BASE_SCALE`)
//! - probability: 1e6 = 100% (`PROB_SCALE`)
//! - basis points: 1e4 = 100% (`BPS_SCALE`)

use anchor_lang::prelude::*;

// ---------------------------------------------------------------- scales
pub const PRICE_SCALE: u64 = 1_000_000;
pub const QUOTE_SCALE: u64 = 1_000_000;
pub const BASE_SCALE: u64 = 1_000_000;
pub const PROB_SCALE: u64 = 1_000_000;
pub const BPS_SCALE: u64 = 10_000;
/// Funding index scale (quote per 1 base unit, 1e6) (Astraea default).
pub const FUNDING_SCALE: u64 = 1_000_000;
/// Funding rate per hour at full open-interest skew (all longs or all shorts), in bps of price.
/// The heavier side pays the lighter one, so the venue never pays out more than it collects.
pub const FUNDING_MAX_BPS_PER_HOUR: u64 = 1;
/// While open interest is skewed but the accrued index delta still truncates to 0, accrual keeps
/// `last_funding_ts` for up to this long, so frequent calls cannot round funding away.
pub const FUNDING_CARRY_MAX_SECS: i64 = 60;
/// Collateral mint decimals (test USDC). pm-AMM also requires 6.
pub const COLLATERAL_DECIMALS: u8 = 6;

// ---------------------------------------------------------------- oracle hygiene
/// Max Pyth price age for liquidation/ADL (seconds).
pub const MAX_PRICE_AGE: u64 = 30;
/// Max confidence / price in bps.
pub const MAX_CONF_BPS: u64 = 50;

// ---------------------------------------------------------------- margin
/// Base maintenance margin (5%).
pub const MM_BASE_BPS: u16 = 500;
/// Initial margin required to open/increase (10%) (Astraea default).
pub const IM_BASE_BPS: u16 = 1_000;
/// Max risk surcharge on maintenance margin (3%).
pub const MM_ADDON_MAX_BPS: u16 = 300;
/// Max move of `mm_addon_bps` per step.
pub const MAX_ADDON_STEP_BPS: u16 = 25;
/// Min seconds between add-on steps.
pub const ADDON_STEP_SECS: i64 = 300;
/// Probability below which no surcharge (2%, 1e6 scale).
pub const P0: u64 = 20_000;

// ---------------------------------------------------------------- fees (Astraea defaults, not in DOCS)
/// Taker fee on notional for open/modify/close.
pub const TAKER_FEE_BPS: u16 = 5;
/// Share of trading fees routed to the insurance fund at p_twap <= P0.
pub const FEE_INS_BASE_BPS: u16 = 2_000;
/// Share of trading fees routed to the insurance fund at p_twap = 100%.
pub const FEE_INS_MAX_BPS: u16 = 5_000;

// ---------------------------------------------------------------- risk windows / TWAP
/// Implied-probability TWAP window (seconds).
pub const TWAP_WINDOW: i64 = 1_800;
/// Ring-buffer capacity in `RiskWindow` (Astraea default).
pub const TWAP_SAMPLES: usize = 32;
/// Min seconds between two TWAP samples (TWAP_WINDOW / 30) (Astraea default).
pub const MIN_SAMPLE_INTERVAL_SECS: i64 = 60;
/// Rolling ADL-risk market length (seconds).
pub const RISK_WINDOW_SECS: i64 = 86_400;
/// pm-AMM initial YES price for a new window, in bps (pm-AMM range 100..=9900) (Astraea default).
pub const RISK_WINDOW_INITIAL_PRICE_BPS: u16 = 200;
/// Protocol seed liquidity per window (quote 1e6 = 100 test USDC) (Astraea default).
pub const RISK_WINDOW_SEED_USDC: u64 = 100_000_000;

// ---------------------------------------------------------------- ADL
/// Positions per `adl_step`.
pub const ADL_BATCH: usize = 8;
/// Bytes per `AdlRanking` entry: score u128 LE (16) + Position key (32).
pub const ADL_RANK_ENTRY_LEN: usize = 48;

// ---------------------------------------------------------------- PDA seeds
pub const MARKET_SEED: &[u8] = b"market";
pub const POSITION_SEED: &[u8] = b"pos";
pub const INSURANCE_SEED: &[u8] = b"insurance";
pub const WINDOW_SEED: &[u8] = b"window";
pub const ADL_SEED: &[u8] = b"adl";
/// `AdlRanking` buffer of an ADL event: `["adl_rank", cursor]`.
pub const ADL_RANK_SEED: &[u8] = b"adl_rank";
pub const VAULT_SEED: &[u8] = b"vault";
pub const MOCK_ORACLE_SEED: &[u8] = b"mock_oracle";
/// Data-less, System-owned PDA that is the pm-AMM market authority and payer (signs via invoke_signed).
pub const PM_AUTHORITY_SEED: &[u8] = b"pm_authority";
/// Per-market protocol USDC pool (token account owned by the pm_authority PDA) that seeds pm-AMM liquidity.
pub const PM_POOL_SEED: &[u8] = b"pm_pool";

/// Data-less PDA `["faucet", mint]` that holds the test-USDC mint authority (devnet faucet).
pub const FAUCET_SEED: &[u8] = b"faucet";
/// Per-wallet claim record `["faucet_claim", mint, claimer]`.
pub const FAUCET_CLAIM_SEED: &[u8] = b"faucet_claim";

// ---------------------------------------------------------------- devnet faucet (Astraea defaults)
/// Test USDC per `claim_test_usdc` (quote 1e6 = 1,000 test USDC).
pub const FAUCET_CLAIM_AMOUNT: u64 = 1_000_000_000;
/// Min seconds between two claims of the same wallet (12 h).
pub const FAUCET_COOLDOWN_SECS: i64 = 43_200;

/// Max length of a market symbol, e.g. "SOL-PERP".
pub const MAX_SYMBOL_LEN: usize = 16;

// ---------------------------------------------------------------- external programs
pub const PM_AMM_PROGRAM_ID: Pubkey = pubkey!("8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj");
pub const TOKEN_METADATA_PROGRAM_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const PYTH_RECEIVER_PROGRAM_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Pyth push-oracle program: owns the derivation of the sponsored price feed accounts
/// `PDA([shard_id u16 LE, feed_id], PYTH_PUSH_ORACLE_PROGRAM_ID)` (accounts are owned by the receiver).
pub const PYTH_PUSH_ORACLE_PROGRAM_ID: Pubkey = pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
/// Shard id of the price feed accounts Astraea markets read (config/devnet.json `priceFeedAccountShard`).
pub const PYTH_FEED_SHARD_ID: u16 = 0;

/// Pyth feed ids (hex, 0x-prefixed); see config/devnet.json.
pub const SOL_USD_FEED_ID: &str = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
pub const BTC_USD_FEED_ID: &str = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
