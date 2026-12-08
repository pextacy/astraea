//! Risk engine (PLAN 4.6) and pm-AMM implied probability. TS mirror: packages/core/src/risk.ts.
//! Golden vectors: fixtures/golden/risk.json.
//!
//! Integer only. Every division below is spelled out (floor on unsigned values, Rust `/` on
//! i128 which truncates toward zero exactly like JS BigInt `/`) so the TS mirror can be
//! bit-identical. Helpers are private and self-contained so this module does not depend on
//! other math files.

use crate::state::TwapSample;

/// Probability scale: 1e6 = 100%.
const PROB_ONE: u64 = 1_000_000;

/// Internal fixed-point scale for the normal CDF (1e12).
const S: i128 = 1_000_000_000_000;
/// 1/sqrt(2) at 1e12 (0.707106781186547...).
const INV_SQRT2_S: i128 = 707_106_781_187;
/// e^-1 at 1e12 (0.367879441171442...).
const E_INV_S: i128 = 367_879_441_171;
/// Abramowitz-Stegun 7.1.26 constants at 1e12.
const AS_P: i128 = 327_591_100_000;
const AS_A1: i128 = 254_829_592_000;
const AS_A2: i128 = -284_496_736_000;
const AS_A3: i128 = 1_421_413_741_000;
const AS_A4: i128 = -1_453_152_027_000;
const AS_A5: i128 = 1_061_405_429_000;
/// |z| at or beyond 8 (1e6 scale) saturates: upper tail < 1e-15.
const Z_SATURATE_1E6: u64 = 8_000_000;
/// Number of Taylor terms (k = 1..=EXP_TERMS) used for e^f with f in [0, 1).
const EXP_TERMS: i128 = 18;

/// pm-AMM probability bounds (0.0001 .. 0.9999) at 1e6.
const PM_PROB_MIN: u64 = 100;
const PM_PROB_MAX: u64 = 999_900;
/// I80F48 one = 2^48.
const I80F48_ONE: u128 = 1u128 << 48;

/// Time-weighted average probability (1e6) over `[now - window_secs, now]`.
/// `samples` are chronological (oldest first). Each sample's value holds from its `ts` until the
/// next sample's `ts` (the last one until `now`); segments are clipped to the window start;
/// samples with ts > now are ignored. Result = floor(sum(prob_i * dt_i) / sum(dt_i)).
/// None if no sample has ts <= now, or the covered time inside the window is 0
/// (then, if exactly one sample has ts == now, return its prob).
///
/// Precise rules (mirrored in TS):
/// - valid = samples with ts <= now, kept in input order.
/// - for valid[i]: seg_end = valid[i+1].ts (or `now` for the last), seg_start =
///   max(valid[i].ts, now - window_secs); if seg_end > seg_start it contributes
///   prob * (seg_end - seg_start).
/// - None on arithmetic overflow.
pub fn twap(samples: &[TwapSample], now: i64, window_secs: i64) -> Option<u64> {
    let now_w = now as i128;
    let window_start = now_w.checked_sub(window_secs as i128)?;

    let valid: Vec<&TwapSample> = samples.iter().filter(|s| s.ts <= now).collect();
    if valid.is_empty() {
        return None;
    }

    let mut weighted: u128 = 0;
    let mut covered: u128 = 0;
    for (i, s) in valid.iter().enumerate() {
        let seg_end: i128 = match valid.get(i + 1) {
            Some(next) => next.ts as i128,
            None => now_w,
        };
        let seg_start: i128 = core::cmp::max(s.ts as i128, window_start);
        if seg_end > seg_start {
            let dt = (seg_end - seg_start) as u128;
            weighted = weighted.checked_add((s.prob as u128).checked_mul(dt)?)?;
            covered = covered.checked_add(dt)?;
        }
    }

    if covered == 0 {
        let mut at_now = valid.iter().filter(|s| s.ts == now);
        return match (at_now.next(), at_now.next()) {
            (Some(only), None) => Some(only.prob),
            _ => None,
        };
    }
    u64::try_from(weighted / covered).ok()
}

