//! Position math (PLAN 4.1). TS mirror: packages/core/src/position.ts.
//!
//! Units: size base 1e6; prices 1e6; margin/pnl/notional quote 1e6; funding index FUNDING_SCALE.
//! `pnl = sign * size * (mark - entry) / 1e6` (rounded toward -inf, i.e. against the trader);
//! `equity = margin + pnl - funding_owed`;
//! `maintenance = ceil(size * mark / 1e6 * (mm_base_bps + mm_addon_bps) / 1e4)`.
//!
//! Every function computes the full integer numerator first (checked u128 / i128) and rounds
//! exactly once, so the TS mirror reproduces results bit-for-bit.

use crate::constants::{BASE_SCALE, BPS_SCALE, FUNDING_MAX_BPS_PER_HOUR, FUNDING_SCALE, PRICE_SCALE, PROB_SCALE};
use crate::math::fixed::{div_ceil_i128, div_floor_i128, mul_div_ceil, mul_div_floor, to_u64};
use crate::state::Side;

/// +1 for Long, -1 for Short.
#[inline]
fn side_sign(side: Side) -> i128 {
    match side {
        Side::Long => 1,
        Side::Short => -1,
    }
}

/// Notional in quote 1e6: floor(size * price / 1e6).
pub fn notional(size: u64, price: u64) -> Option<u128> {
    mul_div_floor(size as u128, price as u128, BASE_SCALE as u128)
}

/// Unrealised PnL in quote 1e6: sign(side) * size * (mark - entry) / 1e6, floored toward -inf.
pub fn unrealized_pnl(side: Side, size: u64, entry_price: u64, mark_price: u64) -> Option<i128> {
    let diff = (mark_price as i128).checked_sub(entry_price as i128)?;
    let signed = diff.checked_mul(side_sign(side))?;
    let n = (size as i128).checked_mul(signed)?;
    div_floor_i128(n, BASE_SCALE as i128)
}

/// Funding owed (quote 1e6, positive = trader pays):
/// sign(side) * size * (current_index - last_index) / FUNDING_SCALE, ceil toward +inf
/// (against the trader). Longs pay when the index rises.
pub fn funding_owed(side: Side, size: u64, last_funding_index: i128, current_funding_index: i128) -> Option<i128> {
    let delta = current_funding_index.checked_sub(last_funding_index)?;
    let signed = delta.checked_mul(side_sign(side))?;
    let n = (size as i128).checked_mul(signed)?;
    div_ceil_i128(n, FUNDING_SCALE as i128)
}

/// Open-interest skew (long - short) / (long + short), 1e6 = all long, truncated toward zero.
pub fn oi_skew_ppm(oi_long: u64, oi_short: u64) -> Option<i128> {
    let total = (oi_long as i128).checked_add(oi_short as i128)?;
    if total == 0 {
        return Some(0);
    }
    ((oi_long as i128) - (oi_short as i128)).checked_mul(PROB_SCALE as i128)?.checked_div(total)
}

/// Funding index increment over `dt` seconds at `price`:
/// price * FUNDING_MAX_BPS_PER_HOUR * skew_ppm * dt / (1e4 * 3600 * 1e6), truncated toward zero.
/// Positive when longs dominate (longs pay), negative when shorts dominate.
pub fn funding_index_delta(price: u64, oi_long: u64, oi_short: u64, dt: i64) -> Option<i128> {
    if dt <= 0 {
        return Some(0);
    }
    let skew = oi_skew_ppm(oi_long, oi_short)?;
    let n = (price as i128)
        .checked_mul(FUNDING_MAX_BPS_PER_HOUR as i128)?
        .checked_mul(skew)?
        .checked_mul(dt as i128)?;
    n.checked_div((BPS_SCALE as i128) * 3_600 * (PROB_SCALE as i128))
}

/// equity = margin + pnl - funding_owed (quote 1e6, signed).
pub fn equity(margin: u64, pnl: i128, funding_owed: i128) -> Option<i128> {
    (margin as i128).checked_add(pnl)?.checked_sub(funding_owed)
}

