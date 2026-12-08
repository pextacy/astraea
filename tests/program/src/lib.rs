//! Test harness for the compiled Astraea program on an in-process litesvm VM.
//!
//! Everything is local: the program binary is `target/deploy/astraea.so` (built by
//! `anchor build`), pm-AMM and Metaplex token-metadata are read-only dumps of the devnet programs
//! in `tests/program/.fixtures/` (see `fetch-test-programs` in Anchor.toml). Every keypair is
//! generated in memory per test; no wallet file, no `.env`, no RPC.
//!
//! The harness talks to the program through raw Anchor instruction encoding and decodes accounts
//! with a tiny Borsh reader whose layouts mirror `programs/astraea/src/state.rs` field by field,
//! so it does not link the program crate (no host/on-chain dependency clash).
//! Scales: price/quote 1e6, base size 1e6, probability 1e6 = 100%, bps 1e4 (integers only).

use std::path::PathBuf;

use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub use solana_address::Address as Pubkey;

// ------------------------------------------------------------------------------- program ids

pub const ASTRAEA_ID: Address = Address::from_str_const("BscgHPBcPdy1rSqAFxo3z8fv5UBWXGmQRpHqqit94tvh");
pub const PM_AMM_ID: Address = Address::from_str_const("8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj");
pub const TOKEN_METADATA_ID: Address = Address::from_str_const("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const TOKEN_PROGRAM_ID: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM_ID: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SYSTEM_PROGRAM_ID: Address = Address::from_str_const("11111111111111111111111111111111");
pub const BPF_UPGRADEABLE_ID: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");
pub const COMPUTE_BUDGET_ID: Address = Address::from_str_const("ComputeBudget111111111111111111111111111111");
pub const RENT_SYSVAR_ID: Address = Address::from_str_const("SysvarRent111111111111111111111111111111111");
pub const INSTRUCTIONS_SYSVAR_ID: Address = Address::from_str_const("Sysvar1nstructions1111111111111111111111111");

// ------------------------------------------------------------------------------- constants (mirror constants.rs)

pub const E6: u64 = 1_000_000;
pub const MAX_PRICE_AGE: i64 = 30;
pub const ADL_BATCH: usize = 8;
pub const RISK_WINDOW_SECS: i64 = 86_400;
pub const RISK_WINDOW_SEED_USDC: u64 = 100_000_000;
pub const START_TS: i64 = 1_800_000_000;

/// Anchor custom error codes (6000 + position in `AstraeaError`).
pub mod err {
    pub const UNAUTHORIZED: u32 = 6002;
    pub const ORACLE_MISMATCH: u32 = 6006;
    pub const STALE_PRICE: u32 = 6007;
    pub const CONFIDENCE_TOO_WIDE: u32 = 6008;
    pub const INSUFFICIENT_MARGIN: u32 = 6011;
    pub const NOT_LIQUIDATABLE: u32 = 6016;
    pub const ADL_IN_PROGRESS: u32 = 6018;
    pub const ADL_CURSOR_DONE: u32 = 6019;
    pub const ADL_BATCH_TOO_LARGE: u32 = 6020;
    pub const INVALID_ADL_CANDIDATE: u32 = 6021;
    pub const ADL_ORDER_VIOLATION: u32 = 6022;
    pub const RISK_WINDOW_STILL_OPEN: u32 = 6023;
    pub const RISK_WINDOW_NOT_ENDED: u32 = 6024;
    pub const RISK_WINDOW_RESOLVED: u32 = 6025;
    pub const PM_MARKET_MISMATCH: u32 = 6027;
    pub const SAMPLE_TOO_SOON: u32 = 6028;
    pub const ADL_RANKING_MISMATCH: u32 = 6033;
    pub const TWAP_SAMPLE_MANIPULABLE: u32 = 6034;
    pub const FAUCET_COOLDOWN: u32 = 6035;
    pub const PRICE_NOT_NEWER_THAN_TRADE: u32 = 6036;
    /// Anchor `ConstraintSeeds`.
    pub const ANCHOR_CONSTRAINT_SEEDS: u32 = 2006;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Long = 0,
    Short = 1,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdlRule {
    Queue = 0,
    ProRataRisk = 1,
}

// ------------------------------------------------------------------------------- paths

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// Program binary under test: `ASTRAEA_SO` (process environment, e.g. an out-of-tree
/// `cargo build-sbf --sbf-out-dir`) or the default `anchor build` output.
pub fn astraea_so() -> PathBuf {
    match std::env::var_os("ASTRAEA_SO") {
        Some(p) => PathBuf::from(p),
        None => manifest_dir().join("../../target/deploy/astraea.so"),
    }
}

pub fn fixture(name: &str) -> PathBuf {
    manifest_dir().join(".fixtures").join(name)
}

/// True iff the dumped pm-AMM and Metaplex binaries are present.
pub fn pm_amm_available() -> bool {
    fixture("pm_amm.so").exists() && fixture("mpl_token_metadata.so").exists()
}

// ------------------------------------------------------------------------------- PDAs

pub fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}

pub fn market_pda(symbol: &str) -> Address {
    pda(&[b"market", symbol.as_bytes()], &ASTRAEA_ID)
}
pub fn insurance_pda(market: &Address) -> Address {
    pda(&[b"insurance", market.as_ref()], &ASTRAEA_ID)
}
pub fn vault_pda(market: &Address) -> Address {
    pda(&[b"vault", market.as_ref()], &ASTRAEA_ID)
}
pub fn pm_pool_pda(market: &Address) -> Address {
    pda(&[b"pm_pool", market.as_ref()], &ASTRAEA_ID)
}
pub fn pm_authority_pda() -> Address {
    pda(&[b"pm_authority"], &ASTRAEA_ID)
}
pub fn mock_oracle_pda(market: &Address) -> Address {
    pda(&[b"mock_oracle", market.as_ref()], &ASTRAEA_ID)
}
pub fn position_pda(market: &Address, owner: &Address) -> Address {
    pda(&[b"pos", market.as_ref(), owner.as_ref()], &ASTRAEA_ID)
}
pub fn adl_cursor_pda(market: &Address, event_id: u64) -> Address {
    pda(&[b"adl", market.as_ref(), &event_id.to_le_bytes()], &ASTRAEA_ID)
}
pub fn adl_ranking_pda(cursor: &Address) -> Address {
    pda(&[b"adl_rank", cursor.as_ref()], &ASTRAEA_ID)
}
pub fn window_pda(market: &Address, window_id: u64) -> Address {
    pda(&[b"window", market.as_ref(), &window_id.to_le_bytes()], &ASTRAEA_ID)
}
pub fn faucet_authority_pda(mint: &Address) -> Address {
    pda(&[b"faucet", mint.as_ref()], &ASTRAEA_ID)
}
pub fn faucet_claim_pda(mint: &Address, claimer: &Address) -> Address {
    pda(&[b"faucet_claim", mint.as_ref(), claimer.as_ref()], &ASTRAEA_ID)
}

pub fn programdata_pda() -> Address {
    pda(&[ASTRAEA_ID.as_ref()], &BPF_UPGRADEABLE_ID)
}
pub fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()], &ATA_PROGRAM_ID)
}

