use anchor_lang::prelude::*;

/// Astraea program errors. Append new variants at the END only (codes are positional, 6000+).
#[error_code]
pub enum AstraeaError {
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Division by zero")]
    DivisionByZero,
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid argument")]
    InvalidArgument,
    #[msg("Symbol too long")]
    SymbolTooLong,
    #[msg("Invalid collateral mint")]
    InvalidCollateralMint,
    // oracle
    #[msg("Oracle account does not match market")]
    OracleMismatch,
    #[msg("Oracle price is stale")]
    StalePrice,
    #[msg("Oracle confidence too wide")]
    ConfidenceTooWide,
    #[msg("Oracle price is not positive")]
    InvalidPrice,
    #[msg("Mock oracle disabled in this build or market")]
    MockOracleDisabled,
    // margin / positions
    #[msg("Insufficient margin")]
    InsufficientMargin,
    #[msg("Insufficient collateral")]
    InsufficientCollateral,
    #[msg("Position is flat")]
    PositionFlat,
    #[msg("Position is not flat")]
    PositionNotFlat,
    #[msg("Invalid position side")]
    InvalidSide,
    #[msg("Position is not liquidatable")]
    NotLiquidatable,
    #[msg("Withdrawal would breach initial margin")]
    WithdrawBreachesMargin,
    #[msg("Market has an ADL event in progress")]
    AdlInProgress,
    // ADL
    #[msg("ADL cursor already complete")]
    AdlCursorDone,
    #[msg("ADL batch too large")]
    AdlBatchTooLarge,
    #[msg("ADL candidate invalid (wrong market, side, or not profitable)")]
    InvalidAdlCandidate,
    #[msg("ADL candidates not in deterministic rank order")]
    AdlOrderViolation,
    // risk windows
    #[msg("Previous risk window still open")]
    RiskWindowStillOpen,
    #[msg("Risk window not ended")]
    RiskWindowNotEnded,
    #[msg("Risk window already resolved")]
    RiskWindowResolved,
    #[msg("Risk window mismatch")]
    RiskWindowMismatch,
    #[msg("pm-AMM market account mismatch")]
    PmMarketMismatch,
    #[msg("TWAP sample too soon")]
    SampleTooSoon,
    #[msg("Not enough TWAP data")]
    InsufficientTwapData,
    #[msg("Risk add-on update rate-limited")]
    AddonRateLimited,
    #[msg("Invalid ADL rule")]
    InvalidAdlRule,
    #[msg("Invalid oracle mode")]
    InvalidOracleMode,
    #[msg("ADL candidate does not match the on-chain ranking committed in the snapshot")]
    AdlRankingMismatch,
    #[msg("pm-AMM market was touched in this second or transaction; sample rejected")]
    TwapSampleManipulable,
    #[msg("Faucet cooldown: this wallet claimed test USDC too recently")]
    FaucetCooldown,
    #[msg("Oracle price was published before this position last traded; wait for a newer price")]
    PriceNotNewerThanTrade,
}