/// Maintenance requirement: ceil(notional(size, mark) * mm_bps / 1e4), where
/// mm_bps = mm_base_bps + mm_addon_bps (caller sums). Notional is computed exactly
/// as ceil(size * mark * mm_bps / (1e6 * 1e4)) in one step to avoid double rounding.
pub fn maintenance_margin(size: u64, mark_price: u64, mm_bps: u64) -> Option<u128> {
    margin_requirement(size, mark_price, mm_bps)
}

/// Initial margin requirement: ceil(size * price * im_bps / (1e6 * 1e4)).
pub fn initial_margin(size: u64, price: u64, im_bps: u64) -> Option<u128> {
    margin_requirement(size, price, im_bps)
}

/// ceil(size * price * bps / (1e6 * 1e4)). size * price always fits u128 (u64 * u64).
fn margin_requirement(size: u64, price: u64, bps: u64) -> Option<u128> {
    let sp = (size as u128).checked_mul(price as u128)?;
    let denom = (BASE_SCALE as u128).checked_mul(BPS_SCALE as u128)?;
    mul_div_ceil(sp, bps as u128, denom)
}

/// Liquidatable iff equity < maintenance (strict). A flat position is never liquidatable
/// (flat => maintenance 0 and equity >= 0 for any solvent account; callers skip size == 0).
pub fn is_liquidatable(equity: i128, maintenance: u128) -> bool {
    if equity < 0 {
        return true;
    }
    (equity as u128) < maintenance
}

/// Bankruptcy price (1e6): price at which equity == 0, given margin and funding owed.
/// Long: entry - (margin - funding) * 1e6 / size (ceil, floor at 0).
/// Short: entry + (margin - funding) * 1e6 / size (floor).
/// Both results are clamped at 0 (prices are non-negative). None if size == 0, overflow,
/// or the result exceeds u64.
pub fn bankruptcy_price(side: Side, size: u64, entry_price: u64, margin: u64, funding_owed: i128) -> Option<u64> {
    if size == 0 {
        return None;
    }
    let cushion = (margin as i128).checked_sub(funding_owed)?;
    let n = cushion.checked_mul(PRICE_SCALE as i128)?;
    let entry = entry_price as i128;
    let p = match side {
        Side::Long => entry.checked_sub(div_ceil_i128(n, size as i128)?)?,
        Side::Short => entry.checked_add(div_floor_i128(n, size as i128)?)?,
    };
    if p <= 0 {
        return Some(0);
    }
    u64::try_from(p).ok()
}

/// Leverage scaled 1e6: floor(notional * 1e6 / max(equity, 1)); equity <= 0 is treated as 1.
pub fn leverage_1e6(notional: u128, equity: i128) -> Option<u128> {
    let e: u128 = if equity < 1 { 1 } else { equity as u128 };
    mul_div_floor(notional, PRICE_SCALE as u128, e)
}

/// New average entry when increasing a position on the same side, rounded in the protocol's
/// favour (a worse entry for the trader): LONG `ceil((old_size * old_entry + add_size * price) /
/// (old_size + add_size))` (a higher entry lowers a long's PnL), SHORT `floor(..)` (a lower entry
/// lowers a short's PnL). None if both sizes are zero or on overflow.
pub fn new_entry_price(side: Side, old_size: u64, old_entry: u64, add_size: u64, price: u64) -> Option<u64> {
    let a = (old_size as u128).checked_mul(old_entry as u128)?;
    let b = (add_size as u128).checked_mul(price as u128)?;
    let total = (old_size as u128).checked_add(add_size as u128)?;
    if total == 0 {
        return None;
    }
    let num = a.checked_add(b)?;
    let q = num / total;
    let q = match side {
        Side::Long if num % total != 0 => q + 1,
        _ => q,
    };
    to_u64(q)
}

/// Realised PnL when reducing a position by `reduce_size` at `price` (same rounding as
/// unrealized_pnl applied to `reduce_size`).
pub fn realized_pnl_on_reduce(side: Side, reduce_size: u64, entry_price: u64, price: u64) -> Option<i128> {
    unrealized_pnl(side, reduce_size, entry_price, price)
}

#[cfg(test)]
mod tests {
    use super::*;