/// True iff the valid samples (ts <= now) cover the WHOLE window `[now - window_secs, now]`,
/// i.e. some valid sample has `ts <= now - window_secs` (computed in i128). Each sample holds
/// until the next one, so a covered window has no time without a value. Used by
/// `update_risk_addon`: a fresh or sparsely sampled window (where one manipulated sample could
/// be the whole TWAP) never moves margins.
pub fn twap_covers_window(samples: &[TwapSample], now: i64, window_secs: i64) -> bool {
    let start = (now as i128) - (window_secs as i128);
    samples.iter().any(|s| s.ts <= now && (s.ts as i128) <= start)
}

/// TWAP used by the risk add-on: `twap(samples, now, window_secs)` if
/// `twap_covers_window(samples, now, window_secs)`, else None.
pub fn addon_twap(samples: &[TwapSample], now: i64, window_secs: i64) -> Option<u64> {
    if !twap_covers_window(samples, now, window_secs) {
        return None;
    }
    twap(samples, now, window_secs)
}

/// floor(span * (p - p0) / (1e6 - p0)) for p > p0, else 0, with p capped at 1e6 and the result
/// capped at `span`. Returns 0 when p0 >= 1e6.
fn ramp(p: u64, p0: u64, span: u64) -> u64 {
    if p0 >= PROB_ONE || p <= p0 {
        return 0;
    }
    let p = core::cmp::min(p, PROB_ONE);
    let num = (span as u128) * ((p - p0) as u128);
    let den = (PROB_ONE - p0) as u128;
    let r = num / den;
    core::cmp::min(r, span as u128) as u64
}

/// Target add-on (bps): `floor(addon_max_bps * (p - p0) / (1e6 - p0))` for p > p0, else 0;
/// capped at addon_max_bps. p and p0 are probability 1e6 (p is capped at 1e6; p0 >= 1e6 gives 0).
pub fn target_addon_bps(p_twap: u64, p0: u64, addon_max_bps: u64) -> u64 {
    ramp(p_twap, p0, addon_max_bps)
}

/// One rate-limited step: move `current_bps` toward `target_bps` by at most `max_step_bps`.
/// Never overshoots the target.
pub fn step_addon(current_bps: u64, target_bps: u64, max_step_bps: u64) -> u64 {
    if target_bps > current_bps {
        let delta = core::cmp::min(target_bps - current_bps, max_step_bps);
        current_bps + delta
    } else {
        let delta = core::cmp::min(current_bps - target_bps, max_step_bps);
        current_bps - delta
    }
}

/// True iff a new add-on step is allowed: `now - last_update_ts >= step_secs`
/// (computed in i128, so no overflow).
pub fn can_step(last_update_ts: i64, now: i64, step_secs: i64) -> bool {
    (now as i128) - (last_update_ts as i128) >= step_secs as i128
}

/// Insurance fee share (bps of fees):
/// `fee_base + floor((fee_max - fee_base) * (p - p0) / (1e6 - p0))` for p > p0, else fee_base;
/// capped at fee_max. (If misconfigured with fee_max < fee_base, the cap wins: returns fee_max.)
pub fn insurance_fee_share_bps(p_twap: u64, p0: u64, fee_base_bps: u64, fee_max_bps: u64) -> u64 {
    let span = fee_max_bps.saturating_sub(fee_base_bps);
    let r = fee_base_bps.saturating_add(ramp(p_twap, p0, span));
    core::cmp::min(r, fee_max_bps)
}

/// e^-y at scale S for y >= 0 given at scale S. Integer part via repeated multiplication by
/// e^-1 (truncating), fractional part via 1/e^f with an 18-term Taylor series.
fn exp_neg_s(y_s: i128) -> i128 {
    let n = y_s / S;
    let f = y_s % S;
    // e^f, f in [0, 1): sum_{k=0..EXP_TERMS} f^k / k!
    let mut term = S;
    let mut sum = S;
    let mut k: i128 = 1;
    while k <= EXP_TERMS {
        term = term * f / S / k;
        sum += term;
        k += 1;
    }
    let mut r = S * S / sum;
    let mut i: i128 = 0;
    while i < n && r > 0 {
        r = r * E_INV_S / S;
        i += 1;
    }
    r
}

