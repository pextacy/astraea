//! One self-contained file per instruction: `#[derive(Accounts)]` struct + args + `handler`.
//! lib.rs calls `instructions::<name>::handler(ctx, ..)` explicitly.

pub mod adl_step;
pub mod claim_test_usdc;
pub mod close_position;
pub mod deposit_collateral;
pub mod fund_pm_pool;
pub mod init_market;
pub mod init_mock_oracle;
pub mod liquidate;
pub mod modify_position;
pub mod open_position;
pub mod open_risk_window;
pub mod resolve_risk_window;
pub mod sample_twap;
pub mod set_mock_price;
pub mod top_up_insurance;
pub mod update_risk_addon;
pub mod withdraw_collateral;

pub use adl_step::*;
pub use claim_test_usdc::*;
pub use close_position::*;
pub use deposit_collateral::*;
pub use fund_pm_pool::*;
pub use init_market::*;
pub use init_mock_oracle::*;
pub use liquidate::*;
pub use modify_position::*;
pub use open_position::*;
pub use open_risk_window::*;
pub use resolve_risk_window::*;
pub use sample_twap::*;
pub use set_mock_price::*;
pub use top_up_insurance::*;
pub use update_risk_addon::*;
pub use withdraw_collateral::*;