    const L: Side = Side::Long;
    const SH: Side = Side::Short;

    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    #[test]
    fn notional_edges() {
        assert_eq!(notional(0, u64::MAX), Some(0));
        assert_eq!(notional(1, 999_999), Some(0)); // floor
        assert_eq!(notional(1_000_000, 150_000_000), Some(150_000_000));
        assert_eq!(notional(u64::MAX, u64::MAX), Some((u64::MAX as u128) * (u64::MAX as u128) / 1_000_000));
    }

    #[test]
    fn pnl_rounds_toward_negative_infinity() {
        assert_eq!(unrealized_pnl(L, 1, 1_000_000, 1_000_001), Some(0)); // +1e-6 -> 0
        assert_eq!(unrealized_pnl(L, 1, 1_000_001, 1_000_000), Some(-1)); // -1e-6 -> -1
        assert_eq!(unrealized_pnl(SH, 1, 1_000_001, 1_000_000), Some(0));
        assert_eq!(unrealized_pnl(SH, 1, 1_000_000, 1_000_001), Some(-1));
        assert_eq!(unrealized_pnl(L, 0, 1, u64::MAX), Some(0));
        assert_eq!(unrealized_pnl(L, 2_000_000, 150_000_000, 140_000_000), Some(-20_000_000));
        assert_eq!(unrealized_pnl(SH, 2_000_000, 150_000_000, 140_000_000), Some(20_000_000));
        // Largest move still fits: size * diff < 2^128 but > i128::MAX -> None.
        assert_eq!(unrealized_pnl(L, u64::MAX, 0, u64::MAX), None);
        assert_eq!(unrealized_pnl(SH, u64::MAX, u64::MAX, 0), None);
        let big = (1u64 << 63) - 1;
        assert_eq!(
            unrealized_pnl(L, big, 0, u64::MAX),
            Some((big as i128) * (u64::MAX as i128) / 1_000_000)
        );
    }

    #[test]
    fn pnl_long_short_symmetry() {
        // long + short of the same move is 0 or -1 (each side floors independently, never in
        // the traders' favour).
        let mut r = Rng(7);
        for _ in 0..20_000 {
            let size = r.below(1 << 40);
            let e = r.below(1 << 40);
            let m = r.below(1 << 40);
            let a = unrealized_pnl(L, size, e, m).unwrap();
            let b = unrealized_pnl(SH, size, e, m).unwrap();
            assert!(a + b == 0 || a + b == -1, "{size} {e} {m}");
            let exact = (size as i128) * ((m as i128) - (e as i128));
            assert!(a * 1_000_000 <= exact && exact < (a + 1) * 1_000_000);
            assert_eq!(realized_pnl_on_reduce(L, size, e, m), Some(a));
            assert_eq!(realized_pnl_on_reduce(SH, size, e, m), Some(b));
        }
    }

    #[test]
    fn funding_rounds_against_trader() {
        // Longs pay when the index rises; ceil toward +inf.
        assert_eq!(funding_owed(L, 1, 0, 1), Some(1));
        assert_eq!(funding_owed(SH, 1, 0, 1), Some(0));
        assert_eq!(funding_owed(L, 1, 1, 0), Some(0));
        assert_eq!(funding_owed(SH, 1, 1, 0), Some(1));
        assert_eq!(funding_owed(L, 2_000_000, 0, 1_500), Some(3_000));
        assert_eq!(funding_owed(SH, 2_000_000, 0, 1_500), Some(-3_000));
        assert_eq!(funding_owed(L, 1_000_000, 5, 5), Some(0));
        assert_eq!(funding_owed(L, 0, i128::MIN, i128::MAX), None); // delta overflows first
        assert_eq!(funding_owed(L, 1, 0, i128::MAX), Some(div_ceil_i128(i128::MAX, 1_000_000).unwrap()));
        assert_eq!(funding_owed(SH, 1, 0, i128::MIN), None); // -MIN overflows
        assert_eq!(funding_owed(L, 2, 0, i128::MAX), None);
        let mut r = Rng(11);
        for _ in 0..10_000 {
            let size = r.below(1 << 40);
            let a = (r.next() as i64) as i128;
            let b = (r.next() as i64) as i128;
            let l = funding_owed(L, size, a, b).unwrap();
            let s = funding_owed(SH, size, a, b).unwrap();
            // Sum over both sides is 0 or +1: the venue never pays out more than it collects.
            assert!(l + s == 0 || l + s == 1);
        }
    }