/// pm-AMM PDAs of one market id (mirror of `pm_amm_helpers::derive_pdas`).
pub struct PmPdas {
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub vault: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    pub yes_metadata: Address,
    pub no_metadata: Address,
}

pub fn pm_pdas(market_id: u64) -> PmPdas {
    let market = pda(&[b"market", &market_id.to_le_bytes()], &PM_AMM_ID);
    let sub = |n: &[u8]| pda(&[n, market.as_ref()], &PM_AMM_ID);
    let yes_mint = sub(b"yes_mint");
    let no_mint = sub(b"no_mint");
    let meta = |m: &Address| pda(&[b"metadata", TOKEN_METADATA_ID.as_ref(), m.as_ref()], &TOKEN_METADATA_ID);
    PmPdas {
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

pub fn pm_lp_position(pm_market: &Address, owner: &Address) -> Address {
    pda(&[b"lp", pm_market.as_ref(), owner.as_ref()], &PM_AMM_ID)
}

// ------------------------------------------------------------------------------- encoding

pub fn discriminator(ix_name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("global:{ix_name}").as_bytes());
    h[..8].try_into().unwrap()
}

pub fn account_discriminator(name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("account:{name}").as_bytes());
    h[..8].try_into().unwrap()
}

pub fn anchor_ix(name: &str, args: &[u8], accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = discriminator(name).to_vec();
    data.extend_from_slice(args);
    Instruction { program_id: ASTRAEA_ID, accounts, data }
}

pub fn w(k: Address) -> AccountMeta {
    AccountMeta::new(k, false)
}
pub fn r(k: Address) -> AccountMeta {
    AccountMeta::new_readonly(k, false)
}
pub fn ws(k: Address) -> AccountMeta {
    AccountMeta::new(k, true)
}
pub fn rs(k: Address) -> AccountMeta {
    AccountMeta::new_readonly(k, true)
}

pub fn compute_limit_ix(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: COMPUTE_BUDGET_ID, accounts: vec![], data }
}

// ------------------------------------------------------------------------------- borsh reader

pub struct Reader<'a> {
    d: &'a [u8],
    pub at: usize,
}

impl<'a> Reader<'a> {
    /// Reader positioned after the 8-byte discriminator (checked against `account:<name>`).
    pub fn account(d: &'a [u8], name: &str) -> Self {
        assert!(d.len() >= 8, "account too small for {name}");
        assert_eq!(d[..8], account_discriminator(name), "bad discriminator for {name}");
        Reader { d, at: 8 }
    }
    pub fn bytes(&mut self, n: usize) -> &'a [u8] {
        let s = &self.d[self.at..self.at + n];
        self.at += n;
        s
    }
    pub fn u8(&mut self) -> u8 {
        self.bytes(1)[0]
    }
    pub fn bool(&mut self) -> bool {
        self.u8() != 0
    }
    pub fn u16(&mut self) -> u16 {
        u16::from_le_bytes(self.bytes(2).try_into().unwrap())
    }
    pub fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.bytes(4).try_into().unwrap())
    }
    pub fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.bytes(8).try_into().unwrap())
    }
    pub fn i64(&mut self) -> i64 {
        i64::from_le_bytes(self.bytes(8).try_into().unwrap())
    }
    pub fn u128(&mut self) -> u128 {
        u128::from_le_bytes(self.bytes(16).try_into().unwrap())
    }
    pub fn i128(&mut self) -> i128 {
        i128::from_le_bytes(self.bytes(16).try_into().unwrap())
    }
    pub fn key(&mut self) -> Address {
        Address::new_from_array(self.bytes(32).try_into().unwrap())
    }
    pub fn string(&mut self) -> String {
        let n = self.u32() as usize;
        String::from_utf8(self.bytes(n).to_vec()).unwrap()
    }
}

// ------------------------------------------------------------------------------- decoded accounts

