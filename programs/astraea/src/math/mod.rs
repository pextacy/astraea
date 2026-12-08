//! Pure, deterministic fixed-point math shared 1:1 with `packages/core` (golden vectors in
//! `fixtures/golden/`). No floats, no clock, no RNG. All functions are `no_std`-friendly and
//! return `Option` on overflow / invalid input; instruction code maps `None` to
//! `AstraeaError::MathOverflow`.
//!
//! TS mirror: fixed.rs <-> packages/core/src/fixed.ts, position.rs <-> position.ts,
//! adl.rs <-> adl.ts, risk.rs <-> risk.ts (camelCase names, bigint everywhere).

pub mod adl;
pub mod fixed;
pub mod position;
pub mod risk;