    #[test]
    fn equity_edges() {
        assert_eq!(equity(30_000_000, -20_000_000, 3_000), Some(9_997_000));
        assert_eq!(equity(0, -5, 0), Some(-5));
        assert_eq!(equity(0, 0, -5), Some(5));
        assert_eq!(equity(u64::MAX, i128::MAX, 0), None);
        assert_eq!(equity(0, i128::MIN, 1), None);
        assert_eq!(equity(u64::MAX, 0, i128::MIN), None);
    }

    #[test]
    fn margin_requirements_round_up() {
        assert_eq!(maintenance_margin(1, 1, 1), Some(1)); // 1e-16 quote -> 1
        assert_eq!(maintenance_margin(0, 150_000_000, 500), Some(0));
        assert_eq!(maintenance_margin(2_000_000, 140_000_000, 525), Some(14_700_000));
        assert_eq!(maintenance_margin(2_000_000, 150_000_000, 0), Some(0));
        assert_eq!(initial_margin(2_000_000, 150_000_000, 1_000), Some(30_000_000));
        // single rounding: ceil(size*price*bps / 1e10), not ceil(bps * floor(notional)).
        assert_eq!(maintenance_margin(1, 999_999, 10_000), Some(1));
        assert_eq!(notional(1, 999_999), Some(0));
        // u64::MAX^2 fits u128; times 1 bps still fits, times 2 bps overflows -> None.
        let m2 = (u64::MAX as u128) * (u64::MAX as u128);
        assert_eq!(maintenance_margin(u64::MAX, u64::MAX, 1), Some(m2.div_ceil(10_000_000_000)));
        assert_eq!(maintenance_margin(u64::MAX, u64::MAX, 2), None);
        assert_eq!(maintenance_margin(u64::MAX, 1_000_000, 10_000), Some(u64::MAX as u128));
        let mut r = Rng(3);
        for _ in 0..10_000 {
            let (s, p, b) = (r.below(1 << 40), r.below(1 << 40), r.below(20_000));
            let mm = maintenance_margin(s, p, b).unwrap();
            let exact = (s as u128) * (p as u128) * (b as u128);
            assert!(mm * 10_000_000_000 >= exact && (mm == 0 || (mm - 1) * 10_000_000_000 < exact));
            // monotone in bps
            assert!(maintenance_margin(s, p, b + 1).unwrap() >= mm);
        }
    }

    #[test]
    fn liquidation_boundary() {
        assert!(!is_liquidatable(100, 100));
        assert!(is_liquidatable(99, 100));
        assert!(!is_liquidatable(0, 0));
        assert!(is_liquidatable(-1, 0));
        assert!(is_liquidatable(i128::MIN, 0));
        assert!(!is_liquidatable(i128::MAX, u128::MAX >> 1));
        assert!(is_liquidatable(i128::MAX, u128::MAX));
    }

    #[test]
    fn bankruptcy_price_edges() {
        assert_eq!(bankruptcy_price(L, 0, 1, 1, 0), None);
        assert_eq!(bankruptcy_price(L, 2_000_000, 150_000_000, 30_000_000, 3_000), Some(135_001_500));
        assert_eq!(bankruptcy_price(SH, 2_000_000, 150_000_000, 30_000_000, 3_000), Some(164_998_500));
        // Cushion larger than the long's notional: price floors at 0.
        assert_eq!(bankruptcy_price(L, 1_000_000, 10_000_000, 20_000_000, 0), Some(0));
        assert_eq!(bankruptcy_price(L, 1_000_000, 10_000_000, 10_000_000, 0), Some(0));
        // Negative cushion (funding > margin): already bankrupt above entry for a long.
        assert_eq!(bankruptcy_price(L, 1_000_000, 10_000_000, 1_000_000, 2_000_000), Some(11_000_000));
        assert_eq!(bankruptcy_price(SH, 1_000_000, 10_000_000, 1_000_000, 2_000_000), Some(9_000_000));
        assert_eq!(bankruptcy_price(SH, 1_000_000, 1_000_000, 0, 5_000_000), Some(0));
        // Short result above u64 -> None.
        assert_eq!(bankruptcy_price(SH, 1, u64::MAX, 1, 0), None);
        assert_eq!(bankruptcy_price(L, 1, 0, 0, i128::MIN), None);
    }