#[derive(Debug, Clone)]
pub struct MarketAcc {
    pub authority: Address,
    pub symbol: String,
    pub collateral_mint: Address,
    pub vault: Address,
    pub insurance_fund: Address,
    pub oracle_mode: u8,
    pub oracle: Address,
    pub last_price: u64,
    pub im_bps: u16,
    pub mm_base_bps: u16,
    pub mm_addon_bps: u16,
    pub taker_fee_bps: u16,
    pub fee_ins_bps: u16,
    pub adl_rule: u8,
    pub adl_count: u64,
    pub next_adl_event_id: u64,
    pub adl_in_progress: bool,
    pub active_adl_cursor: Address,
    pub total_adl_taken: u64,
    pub total_socialized_loss: u64,
    pub open_interest_long: u64,
    pub open_interest_short: u64,
    pub funding_index: i128,
    pub total_margin: u64,
    pub position_count: u64,
    pub current_window_id: u64,
    pub current_risk_window: Address,
    pub pm_pool: Address,
    pub window_first_adl_ts: i64,
}

pub fn decode_market(d: &[u8]) -> MarketAcc {
    let mut r = Reader::account(d, "Market");
    let authority = r.key();
    let symbol = r.string();
    let _bump = r.u8();
    let collateral_mint = r.key();
    let vault = r.key();
    let _vault_bump = r.u8();
    let insurance_fund = r.key();
    let oracle_mode = r.u8();
    let _pyth_feed = r.bytes(32);
    let oracle = r.key();
    let last_price = r.u64();
    let _last_price_ts = r.i64();
    let im_bps = r.u16();
    let mm_base_bps = r.u16();
    let mm_addon_bps = r.u16();
    let _mm_addon_target_bps = r.u16();
    let _last_addon_update_ts = r.i64();
    let taker_fee_bps = r.u16();
    let fee_ins_bps = r.u16();
    let adl_rule = r.u8();
    let adl_count = r.u64();
    let next_adl_event_id = r.u64();
    let adl_in_progress = r.bool();
    let active_adl_cursor = r.key();
    let total_adl_taken = r.u64();
    let total_socialized_loss = r.u64();
    let open_interest_long = r.u64();
    let open_interest_short = r.u64();
    let funding_index = r.i128();
    let _last_funding_ts = r.i64();
    let total_margin = r.u64();
    let position_count = r.u64();
    let current_window_id = r.u64();
    let current_risk_window = r.key();
    let pm_pool = r.key();
    let _created_ts = r.i64();
    let window_first_adl_ts = r.i64();
    MarketAcc {
        authority,
        symbol,
        collateral_mint,
        vault,
        insurance_fund,
        oracle_mode,
        oracle,
        last_price,
        im_bps,
        mm_base_bps,
        mm_addon_bps,
        taker_fee_bps,
        fee_ins_bps,
        adl_rule,
        adl_count,
        next_adl_event_id,
        adl_in_progress,
        active_adl_cursor,
        total_adl_taken,
        total_socialized_loss,
        open_interest_long,
        open_interest_short,
        funding_index,
        total_margin,
        position_count,
        current_window_id,
        current_risk_window,
        pm_pool,
        window_first_adl_ts,
    }
}

#[derive(Debug, Clone)]
pub struct PositionAcc {
    pub market: Address,
    pub owner: Address,
    pub side: u8,
    pub size: u64,
    pub entry_price: u64,
    pub margin: u64,
    pub last_funding_index: i128,
    pub realized_pnl: i64,
    pub adl_taken_total: u64,
    pub last_adl_event_id: u64,
}

pub fn decode_position(d: &[u8]) -> PositionAcc {
    let mut r = Reader::account(d, "Position");
    let market = r.key();
    let owner = r.key();
    let _bump = r.u8();
    let side = r.u8();
    let size = r.u64();
    let entry_price = r.u64();
    let margin = r.u64();
    let last_funding_index = r.i128();
    let realized_pnl = r.i64();
    let adl_taken_total = r.u64();
    let last_adl_event_id = r.u64();
    PositionAcc {
        market,
        owner,
        side,
        size,
        entry_price,
        margin,
        last_funding_index,
        realized_pnl,
        adl_taken_total,
        last_adl_event_id,
    }
}

#[derive(Debug, Clone)]
pub struct InsuranceAcc {
    pub balance: u64,
    pub total_deposits: u64,
    pub total_fees_in: u64,
    pub total_liquidation_in: u64,
    pub total_paid_out: u64,
}

pub fn decode_insurance(d: &[u8]) -> InsuranceAcc {
    let mut r = Reader::account(d, "InsuranceFund");
    let _market = r.key();
    let _bump = r.u8();
    InsuranceAcc {
        balance: r.u64(),
        total_deposits: r.u64(),
        total_fees_in: r.u64(),
        total_liquidation_in: r.u64(),
        total_paid_out: r.u64(),
    }
}

#[derive(Debug, Clone)]
pub struct CursorAcc {
    pub market: Address,
    pub event_id: u64,
    pub rule: u8,
    pub bankrupt_position: Address,
    pub bankrupt_side: u8,
    pub mark_price: u64,
    pub shortfall_total: u64,
    pub shortfall_remaining: u64,
    pub ranked_until: u32,
    pub last_score: u128,
    pub last_key: Address,
    pub total_weight: u128,
    pub total_candidate_pnl: u64,
    pub candidate_count: u32,
    pub total_taken: u64,
    pub socialized: u64,
    pub steps: u32,
    pub done: bool,
}