/// Standard normal CDF Phi(z) as probability 1e6, with z given scaled 1e6 (z_1e6 = z * 1e6).
/// Deterministic integer-only approximation (Abramowitz-Stegun 7.1.26 erf in fixed point),
/// identical in TS; |error| <= 2e-6 vs the exact value is the target. Output in [0, 1e6].
///
/// Exact algorithm (all i128, `/` truncates toward zero, S = 1e12):
/// 1. a = |z_1e6|; if a >= 8e6 the tail q = 0.
/// 2. x = a * 1e6 * INV_SQRT2_S / S                       (x = |z| / sqrt 2 at S)
/// 3. t = S * S / (S + AS_P * x / S)
/// 4. acc = A5; acc = acc*t/S + A4; acc = acc*t/S + A3; acc = acc*t/S + A2; acc = acc*t/S + A1;
///    poly = acc * t / S
/// 5. y = x * x / S; e = exp_neg_s(y) (see `exp_neg_s`)
/// 6. erfc = max(poly * e / S, 0); q = (erfc / 2 + 500_000) / 1_000_000   (tail, rounded, 1e6)
/// 7. q = min(q, 500_000); Phi = 1e6 - q if z >= 0, else q.
pub fn norm_cdf_1e6(z_1e6: i64) -> u64 {
    let a = z_1e6.unsigned_abs();
    let q: u64 = if a >= Z_SATURATE_1E6 {
        0
    } else {
        let x = (a as i128) * 1_000_000 * INV_SQRT2_S / S;
        let t = S * S / (S + AS_P * x / S);
        let mut acc = AS_A5;
        acc = acc * t / S + AS_A4;
        acc = acc * t / S + AS_A3;
        acc = acc * t / S + AS_A2;
        acc = acc * t / S + AS_A1;
        let poly = acc * t / S;
        let y = x * x / S;
        let e = exp_neg_s(y);
        let erfc = core::cmp::max(poly * e / S, 0);
        let q = (erfc / 2 + 500_000) / 1_000_000;
        core::cmp::min(q, 500_000) as u64
    };
    if z_1e6 >= 0 {
        PROB_ONE - q
    } else {
        q
    }
}

/// Exact floor square root of a u128 (Newton iteration from a power-of-two upper bound).
fn isqrt(x: u128) -> u128 {
    if x < 2 {
        return x;
    }
    let bits = 128 - x.leading_zeros();
    let mut r: u128 = 1u128 << ((bits + 1) / 2);
    loop {
        let next = (r + x / r) >> 1;
        if next >= r {
            return r;
        }
        r = next;
    }
}

/// floor(a * b / d) with a 256-bit intermediate; None if d == 0 or the quotient exceeds u128.
fn mul_div_floor_wide(a: u128, b: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    if let Some(p) = a.checked_mul(b) {
        return Some(p / d);
    }
    // 256-bit product (hi, lo) via 64-bit limbs.
    const M: u128 = u64::MAX as u128;
    let (a0, a1) = (a & M, a >> 64);
    let (b0, b1) = (b & M, b >> 64);
    let p00 = a0 * b0;
    let p01 = a0 * b1;
    let p10 = a1 * b0;
    let p11 = a1 * b1;
    let mid = (p00 >> 64) + (p01 & M) + (p10 & M);
    let lo = (p00 & M) | ((mid & M) << 64);
    let hi = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
    if hi >= d {
        return None; // quotient would not fit in u128
    }
    // Binary long division of (hi:lo) by d; remainder stays < d throughout.
    let mut rem = hi;
    let mut q: u128 = 0;
    for i in (0..128).rev() {
        let carry = rem >> 127;
        rem = (rem << 1) | ((lo >> i) & 1);
        q <<= 1;
        if carry == 1 || rem >= d {
            rem = rem.wrapping_sub(d);
            q |= 1;
        }
    }
    Some(q)
}