    #[test]
    fn bankruptcy_price_consistency() {
        // At the long bankruptcy price the account is at or below zero equity and one tick
        // above it is not below zero beyond rounding; short mirrors it at the floor side.
        let mut r = Rng(99);
        for _ in 0..20_000 {
            let size = r.below(1 << 36) + 1;
            let entry = r.below(1 << 36) + 1;
            let margin = r.below(1 << 36);
            let fo = (r.below(1 << 20) as i128) - (1 << 19);
            let cushion = margin as i128 - fo;
            let bl = bankruptcy_price(L, size, entry, margin, fo).unwrap();
            if bl > 0 {
                let eq = equity(margin, unrealized_pnl(L, size, entry, bl).unwrap(), fo).unwrap();
                assert!(eq <= 0, "long eq {eq} at bp");
                // exact: (entry - bl) * size >= cushion * 1e6 > (entry - bl - 1) * size
                let d = entry as i128 - bl as i128;
                assert!(d * size as i128 >= cushion * 1_000_000 && (d - 1) * (size as i128) < cushion * 1_000_000);
            }
            let bs = bankruptcy_price(SH, size, entry, margin, fo).unwrap();
            if bs > 0 {
                let d = bs as i128 - entry as i128;
                assert!(d * size as i128 <= cushion * 1_000_000 && (d + 1) * (size as i128) > cushion * 1_000_000);
            }
        }
    }

    #[test]
    fn leverage_edges() {
        assert_eq!(leverage_1e6(300_000_000, 30_000_000), Some(10_000_000));
        assert_eq!(leverage_1e6(300_000_000, 0), Some(300_000_000_000_000));
        assert_eq!(leverage_1e6(300_000_000, -5), Some(300_000_000_000_000));
        assert_eq!(leverage_1e6(300_000_000, i128::MIN), Some(300_000_000_000_000));
        assert_eq!(leverage_1e6(0, 1), Some(0));
        assert_eq!(leverage_1e6(u128::MAX, 1), None);
        assert_eq!(leverage_1e6(1, i128::MAX), Some(0));
    }

    #[test]
    fn entry_price_rounds_for_protocol() {
        assert_eq!(new_entry_price(L, 0, 0, 0, 5), None);
        assert_eq!(new_entry_price(L, 0, 0, 7, 123), Some(123));
        assert_eq!(new_entry_price(SH, 5, 99, 0, 1), Some(99));
        assert_eq!(new_entry_price(L, 1, 1, 1, 2), Some(2)); // 1.5 -> ceil
        assert_eq!(new_entry_price(SH, 1, 1, 1, 2), Some(1)); // 1.5 -> floor
        assert_eq!(new_entry_price(L, 1, 100, 1, 100), Some(100));
        // Two u64::MAX^2 products overflow the u128 numerator -> None (checked, never wraps).
        assert_eq!(new_entry_price(L, u64::MAX, u64::MAX, u64::MAX, u64::MAX), None);
        assert_eq!(new_entry_price(L, u64::MAX, u64::MAX, 1, u64::MAX), Some(u64::MAX));
        assert_eq!(new_entry_price(SH, u64::MAX, u64::MAX, 1, 0), Some(u64::MAX - 1));
        let mut r = Rng(5);
        for _ in 0..20_000 {
            let (os, oe, a, p) = (r.below(1 << 40), r.below(1 << 40), r.below(1 << 40) + 1, r.below(1 << 40));
            let l = new_entry_price(L, os, oe, a, p).unwrap();
            let s = new_entry_price(SH, os, oe, a, p).unwrap();
            assert!(l >= s && l - s <= 1);
            assert!(l >= oe.min(p) && l <= oe.max(p) || os == 0);
            let num = (os as u128) * (oe as u128) + (a as u128) * (p as u128);
            let tot = os as u128 + a as u128;
            assert!((s as u128) * tot <= num && (l as u128) * tot >= num);
        }
    }
}