pub fn decode_cursor(d: &[u8]) -> CursorAcc {
    let mut r = Reader::account(d, "AdlCursor");
    let market = r.key();
    let event_id = r.u64();
    let _bump = r.u8();
    let rule = r.u8();
    let bankrupt_position = r.key();
    let bankrupt_side = r.u8();
    let mark_price = r.u64();
    let shortfall_total = r.u64();
    let shortfall_remaining = r.u64();
    let ranked_until = r.u32();
    let last_score = r.u128();
    let last_key = r.key();
    let total_weight = r.u128();
    let total_candidate_pnl = r.u64();
    let candidate_count = r.u32();
    let total_taken = r.u64();
    let socialized = r.u64();
    let steps = r.u32();
    let done = r.bool();
    CursorAcc {
        market,
        event_id,
        rule,
        bankrupt_position,
        bankrupt_side,
        mark_price,
        shortfall_total,
        shortfall_remaining,
        ranked_until,
        last_score,
        last_key,
        total_weight,
        total_candidate_pnl,
        candidate_count,
        total_taken,
        socialized,
        steps,
        done,
    }
}

/// `AdlRanking` entries (score, key) in processing order.
pub fn decode_ranking(d: &[u8]) -> Vec<(u128, Address)> {
    let mut r = Reader::account(d, "AdlRanking");
    let _cursor = r.key();
    let _bump = r.u8();
    let len = r.u32() as usize;
    (0..len).map(|_| (r.u128(), r.key())).collect()
}

#[derive(Debug, Clone)]
pub struct WindowAcc {
    pub market: Address,
    pub window_id: u64,
    pub start_ts: i64,
    pub end_ts: i64,
    pub adl_count_at_start: u64,
    pub pm_market: Address,
    pub pm_market_id: u64,
    pub resolved: bool,
    pub outcome_yes: bool,
    pub resolved_ts: i64,
    pub seed_liquidity: u64,
    pub samples: Vec<(i64, u64)>,
    pub sample_head: u16,
    pub sample_count: u16,
    pub last_sample_ts: i64,
    pub last_twap: u64,
    pub oracle_mode: u8,
    pub adl_event_ts: i64,
}

pub fn decode_window(d: &[u8]) -> WindowAcc {
    let mut r = Reader::account(d, "RiskWindow");
    let market = r.key();
    let window_id = r.u64();
    let _bump = r.u8();
    let start_ts = r.i64();
    let end_ts = r.i64();
    let adl_count_at_start = r.u64();
    let pm_market = r.key();
    let pm_market_id = r.u64();
    let resolved = r.bool();
    let outcome_yes = r.bool();
    let resolved_ts = r.i64();
    let seed_liquidity = r.u64();
    let samples = (0..32).map(|_| (r.i64(), r.u64())).collect();
    let sample_head = r.u16();
    let sample_count = r.u16();
    let last_sample_ts = r.i64();
    let last_twap = r.u64();
    let oracle_mode = r.u8();
    let adl_event_ts = r.i64();
    WindowAcc {
        market,
        window_id,
        start_ts,
        end_ts,
        adl_count_at_start,
        pm_market,
        pm_market_id,
        resolved,
        outcome_yes,
        resolved_ts,
        seed_liquidity,
        samples,
        sample_head,
        sample_count,
        last_sample_ts,
        last_twap,
        oracle_mode,
        adl_event_ts,
    }
}

/// pm-AMM `Market` (idls/pm_amm.json): `resolved` at byte 376, `winning_side` at 377
/// (1 = Yes, 2 = No), `l_zero` at 256, `end_ts` at 248, `authority` at 8.
pub struct PmMarketAcc {
    pub authority: Address,
    pub end_ts: i64,
    pub l_zero: u128,
    pub resolved: bool,
    pub winning_side: u8,
}

pub fn decode_pm_market(d: &[u8]) -> PmMarketAcc {
    assert_eq!(d[..8], [219, 190, 213, 55, 0, 227, 198, 154], "pm-AMM Market discriminator");
    PmMarketAcc {
        authority: Address::new_from_array(d[8..40].try_into().unwrap()),
        end_ts: i64::from_le_bytes(d[248..256].try_into().unwrap()),
        l_zero: u128::from_le_bytes(d[256..272].try_into().unwrap()),
        resolved: d[376] != 0,
        winning_side: d[377],
    }
}

// ------------------------------------------------------------------------------- SPL token packing

fn pack_coption_key(out: &mut Vec<u8>, k: Option<&Address>) {
    match k {
        Some(k) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(k.as_ref());
        }
        None => {
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&[0u8; 32]);
        }
    }
}

pub fn pack_mint(authority: &Address, supply: u64, decimals: u8) -> Vec<u8> {
    let mut d = Vec::with_capacity(82);
    pack_coption_key(&mut d, Some(authority));
    d.extend_from_slice(&supply.to_le_bytes());
    d.push(decimals);
    d.push(1);
    pack_coption_key(&mut d, None);
    assert_eq!(d.len(), 82);
    d
}

pub fn pack_token_account(mint: &Address, owner: &Address, amount: u64) -> Vec<u8> {
    let mut d = Vec::with_capacity(165);
    d.extend_from_slice(mint.as_ref());
    d.extend_from_slice(owner.as_ref());
    d.extend_from_slice(&amount.to_le_bytes());
    pack_coption_key(&mut d, None); // delegate
    d.push(1); // state = Initialized
    d.extend_from_slice(&0u32.to_le_bytes()); // is_native: None
    d.extend_from_slice(&0u64.to_le_bytes());
    d.extend_from_slice(&0u64.to_le_bytes()); // delegated_amount
    pack_coption_key(&mut d, None); // close_authority
    assert_eq!(d.len(), 165);
    d
}