/// pm-AMM YES probability (1e6) from raw Market fields (I80F48 bit patterns as u128, value = raw / 2^48):
/// `L_eff = l_zero * sqrt(end_ts - last_accrual_ts)`, `P = Phi((reserve_no - reserve_yes) / L_eff)`,
/// clamped to [100, 999_900] (pm-AMM bounds 0.0001..0.9999). Uses last_accrual_ts, not now.
/// Returns None if l_zero == 0 or end_ts <= last_accrual_ts (caller then falls back to
/// `initial_price` via `i80f48_to_prob_1e6`). Resolution handled by the caller.
///
/// Exact algorithm (the 2^48 scale cancels in the ratio):
/// - s = isqrt(dt * 1e12)                      (sqrt(dt) at 1e6, exact floor)
/// - D = l_zero * s                            (None on overflow)
/// - m = floor(|reserve_no - reserve_yes| * 1e12 / D)   (|z| at 1e6, 256-bit intermediate)
/// - |z| capped at 8e6; sign = sign(reserve_no - reserve_yes); P = norm_cdf_1e6(z); clamp.
pub fn pm_yes_probability_1e6(l_zero: u128, reserve_yes: u128, reserve_no: u128, end_ts: i64, last_accrual_ts: i64) -> Option<u64> {
    if l_zero == 0 || end_ts <= last_accrual_ts {
        return None;
    }
    let dt = ((end_ts as i128) - (last_accrual_ts as i128)) as u128;
    let s = isqrt(dt.checked_mul(1_000_000_000_000)?);
    if s == 0 {
        return None;
    }
    let denom = l_zero.checked_mul(s)?;
    let (diff, negative) = if reserve_no >= reserve_yes {
        (reserve_no - reserve_yes, false)
    } else {
        (reserve_yes - reserve_no, true)
    };
    let mag = match mul_div_floor_wide(diff, 1_000_000_000_000, denom) {
        Some(m) => core::cmp::min(m, Z_SATURATE_1E6 as u128),
        None => Z_SATURATE_1E6 as u128, // quotient beyond u128: saturated
    } as i64;
    let z = if negative { -mag } else { mag };
    let p = norm_cdf_1e6(z);
    Some(p.clamp(PM_PROB_MIN, PM_PROB_MAX))
}

