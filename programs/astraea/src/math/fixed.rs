//! Fixed-point helpers. Scales: price/quote 1e6, probability 1e6 = 100%, bps 1e4 = 100%.
//! Rounding is always explicit in the function name (floor / ceil). All intermediate products
//! are u128 / i128 and checked. TS mirror: packages/core/src/fixed.ts.
//!
//! Overflow semantics (mirrored in TS by throwing `FixedPointError`): the full product `a * b`
//! must fit in u128 (resp. i128); otherwise the result is None, even if the quotient would fit.

pub use crate::constants::{BPS_SCALE, PRICE_SCALE, PROB_SCALE, QUOTE_SCALE};

/// floor(a * b / d). None if d == 0 or the product / result overflows u128.
pub fn mul_div_floor(a: u128, b: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    a.checked_mul(b)?.checked_div(d)
}

/// ceil(a * b / d). None if d == 0 or overflow.
pub fn mul_div_ceil(a: u128, b: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    let n = a.checked_mul(b)?;
    let q = n / d;
    if n % d != 0 {
        q.checked_add(1)
    } else {
        Some(q)
    }
}

/// Signed floor division n / d toward negative infinity. None if d == 0 or overflow
/// (i128::MIN / -1).
pub fn div_floor_i128(n: i128, d: i128) -> Option<i128> {
    if d == 0 {
        return None;
    }
    let q = n.checked_div(d)?;
    let r = n.checked_rem(d)?;
    if r != 0 && ((r < 0) != (d < 0)) {
        q.checked_sub(1)
    } else {
        Some(q)
    }
}

/// Signed ceil division n / d toward positive infinity. None if d == 0 or overflow.
pub fn div_ceil_i128(n: i128, d: i128) -> Option<i128> {
    if d == 0 {
        return None;
    }
    let q = n.checked_div(d)?;
    let r = n.checked_rem(d)?;
    if r != 0 && ((r < 0) == (d < 0)) {
        q.checked_add(1)
    } else {
        Some(q)
    }
}

/// Signed floor(a * b / d), rounding toward negative infinity. None if d == 0 or overflow.
/// (d may be negative; the sign of the result follows a*b/d.)
pub fn mul_div_floor_i128(a: i128, b: i128, d: i128) -> Option<i128> {
    div_floor_i128(a.checked_mul(b)?, d)
}

/// Signed ceil(a * b / d), rounding toward positive infinity. None if d == 0 or overflow.
pub fn mul_div_ceil_i128(a: i128, b: i128, d: i128) -> Option<i128> {
    div_ceil_i128(a.checked_mul(b)?, d)
}

/// floor(amount * bps / 10_000).
pub fn bps_of_floor(amount: u128, bps: u64) -> Option<u128> {
    mul_div_floor(amount, bps as u128, BPS_SCALE as u128)
}

/// ceil(amount * bps / 10_000). Used for margin requirements (round against the trader).
pub fn bps_of_ceil(amount: u128, bps: u64) -> Option<u128> {
    mul_div_ceil(amount, bps as u128, BPS_SCALE as u128)
}

/// Integer square root: floor(sqrt(x)). Exact for all u128 (bitwise digit-by-digit method).
pub fn isqrt_u128(x: u128) -> u128 {
    if x < 2 {
        return x;
    }
    let mut rem = x;
    let mut res: u128 = 0;
    // Highest power of four <= x.
    let mut bit: u128 = 1u128 << ((127 - x.leading_zeros()) & !1);
    while bit != 0 {
        if rem >= res + bit {
            rem -= res + bit;
            res = (res >> 1) + bit;
        } else {
            res >>= 1;
        }
        bit >>= 2;
    }
    res
}

/// Clamp `x` into `[lo, hi]` (requires lo <= hi; if lo > hi, `lo` wins).
pub fn clamp_u64(x: u64, lo: u64, hi: u64) -> u64 {
    if x > hi {
        if hi < lo { lo } else { hi }
    } else if x < lo {
        lo
    } else {
        x
    }
}

/// u128 -> u64, None if it does not fit.
pub fn to_u64(x: u128) -> Option<u64> {
    u64::try_from(x).ok()
}