pub fn token_amount(d: &[u8]) -> u64 {
    u64::from_le_bytes(d[64..72].try_into().unwrap())
}

// ------------------------------------------------------------------------------- reference math (mirror of math::adl / math::position)

/// Candidate as the program values it at the frozen mark (all quote 1e6).
#[derive(Clone, Copy, Debug)]
pub struct RefCand {
    pub key: Address,
    pub pnl: u64,
    pub margin: u64,
    pub equity: u64,
    pub notional: u64,
}

pub fn div_floor_i128(n: i128, d: i128) -> i128 {
    let q = n / d;
    if (n % d != 0) && ((n < 0) != (d < 0)) {
        q - 1
    } else {
        q
    }
}

/// sign * size * (mark - entry) / 1e6, floored toward -inf.
pub fn ref_pnl(side: u8, size: u64, entry: u64, mark: u64) -> i128 {
    let sign: i128 = if side == 0 { 1 } else { -1 };
    div_floor_i128(size as i128 * (mark as i128 - entry as i128) * sign, E6 as i128)
}

/// Funding owed (positive = trader pays): ceil(sign * size * (current - last) / 1e6), against the
/// trader. Independent of the program's `math::position::funding_owed`.
pub fn ref_funding_owed(side: u8, size: u64, last_index: i128, current_index: i128) -> i128 {
    let sign: i128 = if side == 0 { 1 } else { -1 };
    let n = size as i128 * (current_index - last_index) * sign;
    -div_floor_i128(-n, E6 as i128)
}

pub fn ref_candidate(key: Address, p: &PositionAcc, mark: u64, funding_index: i128) -> Option<RefCand> {
    let pnl = ref_pnl(p.side, p.size, p.entry_price, mark);
    if pnl <= 0 {
        return None;
    }
    // Same as the program's ADL snapshot: equity = margin + pnl - funding owed at the market index.
    let funding = ref_funding_owed(p.side, p.size, p.last_funding_index, funding_index);
    let equity = (p.margin as i128 + pnl - funding).max(0) as u64;
    Some(RefCand {
        key,
        pnl: pnl as u64,
        margin: p.margin,
        equity,
        notional: ((p.size as u128 * mark as u128) / E6 as u128) as u64,
    })
}

pub fn ref_leverage(c: &RefCand) -> u128 {
    c.notional as u128 * E6 as u128 / c.equity.max(1) as u128
}

pub fn ref_queue_score(c: &RefCand) -> u128 {
    let ratio = c.pnl as u128 * E6 as u128 / c.margin.max(1) as u128;
    ratio * ref_leverage(c) / E6 as u128
}

pub fn ref_weight(c: &RefCand) -> u128 {
    c.pnl as u128 * ref_leverage(c) / E6 as u128
}

/// QUEUE processing order: score desc, then key bytes asc.
pub fn ref_queue_order(cands: &[RefCand]) -> Vec<RefCand> {
    let mut v = cands.to_vec();
    v.sort_by(|a, b| ref_queue_score(b).cmp(&ref_queue_score(a)).then(a.key.to_bytes().cmp(&b.key.to_bytes())));
    v
}

/// Batched QUEUE takes in rank order.
pub fn ref_queue_takes(cands: &[RefCand], shortfall: u64) -> Vec<(Address, u64)> {
    let mut rem = shortfall;
    ref_queue_order(cands)
        .into_iter()
        .map(|c| {
            let t = c.pnl.min(rem);
            rem -= t;
            (c.key, t)
        })
        .collect()
}

/// Batched PRO_RATA_RISK sequential water-fill (adl_step docs), key ascending.
pub fn ref_sequential_pro_rata(cands: &[RefCand], shortfall: u64) -> Vec<(Address, u64)> {
    let mut v = cands.to_vec();
    v.sort_by(|a, b| a.key.to_bytes().cmp(&b.key.to_bytes()));
    let mut w_rem: u128 = v.iter().map(ref_weight).sum();
    let mut p_rem: u64 = v.iter().map(|c| c.pnl).sum();
    let mut s = shortfall;
    v.iter()
        .map(|c| {
            if s == 0 {
                return (c.key, 0);
            }
            let w = ref_weight(c);
            let share = if w_rem > 0 {
                (s as u128 * w / w_rem) as u64
            } else if p_rem > 0 {
                (s as u128 * c.pnl as u128 / p_rem as u128) as u64
            } else {
                0
            };
            let needed = s.saturating_sub(p_rem - c.pnl);
            let t = c.pnl.min(share.max(needed)).min(s);
            s -= t;
            w_rem -= w;
            p_rem -= c.pnl;
            (c.key, t)
        })
        .collect()
}

// ------------------------------------------------------------------------------- environment

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

/// Assert that `res` failed with Anchor custom error `code`.
#[track_caller]
pub fn assert_custom_err(res: &TxResult, code: u32) {
    match res {
        Ok(_) => panic!("expected custom error {code}, transaction succeeded"),
        Err(e) => {
            let s = format!("{:?}", e.err);
            assert!(
                s.contains(&format!("Custom({code})")),
                "expected custom error {code}, got {s}\nlogs:\n{}",
                e.meta.logs.join("\n")
            );
        }
    }
}

#[track_caller]
pub fn assert_ok(res: TxResult) -> TransactionMetadata {
    match res {
        Ok(m) => m,
        Err(e) => panic!("transaction failed: {:?}\nlogs:\n{}", e.err, e.meta.logs.join("\n")),
    }
}