/// I80F48 raw bits (value in [0,1]) -> probability 1e6: floor(raw * 1e6 / 2^48).
/// None if raw > 2^48 (value above 1).
pub fn i80f48_to_prob_1e6(raw: u128) -> Option<u64> {
    if raw > I80F48_ONE {
        return None;
    }
    u64::try_from(raw * (PROB_ONE as u128) / I80F48_ONE).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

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

    fn ts(v: &[(i64, u64)]) -> Vec<TwapSample> {
        v.iter().map(|&(ts, prob)| TwapSample { ts, prob }).collect()
    }

    // ------------------------------------------------------------------ twap

    #[test]
    fn twap_basic() {
        assert_eq!(twap(&[], 100, 10), None);
        assert_eq!(twap(&ts(&[(101, 5)]), 100, 10), None); // only future samples
        assert_eq!(twap(&ts(&[(100, 7)]), 100, 10), Some(7)); // single sample at now
        assert_eq!(twap(&ts(&[(100, 7), (100, 8)]), 100, 10), None); // ambiguous at now
        assert_eq!(twap(&ts(&[(0, 500_000)]), 100, 1_000), Some(500_000));
        // 0..50 at 0, 50..100 at 1000 -> 500
        assert_eq!(twap(&ts(&[(0, 0), (50, 1_000)]), 100, 100), Some(500));
        // window clips the first segment: [60,100]: 60..80 -> 0 (from ts 0), 80..100 -> 1000
        assert_eq!(twap(&ts(&[(0, 0), (80, 1_000)]), 100, 40), Some(500));
        // floor
        assert_eq!(twap(&ts(&[(0, 1), (2, 2)]), 3, 3), Some(1)); // (1*2 + 2*1)/3 = 1.33
        // future samples ignored
        assert_eq!(twap(&ts(&[(0, 10), (200, 999_999)]), 100, 100), Some(10));
        // window 0: no covered time
        assert_eq!(twap(&ts(&[(0, 10)]), 100, 0), None);
        assert_eq!(twap(&ts(&[(0, 10), (100, 20)]), 100, 0), Some(20));
        // negative window: start > now, nothing covered
        assert_eq!(twap(&ts(&[(0, 10)]), 100, -5), None);
    }

    #[test]
    fn twap_extremes_do_not_overflow() {
        let s = ts(&[(i64::MIN, u64::MAX), (i64::MAX, 0)]);
        assert_eq!(twap(&s, i64::MAX, i64::MAX), Some(u64::MAX));
        // start = MAX - MIN > now: no covered time, the single sample at `now` is returned.
        assert_eq!(twap(&s, i64::MAX, i64::MIN), Some(0));
        assert_eq!(twap(&ts(&[(i64::MIN, 9)]), i64::MAX, i64::MIN), None);
        let s = ts(&[(i64::MIN, 1_000_000)]);
        assert_eq!(twap(&s, i64::MAX, i64::MAX), Some(1_000_000));
        assert!(twap_covers_window(&s, i64::MAX, i64::MAX));
        assert!(twap_covers_window(&s, i64::MIN, i64::MIN)); // start = 0 >= ts
    }

    #[test]
    fn twap_constant_and_bounded() {
        let mut r = Rng(17);
        for _ in 0..5_000 {
            let n = (r.next() % 10 + 1) as usize;
            let mut t = (r.next() % 1_000) as i64;
            let mut v = Vec::new();
            let (mut lo, mut hi) = (u64::MAX, 0);
            for _ in 0..n {
                let p = r.next() % 1_000_001;
                lo = lo.min(p);
                hi = hi.max(p);
                v.push(TwapSample { ts: t, prob: p });
                t += (r.next() % 300) as i64;
            }
            let now = t + (r.next() % 300) as i64;
            let w = (r.next() % 3_000) as i64 + 1;
            if let Some(x) = twap(&v, now, w) {
                assert!(x >= lo && x <= hi, "twap {x} outside [{lo},{hi}]");
            }
            let c: Vec<TwapSample> = v.iter().map(|s| TwapSample { ts: s.ts, prob: 123_456 }).collect();
            if let Some(x) = twap(&c, now, w) {
                assert_eq!(x, 123_456);
            }
            // addon_twap is twap gated on coverage.
            let cov = twap_covers_window(&v, now, w);
            assert_eq!(addon_twap(&v, now, w), if cov { twap(&v, now, w) } else { None });
            if cov {
                assert!(twap(&v, now, w).is_some());
            }
        }
    }

    #[test]
    fn covers_window_boundary() {
        let s = ts(&[(70, 1), (90, 2)]);
        assert!(twap_covers_window(&s, 100, 30)); // ts == now - window
        assert!(!twap_covers_window(&s, 100, 31));
        assert!(!twap_covers_window(&ts(&[(200, 1)]), 100, 0)); // future sample ignored
        assert!(twap_covers_window(&ts(&[(100, 1)]), 100, 0));
        assert_eq!(addon_twap(&s, 100, 31), None);
        assert_eq!(addon_twap(&s, 100, 30), Some((20 + 2 * 10) / 30));
    }

    // ------------------------------------------------------------------ add-on schedule

    #[test]
    fn target_addon() {
        assert_eq!(target_addon_bps(0, 20_000, 300), 0);
        assert_eq!(target_addon_bps(20_000, 20_000, 300), 0);
        assert_eq!(target_addon_bps(20_001, 20_000, 300), 0); // floor
        assert_eq!(target_addon_bps(1_000_000, 20_000, 300), 300);
        assert_eq!(target_addon_bps(u64::MAX, 20_000, 300), 300); // p capped
        assert_eq!(target_addon_bps(510_000, 20_000, 300), 150);
        assert_eq!(target_addon_bps(999_999, 1_000_000, 300), 0); // p0 >= 1e6
        assert_eq!(target_addon_bps(u64::MAX, u64::MAX, 300), 0);
        assert_eq!(target_addon_bps(1_000_000, 0, u64::MAX), u64::MAX);
        assert_eq!(target_addon_bps(1_000_000, 999_999, 300), 300);
        // monotone in p
        let mut prev = 0;
        for p in (0..=1_000_000).step_by(997) {
            let t = target_addon_bps(p, 20_000, 300);
            assert!(t >= prev && t <= 300);
            prev = t;
        }
    }

    #[test]
    fn step_addon_never_overshoots() {
        assert_eq!(step_addon(0, 300, 25), 25);
        assert_eq!(step_addon(290, 300, 25), 300);
        assert_eq!(step_addon(300, 0, 25), 275);
        assert_eq!(step_addon(10, 0, 25), 0);
        assert_eq!(step_addon(7, 7, 25), 7);
        assert_eq!(step_addon(0, 300, 0), 0);
        assert_eq!(step_addon(0, u64::MAX, u64::MAX), u64::MAX);
        assert_eq!(step_addon(u64::MAX, 0, u64::MAX), 0);
        let mut r = Rng(23);
        for _ in 0..10_000 {
            let (c, t, m) = (r.next() % 1_000, r.next() % 1_000, r.next() % 100);
            let n = step_addon(c, t, m);
            assert!(n.abs_diff(c) <= m);
            assert!(n.abs_diff(t) <= c.abs_diff(t));
            assert!((c <= t && n <= t) || (c >= t && n >= t));
        }
    }

    #[test]
    fn can_step_extremes() {
        assert!(can_step(0, 300, 300));
        assert!(!can_step(0, 299, 300));
        assert!(can_step(i64::MIN, i64::MAX, i64::MAX));
        assert!(!can_step(i64::MAX, i64::MIN, 0));
        assert!(can_step(5, 5, 0));
        assert!(can_step(5, 4, -1));
    }

    #[test]
    fn insurance_fee_share() {
        assert_eq!(insurance_fee_share_bps(0, 20_000, 2_000, 5_000), 2_000);
        assert_eq!(insurance_fee_share_bps(1_000_000, 20_000, 2_000, 5_000), 5_000);
        assert_eq!(insurance_fee_share_bps(510_000, 20_000, 2_000, 5_000), 3_500);
        assert_eq!(insurance_fee_share_bps(u64::MAX, 20_000, 2_000, 5_000), 5_000);
        // misconfigured fee_max < fee_base: the cap wins.
        assert_eq!(insurance_fee_share_bps(0, 20_000, 6_000, 5_000), 5_000);
        assert_eq!(insurance_fee_share_bps(1_000_000, 20_000, 6_000, 5_000), 5_000);
        assert_eq!(insurance_fee_share_bps(1_000_000, 0, u64::MAX, u64::MAX), u64::MAX);
    }

    // ------------------------------------------------------------------ normal CDF

    #[test]
    fn exp_neg() {
        assert_eq!(exp_neg_s(0), S);
        let e1 = exp_neg_s(S);
        assert!((e1 - E_INV_S).abs() <= 2, "e^-1 = {e1}");
        // e^-0.5 = 0.606530659712633
        assert!((exp_neg_s(S / 2) - 606_530_659_713).abs() <= 2);
        // e^-10 = 4.539992976248485e-5
        assert!((exp_neg_s(10 * S) - 45_399_929).abs() <= 50);
        let mut prev = S + 1;
        for i in 0..200 {
            let v = exp_neg_s(i * S / 7);
            // Non-increasing everywhere; strictly decreasing while above quantization noise.
            assert!(v >= 0 && v <= prev && (v < prev || v < 1_000), "exp_neg_s not decreasing at {i}/7");
            prev = v;
        }
        // Monotone across the integer/fraction split (repeated e^-1 vs Taylor part).
        for n in 1..40i128 {
            for d in [1i128, 1_000, 1_000_000] {
                assert!(exp_neg_s(n * S - d) >= exp_neg_s(n * S), "jump at {n}");
                assert!(exp_neg_s(n * S) >= exp_neg_s(n * S + d), "jump at {n}");
            }
        }
    }

    #[test]
    fn norm_cdf_known_values() {
        // (z * 1e6, Phi(z) * 1e6 rounded); target |err| <= 2.
        let t: &[(i64, i64)] = &[
            (0, 500_000),
            (100_000, 539_828),
            (500_000, 691_462),
            (1_000_000, 841_345),
            (1_644_854, 950_000),
            (1_959_964, 975_000),
            (2_000_000, 977_250),
            (2_326_348, 990_000),
            (3_000_000, 998_650),
            (4_000_000, 999_968),
            (5_000_000, 1_000_000),
            (-1_000_000, 158_655),
            (-1_959_964, 25_000),
            (-3_000_000, 1_350),
        ];
        for &(z, want) in t {
            let got = norm_cdf_1e6(z) as i64;
            assert!((got - want).abs() <= 2, "Phi({z}) = {got}, want {want}");
        }
    }

    #[test]
    fn norm_cdf_shape() {
        assert_eq!(norm_cdf_1e6(0), 500_000);
        assert_eq!(norm_cdf_1e6(i64::MAX), 1_000_000);
        assert_eq!(norm_cdf_1e6(i64::MIN), 0);
        assert_eq!(norm_cdf_1e6(8_000_000), 1_000_000);
        assert_eq!(norm_cdf_1e6(-8_000_000), 0);
        assert_eq!(norm_cdf_1e6(-7_999_999), 0);
        let mut prev = 0u64;
        let mut z: i64 = -9_000_000;
        while z <= 9_000_000 {
            let p = norm_cdf_1e6(z);
            assert!(p <= 1_000_000);
            assert!(p >= prev, "not monotone at {z}");
            if z != 0 {
                assert_eq!(p + norm_cdf_1e6(-z), 1_000_000, "symmetry at {z}");
            }
            prev = p;
            z += 1_237;
        }
    }

    // ------------------------------------------------------------------ pm-AMM

    #[test]
    fn local_isqrt_matches_fixed() {
        use crate::math::fixed::isqrt_u128;
        for x in 0u128..50_000 {
            assert_eq!(isqrt(x), isqrt_u128(x));
        }
        let mut r = Rng(31);
        for _ in 0..20_000 {
            let x = r.u128() >> (r.next() % 128);
            assert_eq!(isqrt(x), isqrt_u128(x), "{x}");
        }
        assert_eq!(isqrt(u128::MAX), isqrt_u128(u128::MAX));
    }

    #[test]
    fn wide_mul_div() {
        assert_eq!(mul_div_floor_wide(1, 1, 0), None);
        assert_eq!(mul_div_floor_wide(7, 3, 2), Some(10));
        assert_eq!(mul_div_floor_wide(u128::MAX, u128::MAX, u128::MAX), Some(u128::MAX));
        assert_eq!(mul_div_floor_wide(u128::MAX, u128::MAX, u128::MAX - 1), None);
        assert_eq!(mul_div_floor_wide(u128::MAX, 2, 2), Some(u128::MAX));
        assert_eq!(mul_div_floor_wide(1u128 << 100, 1u128 << 100, 1u128 << 80), Some(1u128 << 120));
        assert_eq!(mul_div_floor_wide(u128::MAX, 1_000_000_000_000, 1), None);
        // Check q*d <= a*b < (q+1)*d with a 256-bit reconstruction.
        fn mul(a: u128, b: u128) -> (u128, u128) {
            const M: u128 = u64::MAX as u128;
            let (a0, a1, b0, b1) = (a & M, a >> 64, b & M, b >> 64);
            let (p00, p01, p10, p11) = (a0 * b0, a0 * b1, a1 * b0, a1 * b1);
            let mid = (p00 >> 64) + (p01 & M) + (p10 & M);
            (p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64), (p00 & M) | ((mid & M) << 64))
        }
        fn sub(x: (u128, u128), y: (u128, u128)) -> (u128, u128) {
            let (lo, b) = x.1.overflowing_sub(y.1);
            (x.0 - y.0 - b as u128, lo)
        }
        let mut r = Rng(37);
        let mut hits = 0;
        for _ in 0..20_000 {
            let a = r.u128() >> (r.next() % 64);
            let b = r.u128() >> (r.next() % 64);
            let d = (r.u128() >> (r.next() % 128)).max(1);
            let n = mul(a, b);
            match mul_div_floor_wide(a, b, d) {
                Some(q) => {
                    hits += 1;
                    let qd = mul(q, d);
                    assert!(qd <= n);
                    let rem = sub(n, qd);
                    assert!(rem.0 == 0 && rem.1 < d, "{a} {b} {d}");
                }
                None => assert!(n.0 >= d, "None but quotient fits: {a} {b} {d}"),
            }
        }
        assert!(hits > 1_000);
    }

    #[test]
    fn pm_probability_edges() {
        let one = 1u128 << 48;
        assert_eq!(pm_yes_probability_1e6(0, 1, 1, 10, 0), None);
        assert_eq!(pm_yes_probability_1e6(one, 1, 1, 10, 10), None);
        assert_eq!(pm_yes_probability_1e6(one, 1, 1, 9, 10), None);
        assert_eq!(pm_yes_probability_1e6(one, 5 * one, 5 * one, 100, 0), Some(500_000));
        // Huge imbalance clamps to the pm-AMM bounds.
        assert_eq!(pm_yes_probability_1e6(1, 0, u128::MAX, 100, 0), Some(PM_PROB_MAX));
        assert_eq!(pm_yes_probability_1e6(1, u128::MAX, 0, 100, 0), Some(PM_PROB_MIN));
        // Extreme dt: (MAX - MIN) * 1e12 still fits u128.
        assert!(pm_yes_probability_1e6(one, one, one, i64::MAX, i64::MIN).is_some());
        // Denominator overflow -> None (TS mirror returns null too).
        assert_eq!(pm_yes_probability_1e6(u128::MAX, 1, 2, 100, 0), None);
        // z = (no - yes) / (L * sqrt(dt)) = 1  ->  Phi(1)
        let l = 10 * one;
        let p = pm_yes_probability_1e6(l, 0, 10 * one * 10, 100, 0).unwrap(); // sqrt(100) = 10
        assert!((p as i64 - 841_345).abs() <= 2);
        let q = pm_yes_probability_1e6(l, 10 * one * 10, 0, 100, 0).unwrap();
        assert_eq!(p + q, 1_000_000);
        // More YES reserve => lower YES probability (monotone in reserve_no - reserve_yes).
        let mut prev = 0;
        for k in 0..200u128 {
            let p = pm_yes_probability_1e6(l, 1_000 * one, k * 10 * one, 3_600, 0).unwrap();
            assert!(p >= prev && (PM_PROB_MIN..=PM_PROB_MAX).contains(&p));
            prev = p;
        }
    }

    #[test]
    fn i80f48_conversion() {
        let one = 1u128 << 48;
        assert_eq!(i80f48_to_prob_1e6(0), Some(0));
        assert_eq!(i80f48_to_prob_1e6(one), Some(1_000_000));
        assert_eq!(i80f48_to_prob_1e6(one + 1), None);
        assert_eq!(i80f48_to_prob_1e6(u128::MAX), None);
        assert_eq!(i80f48_to_prob_1e6(one / 2), Some(500_000));
        assert_eq!(i80f48_to_prob_1e6(one - 1), Some(999_999)); // floor
        assert_eq!(i80f48_to_prob_1e6(1), Some(0));
    }
}