/// i128 -> i64, None if it does not fit.
pub fn to_i64(x: i128) -> Option<i64> {
    i64::try_from(x).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic xorshift64* so property tests are reproducible.
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }
        fn u128(&mut self) -> u128 {
            ((self.next() as u128) << 64) | self.next() as u128
        }
    }

    #[test]
    fn scales() {
        assert_eq!(PRICE_SCALE, 1_000_000);
        assert_eq!(QUOTE_SCALE, 1_000_000);
        assert_eq!(PROB_SCALE, 1_000_000);
        assert_eq!(BPS_SCALE, 10_000);
    }

    #[test]
    fn mul_div_edges() {
        assert_eq!(mul_div_floor(1, 1, 0), None);
        assert_eq!(mul_div_ceil(1, 1, 0), None);
        assert_eq!(mul_div_floor(0, 0, 0), None);
        assert_eq!(mul_div_floor(0, u128::MAX, 7), Some(0));
        assert_eq!(mul_div_ceil(0, u128::MAX, 7), Some(0));
        assert_eq!(mul_div_floor(u128::MAX, 1, 1), Some(u128::MAX));
        assert_eq!(mul_div_ceil(u128::MAX, 1, 1), Some(u128::MAX));
        assert_eq!(mul_div_ceil(u128::MAX, 1, 2), Some(u128::MAX / 2 + 1));
        // Product overflow is None even when the quotient would fit (documented semantics).
        assert_eq!(mul_div_floor(u128::MAX, 2, 2), None);
        assert_eq!(mul_div_ceil(u128::MAX, 2, 4), None);
        assert_eq!(mul_div_floor(1u128 << 64, 1u128 << 64, 1), None);
        assert_eq!(mul_div_floor((1u128 << 64) - 1, (1u128 << 64) + 1, 1), Some(u128::MAX));
        assert_eq!(mul_div_floor(7, 3, 2), Some(10));
        assert_eq!(mul_div_ceil(7, 3, 2), Some(11));
        assert_eq!(mul_div_ceil(1, 1, u128::MAX), Some(1));
        assert_eq!(mul_div_floor(1, 1, u128::MAX), Some(0));
    }

    #[test]
    fn mul_div_property() {
        let mut r = Rng(0x9E37_79B9_7F4A_7C15);
        for _ in 0..20_000 {
            let a = r.next() as u128;
            let b = (r.next() >> (r.next() % 64)) as u128;
            let d = ((r.next() >> (r.next() % 64)) as u128).max(1);
            let n = a * b;
            let f = mul_div_floor(a, b, d).unwrap();
            let c = mul_div_ceil(a, b, d).unwrap();
            assert!(f * d <= n && n - f * d < d, "floor {a} {b} {d}");
            assert!(c >= f && c - f <= 1);
            assert_eq!(c == f, n % d == 0);
        }
    }

    #[test]
    fn signed_div_table() {
        let t: &[(i128, i128, i128, i128)] = &[
            // n, d, floor, ceil
            (7, 2, 3, 4),
            (-7, 2, -4, -3),
            (7, -2, -4, -3),
            (-7, -2, 3, 4),
            (6, 3, 2, 2),
            (-6, 3, -2, -2),
            (0, -5, 0, 0),
            (1, 1_000_000, 0, 1),
            (-1, 1_000_000, -1, 0),
            (i128::MAX, 1, i128::MAX, i128::MAX),
            (i128::MIN, 1, i128::MIN, i128::MIN),
            (i128::MIN, 2, i128::MIN / 2, i128::MIN / 2),
            (i128::MAX, -1, -i128::MAX, -i128::MAX),
            (i128::MIN, i128::MAX, -2, -1),
            (i128::MAX, i128::MIN, -1, 0),
        ];
        for &(n, d, f, c) in t {
            assert_eq!(div_floor_i128(n, d), Some(f), "floor {n}/{d}");
            assert_eq!(div_ceil_i128(n, d), Some(c), "ceil {n}/{d}");
        }
        assert_eq!(div_floor_i128(5, 0), None);
        assert_eq!(div_ceil_i128(5, 0), None);
        assert_eq!(div_floor_i128(i128::MIN, -1), None);
        assert_eq!(div_ceil_i128(i128::MIN, -1), None);
    }

    #[test]
    fn signed_div_exhaustive_small() {
        for n in -300i128..=300 {
            for d in -40i128..=40 {
                if d == 0 {
                    continue;
                }
                let f = div_floor_i128(n, d).unwrap();
                let c = div_ceil_i128(n, d).unwrap();
                // floor: largest q with q*d <= n (d > 0) / q*d >= n (d < 0).
                if d > 0 {
                    assert!(f * d <= n && (f + 1) * d > n, "{n}/{d}");
                    assert!(c * d >= n && (c - 1) * d < n, "{n}/{d}");
                } else {
                    assert!(f * d >= n && (f + 1) * d < n, "{n}/{d}");
                    assert!(c * d <= n && (c - 1) * d > n, "{n}/{d}");
                }
                assert_eq!(c, -div_floor_i128(-n, d).unwrap());
            }
        }
    }

    #[test]
    fn signed_mul_div() {
        assert_eq!(mul_div_floor_i128(-3, 5, 2), Some(-8));
        assert_eq!(mul_div_ceil_i128(-3, 5, 2), Some(-7));
        assert_eq!(mul_div_floor_i128(3, 5, -2), Some(-8));
        assert_eq!(mul_div_ceil_i128(-3, -5, 2), Some(8));
        assert_eq!(mul_div_floor_i128(i128::MAX, 2, 2), None);
        assert_eq!(mul_div_floor_i128(i128::MIN, -1, 1), None);
        assert_eq!(mul_div_ceil_i128(i128::MIN, 1, -1), None);
        assert_eq!(mul_div_floor_i128(1, 1, 0), None);
    }

    #[test]
    fn bps() {
        assert_eq!(bps_of_floor(1, 1), Some(0));
        assert_eq!(bps_of_ceil(1, 1), Some(1));
        assert_eq!(bps_of_floor(0, 10_000), Some(0));
        assert_eq!(bps_of_ceil(0, 10_000), Some(0));
        assert_eq!(bps_of_floor(123_456_789, 10_000), Some(123_456_789));
        assert_eq!(bps_of_ceil(123_456_789, 10_000), Some(123_456_789));
        assert_eq!(bps_of_floor(150_000_000, 500), Some(7_500_000));
        assert_eq!(bps_of_floor(19_999, 5), Some(9));
        assert_eq!(bps_of_ceil(19_999, 5), Some(10));
        assert_eq!(bps_of_floor(1_000_000, 0), Some(0));
        assert_eq!(bps_of_floor(u128::MAX, 1), Some(u128::MAX / 10_000));
        assert_eq!(bps_of_floor(u128::MAX, 2), None);
        assert_eq!(bps_of_ceil(u128::MAX / 10_000, 10_000), Some(u128::MAX / 10_000));
        // bps > 1e4 is allowed (> 100%).
        assert_eq!(bps_of_floor(100, 20_000), Some(200));
    }

    fn check_isqrt(x: u128) {
        let r = isqrt_u128(x);
        assert!(r.checked_mul(r).map_or(false, |sq| sq <= x), "isqrt({x}) = {r} too big");
        let r1 = r + 1;
        assert!(r1.checked_mul(r1).map_or(true, |sq| sq > x), "isqrt({x}) = {r} too small");
    }

    #[test]
    fn isqrt_exhaustive_small() {
        for x in 0u128..200_000 {
            check_isqrt(x);
        }
    }

    #[test]
    fn isqrt_edges_and_random() {
        assert_eq!(isqrt_u128(0), 0);
        assert_eq!(isqrt_u128(1), 1);
        assert_eq!(isqrt_u128(u128::MAX), u64::MAX as u128);
        let m = u64::MAX as u128;
        assert_eq!(isqrt_u128(m * m), m);
        assert_eq!(isqrt_u128(m * m - 1), m - 1);
        for k in 0..128 {
            let p = 1u128 << k;
            check_isqrt(p);
            check_isqrt(p - 1);
            check_isqrt(p + 1);
        }
        let mut r = Rng(42);
        for _ in 0..20_000 {
            let x = r.u128() >> (r.next() % 128);
            check_isqrt(x);
            let k = (r.next() as u128) >> (r.next() % 64);
            assert_eq!(isqrt_u128(k * k), k);
            if k > 0 {
                assert_eq!(isqrt_u128(k * k - 1), k - 1);
            }
        }
    }

    #[test]
    fn clamp() {
        assert_eq!(clamp_u64(5, 1, 10), 5);
        assert_eq!(clamp_u64(0, 1, 10), 1);
        assert_eq!(clamp_u64(11, 1, 10), 10);
        assert_eq!(clamp_u64(1, 1, 1), 1);
        assert_eq!(clamp_u64(u64::MAX, 0, u64::MAX), u64::MAX);
        assert_eq!(clamp_u64(0, 0, 0), 0);
        // lo > hi: lo wins everywhere.
        for x in [0u64, 5, 7, 9, 100] {
            assert_eq!(clamp_u64(x, 9, 5), 9);
        }
    }

    #[test]
    fn narrowing() {
        assert_eq!(to_u64(0), Some(0));
        assert_eq!(to_u64(u64::MAX as u128), Some(u64::MAX));
        assert_eq!(to_u64(u64::MAX as u128 + 1), None);
        assert_eq!(to_u64(u128::MAX), None);
        assert_eq!(to_i64(i64::MAX as i128), Some(i64::MAX));
        assert_eq!(to_i64(i64::MIN as i128), Some(i64::MIN));
        assert_eq!(to_i64(i64::MAX as i128 + 1), None);
        assert_eq!(to_i64(i64::MIN as i128 - 1), None);
        assert_eq!(to_i64(i128::MIN), None);
        assert_eq!(to_i64(-1), Some(-1));
    }
}