pub struct Env {
    pub svm: LiteSVM,
    /// Program upgrade authority (= market admin). Ephemeral in-memory key.
    pub admin: Keypair,
    pub mint: Address,
    pub mint_authority: Keypair,
    pub with_pm_amm: bool,
}

pub struct MarketHandle {
    pub symbol: String,
    pub market: Address,
    pub insurance: Address,
    pub vault: Address,
    pub pm_pool: Address,
    pub oracle: Address,
}

pub struct Trader {
    pub kp: Keypair,
    pub usdc: Address,
}

impl Env {
    /// Fresh VM with Astraea deployed upgradeable (upgrade authority = `admin`) and a 6-decimals
    /// test USDC mint. `with_pm_amm` also loads the dumped pm-AMM and Metaplex programs.
    pub fn new(with_pm_amm: bool) -> Self {
        let mut svm = LiteSVM::new();
        let so = astraea_so();
        assert!(so.exists(), "missing {} (run `anchor build`)", so.display());
        svm.add_program_from_file(ASTRAEA_ID, &so).expect("load astraea.so");
        if with_pm_amm {
            assert!(
                pm_amm_available(),
                "missing pm-AMM / Metaplex dumps in tests/program/.fixtures (run `anchor run fetch-test-programs`)"
            );
            svm.add_program_from_file(PM_AMM_ID, fixture("pm_amm.so")).expect("load pm_amm.so");
            svm.add_program_from_file(TOKEN_METADATA_ID, fixture("mpl_token_metadata.so"))
                .expect("load mpl_token_metadata.so");
        }

        let admin = Keypair::new();
        svm.airdrop(&admin.pubkey(), 1_000 * 1_000_000_000).unwrap();

        // Make `admin` the upgrade authority: ProgramData = tag(4) slot(8) Option<Pubkey>(1+32) ELF.
        let pd_key = programdata_pda();
        let mut pd = svm.get_account(&pd_key).expect("programdata");
        assert_eq!(u32::from_le_bytes(pd.data[0..4].try_into().unwrap()), 3, "ProgramData tag");
        pd.data[12] = 1;
        pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
        svm.set_account(pd_key, pd).unwrap();

        let mint_authority = Keypair::new();
        let mint = Keypair::new().pubkey();
        let mut env = Env { svm, admin, mint, mint_authority, with_pm_amm };
        let data = pack_mint(&env.mint_authority.pubkey(), 0, 6);
        env.put_token_owned(mint, data);
        env.set_time(START_TS);
        env
    }

    fn put_token_owned(&mut self, key: Address, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(key, Account { lamports, data, owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0 })
            .unwrap();
    }

    /// Re-pack the test USDC mint with `authority` as mint authority (keeps the supply).
    pub fn set_mint_authority(&mut self, authority: &Address) {
        let m = self.svm.get_account(&self.mint).unwrap();
        let supply = u64::from_le_bytes(m.data[36..44].try_into().unwrap());
        let mint = self.mint;
        self.put_token_owned(mint, pack_mint(authority, supply, 6));
    }

    pub fn claim_test_usdc_ix(&self, claimer: &Address) -> Instruction {
        anchor_ix(
            "claim_test_usdc",
            &[],
            vec![
                ws(*claimer),
                w(self.mint),
                r(faucet_authority_pda(&self.mint)),
                w(faucet_claim_pda(&self.mint, claimer)),
                w(ata(claimer, &self.mint)),
                r(TOKEN_PROGRAM_ID),
                r(ATA_PROGRAM_ID),
                r(SYSTEM_PROGRAM_ID),
            ],
        )
    }

    /// Token account for `owner` holding `amount` test USDC (written directly, supply adjusted).
    pub fn usdc_account(&mut self, owner: &Address, amount: u64) -> Address {
        let key = Keypair::new().pubkey();
        let data = pack_token_account(&self.mint, owner, amount);
        self.put_token_owned(key, data);
        let mut m = self.svm.get_account(&self.mint).unwrap();
        let supply = u64::from_le_bytes(m.data[36..44].try_into().unwrap()) + amount;
        m.data[36..44].copy_from_slice(&supply.to_le_bytes());
        self.svm.set_account(self.mint, m).unwrap();
        key
    }

    pub fn token_balance(&self, key: &Address) -> u64 {
        token_amount(&self.svm.get_account(key).expect("token account").data)
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    /// Set the clock (unix seconds); the slot advances too so blockhash / program cache stay sane.
    pub fn set_time(&mut self, ts: i64) {
        let mut c = self.svm.get_sysvar::<Clock>();
        c.slot += 1;
        c.unix_timestamp = ts;
        self.svm.set_sysvar(&c);
    }

    pub fn advance(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_time(t);
    }

    pub fn trader(&mut self, usdc: u64) -> Trader {
        let kp = Keypair::new();
        self.svm.airdrop(&kp.pubkey(), 10 * 1_000_000_000).unwrap();
        let usdc = self.usdc_account(&kp.pubkey(), usdc);
        Trader { kp, usdc }
    }

    /// Send `ixs` (prefixed with a 1.4M CU limit) paid by the first signer.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
        let mut all = vec![compute_limit_ix(1_400_000)];
        all.extend_from_slice(ixs);
        let payer = signers[0].pubkey();
        let tx = Transaction::new_signed_with_payer(&all, Some(&payer), signers, self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        // Fresh blockhash so an identical follow-up transaction is not deduplicated.
        self.svm.expire_blockhash();
        res
    }

    pub fn account(&self, k: &Address) -> Account {
        self.svm.get_account(k).unwrap_or_else(|| panic!("account {k} missing"))
    }

    pub fn market(&self, m: &MarketHandle) -> MarketAcc {
        decode_market(&self.account(&m.market).data)
    }
    pub fn insurance(&self, m: &MarketHandle) -> InsuranceAcc {
        decode_insurance(&self.account(&m.insurance).data)
    }
    pub fn position(&self, m: &MarketHandle, owner: &Address) -> PositionAcc {
        decode_position(&self.account(&position_pda(&m.market, owner)).data)
    }
    pub fn cursor(&self, m: &MarketHandle, event_id: u64) -> CursorAcc {
        decode_cursor(&self.account(&adl_cursor_pda(&m.market, event_id)).data)
    }
    pub fn ranking(&self, m: &MarketHandle, event_id: u64) -> Vec<(u128, Address)> {
        decode_ranking(&self.account(&adl_ranking_pda(&adl_cursor_pda(&m.market, event_id))).data)
    }

    // --------------------------------------------------------------------------- instructions

    pub fn init_market_ix(&self, signer: &Address, symbol: &str, rule: AdlRule, oracle: Address) -> Instruction {
        let market = market_pda(symbol);
        let mut args = Vec::new();
        args.extend_from_slice(&(symbol.len() as u32).to_le_bytes());
        args.extend_from_slice(symbol.as_bytes());
        args.push(1); // OracleMode::Mock
        args.extend_from_slice(&[0u8; 32]);
        args.push(rule as u8);
        args.extend_from_slice(&0u16.to_le_bytes()); // im_bps default
        args.extend_from_slice(&0u16.to_le_bytes()); // mm_base_bps default
        args.extend_from_slice(&0u16.to_le_bytes()); // taker_fee_bps default
        anchor_ix(
            "init_market",
            &args,
            vec![
                ws(*signer),
                r(programdata_pda()),
                w(market),
                w(insurance_pda(&market)),
                r(self.mint),
                w(vault_pda(&market)),
                r(pm_authority_pda()),
                w(pm_pool_pda(&market)),
                r(oracle),
                r(TOKEN_PROGRAM_ID),
                r(SYSTEM_PROGRAM_ID),
            ],
        )
    }

    /// init_market (Mock oracle) + init_mock_oracle at `price`.
    pub fn create_market(&mut self, symbol: &str, rule: AdlRule, price: u64) -> MarketHandle {
        let market = market_pda(symbol);
        let oracle = mock_oracle_pda(&market);
        let ix = self.init_market_ix(&self.admin.pubkey(), symbol, rule, oracle);
        let admin = self.admin.insecure_clone();
        assert_ok(self.send(&[ix], &[&admin]));
        let ix = self.init_mock_oracle_ix(&market, price, 0);
        assert_ok(self.send(&[ix], &[&admin]));
        MarketHandle {
            symbol: symbol.to_string(),
            market,
            insurance: insurance_pda(&market),
            vault: vault_pda(&market),
            pm_pool: pm_pool_pda(&market),
            oracle,
        }
    }

    pub fn init_mock_oracle_ix(&self, market: &Address, price: u64, conf: u64) -> Instruction {
        let mut args = price.to_le_bytes().to_vec();
        args.extend_from_slice(&conf.to_le_bytes());
        anchor_ix(
            "init_mock_oracle",
            &args,
            vec![ws(self.admin.pubkey()), r(*market), w(mock_oracle_pda(market)), r(SYSTEM_PROGRAM_ID)],
        )
    }

    pub fn set_price_ix(&self, signer: &Address, m: &MarketHandle, price: u64, conf: u64) -> Instruction {
        let mut args = price.to_le_bytes().to_vec();
        args.extend_from_slice(&conf.to_le_bytes());
        anchor_ix("set_mock_price", &args, vec![rs(*signer), r(m.market), w(m.oracle)])
    }

    pub fn set_price(&mut self, m: &MarketHandle, price: u64, conf: u64) {
        let ix = self.set_price_ix(&self.admin.pubkey(), m, price, conf);
        let admin = self.admin.insecure_clone();
        assert_ok(self.send(&[ix], &[&admin]));
    }

    pub fn open_position_ix(&self, m: &MarketHandle, t: &Trader, side: Side, size: u64, deposit: u64) -> Instruction {
        let owner = t.kp.pubkey();
        let mut args = vec![side as u8];
        args.extend_from_slice(&size.to_le_bytes());
        args.extend_from_slice(&deposit.to_le_bytes());
        anchor_ix(
            "open_position",
            &args,
            vec![
                ws(owner),
                w(m.market),
                w(position_pda(&m.market, &owner)),
                w(m.insurance),
                w(m.vault),
                w(t.usdc),
                r(m.oracle),
                r(TOKEN_PROGRAM_ID),
                r(SYSTEM_PROGRAM_ID),
            ],
        )
    }

    pub fn open_position(&mut self, m: &MarketHandle, t: &Trader, side: Side, size: u64, deposit: u64) -> TxResult {
        let ix = self.open_position_ix(m, t, side, size, deposit);
        self.send(&[ix], &[&t.kp])
    }

    pub fn close_position(&mut self, m: &MarketHandle, t: &Trader) -> TxResult {
        let owner = t.kp.pubkey();
        let ix = anchor_ix(
            "close_position",
            &[],
            vec![
                ws(owner),
                w(m.market),
                w(position_pda(&m.market, &owner)),
                w(m.insurance),
                w(m.vault),
                w(t.usdc),
                r(m.oracle),
                r(TOKEN_PROGRAM_ID),
            ],
        );
        self.send(&[ix], &[&t.kp])
    }

    pub fn top_up_insurance(&mut self, m: &MarketHandle, t: &Trader, amount: u64) -> TxResult {
        let ix = anchor_ix(
            "top_up_insurance",
            &amount.to_le_bytes(),
            vec![rs(t.kp.pubkey()), r(m.market), w(m.insurance), w(m.vault), w(t.usdc), r(TOKEN_PROGRAM_ID)],
        );
        self.send(&[ix], &[&t.kp])
    }

    pub fn fund_pm_pool(&mut self, m: &MarketHandle, t: &Trader, amount: u64) -> TxResult {
        let ix = anchor_ix(
            "fund_pm_pool",
            &amount.to_le_bytes(),
            vec![rs(t.kp.pubkey()), r(m.market), w(m.pm_pool), w(t.usdc), r(TOKEN_PROGRAM_ID)],
        );
        self.send(&[ix], &[&t.kp])
    }

    pub fn liquidate_ix(&self, liquidator: &Address, m: &MarketHandle, owner: &Address) -> Instruction {
        let next = self.market(m).next_adl_event_id;
        anchor_ix(
            "liquidate",
            &[],
            vec![
                ws(*liquidator),
                w(m.market),
                w(position_pda(&m.market, owner)),
                w(m.insurance),
                w(adl_cursor_pda(&m.market, next)),
                r(m.oracle),
                r(SYSTEM_PROGRAM_ID),
            ],
        )
    }

    pub fn liquidate(&mut self, liquidator: &Keypair, m: &MarketHandle, owner: &Address) -> TxResult {
        let ix = self.liquidate_ix(&liquidator.pubkey(), m, owner);
        self.send(&[ix], &[liquidator])
    }

    /// One adl_step with the given Position accounts (writable) as remaining accounts.
    pub fn adl_step(&mut self, caller: &Keypair, m: &MarketHandle, event_id: u64, positions: &[Address]) -> TxResult {
        let cursor = adl_cursor_pda(&m.market, event_id);
        let mut metas = vec![
            ws(caller.pubkey()),
            w(m.market),
            w(cursor),
            w(adl_ranking_pda(&cursor)),
            r(SYSTEM_PROGRAM_ID),
        ];
        metas.extend(positions.iter().map(|k| w(*k)));
        let ix = anchor_ix("adl_step", &[], metas);
        self.send(&[ix], &[caller])
    }

    pub fn open_risk_window_ix(&self, caller: &Address, m: &MarketHandle, pm_market_id: u64) -> Instruction {
        let mk = self.market(m);
        let pdas = pm_pdas(pm_market_id);
        let auth = pm_authority_pda();
        let prev = if mk.current_window_id == 0 { ASTRAEA_ID } else { mk.current_risk_window };
        anchor_ix(
            "open_risk_window",
            &pm_market_id.to_le_bytes(),
            vec![
                ws(*caller),
                w(m.market),
                r(prev),
                w(window_pda(&m.market, mk.current_window_id + 1)),
                w(auth),
                w(m.pm_pool),
                r(self.mint),
                w(pdas.market),
                w(pdas.yes_mint),
                w(pdas.no_mint),
                w(pdas.vault),
                w(pdas.pool_yes),
                w(pdas.pool_no),
                w(pdas.yes_metadata),
                w(pdas.no_metadata),
                w(pm_lp_position(&pdas.market, &auth)),
                w(ata(&auth, &pdas.yes_mint)),
                w(ata(&auth, &pdas.no_mint)),
                r(PM_AMM_ID),
                r(TOKEN_METADATA_ID),
                r(TOKEN_PROGRAM_ID),
                r(ATA_PROGRAM_ID),
                r(SYSTEM_PROGRAM_ID),
                r(RENT_SYSVAR_ID),
            ],
        )
    }

    pub fn open_risk_window(&mut self, caller: &Keypair, m: &MarketHandle, pm_market_id: u64) -> TxResult {
        let ix = self.open_risk_window_ix(&caller.pubkey(), m, pm_market_id);
        self.send(&[ix], &[caller])
    }

    pub fn resolve_risk_window(&mut self, caller: &Keypair, m: &MarketHandle, window_id: u64) -> TxResult {
        let wk = window_pda(&m.market, window_id);
        let win = decode_window(&self.account(&wk).data);
        let ix = anchor_ix(
            "resolve_risk_window",
            &[],
            vec![rs(caller.pubkey()), r(m.market), w(wk), r(pm_authority_pda()), w(win.pm_market), r(PM_AMM_ID)],
        );
        self.send(&[ix], &[caller])
    }

    pub fn sample_twap(&mut self, caller: &Keypair, m: &MarketHandle) -> TxResult {
        let mk = self.market(m);
        let win = decode_window(&self.account(&mk.current_risk_window).data);
        let ix = anchor_ix(
            "sample_twap",
            &[],
            vec![rs(caller.pubkey()), r(m.market), w(mk.current_risk_window), r(win.pm_market), r(INSTRUCTIONS_SYSVAR_ID)],
        );
        self.send(&[ix], &[caller])
    }

    pub fn window(&self, m: &MarketHandle, window_id: u64) -> WindowAcc {
        decode_window(&self.account(&window_pda(&m.market, window_id)).data)
    }
}

/// Sort keys by bytes ascending (snapshot order).
pub fn sort_keys(keys: &mut [Address]) {
    keys.sort_by(|a, b| a.to_bytes().cmp(&b.to_bytes()));
}
