//! ADL ranking and allocation (PLAN 4.2 - 4.5). TS mirror: packages/core/src/adl.ts.
//! Golden vectors: fixtures/golden/adl.json.
//!
//! Determinism: ties are always broken by pubkey bytes ascending (lexicographic over the 32 bytes),
//! then by input index ascending (only matters if the same key is passed twice).
//! Conservation: `total_taken + socialized == shortfall` and `total_taken <= sum(pnl)` always;
//! `total_taken == min(shortfall, sum(pnl))`, so `total_taken == shortfall` whenever
//! `sum(pnl) >= shortfall`. Every `take_i <= pnl_i`.
//!
//! Bounded work: every function operates on the caller-supplied slice only (the on-chain caller
//! passes at most `ADL_BATCH` candidates per step). Water-filling runs at most `n + 1` rounds.
//!
//! Exactness: all math is integer. Scores and weights are exact floors; if an exact value would
//! exceed `u128::MAX` it saturates to `u128::MAX` (the TS mirror must apply the same
//! `min(x, 2^128 - 1)`). Pro-rata shares `floor(S * w_i / sum(w))` are computed with a 256-bit
//! intermediate so they are exact for any input (no saturation in sums).

use core::cmp::Ordering;

use anchor_lang::prelude::Pubkey;

use crate::state::AdlRule;

/// 1e6 fixed-point scale used for leverage, ratios and weights.
const SCALE: u128 = crate::constants::PRICE_SCALE as u128;

/// One ADL candidate: a profitable position on the side opposite to the bankrupt one, valued at
/// the event's frozen mark price. All amounts quote 1e6.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub key: Pubkey,
    /// Unrealised PnL at mark, must be > 0.
    pub pnl: u64,
    /// Isolated margin.
    pub margin: u64,
    /// Equity (margin + pnl - funding), clamped at >= 0.
    pub equity: u64,
    /// Notional at mark = floor(size * mark / 1e6).
    pub notional: u64,
}

/// Amount taken from one candidate (quote 1e6).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Allocation {
    pub key: Pubkey,
    pub take: u64,
}

/// Allocation result. `allocations` has exactly one entry per input candidate, IN INPUT ORDER
/// (take may be 0).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdlResult {
    pub allocations: Vec<Allocation>,
    pub total_taken: u64,
    /// shortfall - total_taken (> 0 only when sum(pnl) < shortfall).
    pub socialized: u64,
}

/// leverage_1e6 = floor(notional * 1e6 / max(equity, 1)).
pub fn leverage_1e6(c: &Candidate) -> u128 {
    // notional < 2^64, * 1e6 < 2^84: never overflows u128.
    (c.notional as u128) * SCALE / (c.equity.max(1) as u128)
}

/// QUEUE score (PLAN 4.3), exactly:
/// `ratio = floor(pnl * 1e6 / max(margin, 1))`; `score = floor(ratio * leverage_1e6(c) / 1e6)`.
/// Saturates at `u128::MAX`.
pub fn queue_score(c: &Candidate) -> u128 {
    let ratio = (c.pnl as u128) * SCALE / (c.margin.max(1) as u128);
    mul_div_floor_sat(ratio, leverage_1e6(c), U256::from_u128(SCALE))
}

/// PRO_RATA_RISK weight (PLAN 4.4): `w = floor(pnl * leverage_1e6(c) / 1e6)`.
/// Saturates at `u128::MAX`.
pub fn pro_rata_weight(c: &Candidate) -> u128 {
    mul_div_floor_sat(c.pnl as u128, leverage_1e6(c), U256::from_u128(SCALE))
}

/// Compare two keys by bytes ascending (the universal tie-breaker).
pub fn cmp_keys(a: &Pubkey, b: &Pubkey) -> core::cmp::Ordering {
    a.to_bytes().cmp(&b.to_bytes())
}

/// Indices of `cands` in QUEUE rank order: score desc, then key bytes asc (then index asc).
/// Also used by the ledger to display live ranks (rank = position in the returned vector).
pub fn rank_queue(cands: &[Candidate]) -> Vec<usize> {
    let scores: Vec<u128> = cands.iter().map(queue_score).collect();
    rank_by_desc(cands, &scores)
}

/// QUEUE allocation: walk rank order, `t_i = min(pnl_i, remaining)` until remaining == 0.
pub fn allocate_queue(cands: &[Candidate], shortfall: u64) -> AdlResult {
    let mut takes = vec![0u64; cands.len()];
    let mut remaining = shortfall;
    for i in rank_queue(cands) {
        if remaining == 0 {
            break;
        }
        let t = cands[i].pnl.min(remaining);
        takes[i] = t;
        remaining -= t;
    }
    finish(cands, takes, shortfall)
}

/// PRO_RATA_RISK water-filling (PLAN 4.4):
/// 1. S = shortfall. If sum(pnl) <= S: take every pnl, socialise the rest (PLAN 4.5).
/// 2. Phase 1: active set A = all candidates with w = `pro_rata_weight` > 0.
/// 3. Round: t_i = floor(S * w_i / sum_A w_j) for i in A. Every i with t_i >= pnl_i is capped:
///    take_i = pnl_i, removed from A, S -= pnl_i. Repeat while a round caps someone and A is
///    non-empty and S > 0.
/// 4. If A is non-empty when no new caps occur: take_i = t_i for i in A, and the dust
///    D = S - sum_A t_i (< |A|) is distributed +1 at a time to members of A in order
///    weight desc, then key bytes asc (then index asc), cycling, skipping any with
///    take_i == pnl_i, until D == 0.
/// 5. Phase 2: if S > 0 is still left after phase 1 (A emptied by caps, or every w == 0), repeat
///    steps 3-4 over the candidates not yet taken from that have pnl > 0, using w_i = pnl_i
///    (this is the "all w == 0 -> w_i = pnl_i" fallback). Since sum(pnl) > shortfall here,
///    phase 2 always ends with S fully covered.
pub fn allocate_pro_rata(cands: &[Candidate], shortfall: u64) -> AdlResult {
    let n = cands.len();
    let total_pnl: u128 = cands.iter().map(|c| c.pnl as u128).sum();
    if total_pnl <= shortfall as u128 {
        let takes = cands.iter().map(|c| c.pnl).collect();
        return finish(cands, takes, shortfall);
    }

    let mut takes = vec![0u64; n];
    let mut done = vec![false; n];
    let mut s = shortfall;

    // Phase 1: risk weights.
    let weights: Vec<u128> = cands.iter().map(pro_rata_weight).collect();
    let active: Vec<usize> = (0..n).filter(|&i| weights[i] > 0).collect();
    water_fill(cands, &weights, active, &mut s, &mut takes, &mut done);

    // Phase 2: plain pnl weights over whatever is left.
    if s > 0 {
        let pnl_weights: Vec<u128> = cands.iter().map(|c| c.pnl as u128).collect();
        let active: Vec<usize> = (0..n).filter(|&i| !done[i] && cands[i].pnl > 0).collect();
        water_fill(cands, &pnl_weights, active, &mut s, &mut takes, &mut done);
    }

    finish(cands, takes, shortfall)
}

/// Dispatch on rule.
pub fn allocate(rule: AdlRule, cands: &[Candidate], shortfall: u64) -> AdlResult {
    match rule {
        AdlRule::Queue => allocate_queue(cands, shortfall),
        AdlRule::ProRataRisk => allocate_pro_rata(cands, shortfall),
    }
}

/// Base size to close so that realised PnL >= `take` at mark:
/// `min(size, ceil(size * take / pnl))`; 0 if take == 0. Requires pnl > 0 (if pnl == 0 and
/// take > 0, returns `size`, i.e. close everything).
pub fn size_reduction_for_take(size: u64, pnl: u64, take: u64) -> u64 {
    if take == 0 || size == 0 {
        return 0;
    }
    if pnl == 0 {
        return size;
    }
    let num = (size as u128) * (take as u128); // < 2^128
    let d = pnl as u128;
    let q = num / d + u128::from(num % d != 0);
    if q >= size as u128 {
        size
    } else {
        q as u64
    }
}

// ------------------------------------------------------------------------------- internals

/// Build the result in input order. `takes[i] <= pnl_i` and `sum(takes) <= shortfall` hold by
/// construction in both allocators.
fn finish(cands: &[Candidate], takes: Vec<u64>, shortfall: u64) -> AdlResult {
    let total: u128 = takes.iter().map(|&t| t as u128).sum();
    let total_taken = if total > shortfall as u128 { shortfall } else { total as u64 };
    AdlResult {
        allocations: cands
            .iter()
            .zip(takes)
            .map(|(c, take)| Allocation { key: c.key, take })
            .collect(),
        total_taken,
        socialized: shortfall - total_taken,
    }
}

/// Indices sorted by `vals` desc, then key bytes asc, then index asc (a strict total order).
fn rank_by_desc(cands: &[Candidate], vals: &[u128]) -> Vec<usize> {
    let mut idx: Vec<usize> = (0..cands.len()).collect();
    idx.sort_by(|&a, &b| order_desc(cands, vals, a, b));
    idx
}

fn order_desc(cands: &[Candidate], vals: &[u128], a: usize, b: usize) -> Ordering {
    vals[b]
        .cmp(&vals[a])
        .then_with(|| cmp_keys(&cands[a].key, &cands[b].key))
        .then_with(|| a.cmp(&b))
}

/// One water-filling phase over `active` (indices with weight > 0, none `done`).
/// Updates `s`, `takes` and `done`. On return either `s == 0` or `active` was exhausted by caps.
fn water_fill(
    cands: &[Candidate],
    weights: &[u128],
    mut active: Vec<usize>,
    s: &mut u64,
    takes: &mut [u64],
    done: &mut [bool],
) {
    // At most one round per member plus a final non-capping round.
    loop {
        if active.is_empty() || *s == 0 {
            return;
        }
        let mut sum_w = U256::ZERO;
        for &i in &active {
            sum_w = sum_w.add(U256::from_u128(weights[i]));
        }
        // sum_w > 0 because every active weight is > 0.
        let shares: Vec<u64> = active
            .iter()
            .map(|&i| share(*s, weights[i], sum_w))
            .collect();

        let mut capped_any = false;
        let mut keep = Vec::with_capacity(active.len());
        let mut keep_shares = Vec::with_capacity(active.len());
        for (k, &i) in active.iter().enumerate() {
            if shares[k] >= cands[i].pnl {
                capped_any = true;
                takes[i] = cands[i].pnl;
                done[i] = true;
                // sum of capped pnl <= sum of shares <= s, so this never underflows.
                *s -= cands[i].pnl;
            } else {
                keep.push(i);
                keep_shares.push(shares[k]);
            }
        }

        if capped_any {
            active = keep;
            continue;
        }

        // No caps: settle shares and distribute dust deterministically.
        let mut assigned: u64 = 0;
        for (k, &i) in active.iter().enumerate() {
            takes[i] = keep_shares[k];
            assigned += keep_shares[k]; // sum of floors <= s
        }
        let mut dust = *s - assigned;
        let order = {
            let mut o = active.clone();
            o.sort_by(|&a, &b| order_desc(cands, weights, a, b));
            o
        };
        // dust < |A| and every share < pnl, so one pass suffices; the cycle is a safety net
        // bounded by the remaining headroom (sum(pnl - take) over A >= dust).
        while dust > 0 {
            let mut progressed = false;
            for &i in &order {
                if dust == 0 {
                    break;
                }
                if takes[i] < cands[i].pnl {
                    takes[i] += 1;
                    dust -= 1;
                    progressed = true;
                }
            }
            if !progressed {
                break;
            }
        }
        for &i in &active {
            done[i] = true;
        }
        *s = dust; // 0 unless headroom ran out (cannot happen when sum(pnl) > shortfall)
        return;
    }
}

/// floor(s * w / sum_w), with sum_w > 0 and w <= sum_w, so the result is <= s (fits u64).
fn share(s: u64, w: u128, sum_w: U256) -> u64 {
    let q = mul_div_floor_sat(s as u128, w, sum_w);
    if q > s as u128 {
        s
    } else {
        q as u64
    }
}

/// floor(a * b / d) exactly, saturating to u128::MAX if the quotient does not fit. d > 0.
fn mul_div_floor_sat(a: u128, b: u128, d: U256) -> u128 {
    if d.hi == 0 {
        if let Some(p) = a.checked_mul(b) {
            return p / d.lo;
        }
    }
    let q = U256::mul_u128(a, b).div(d);
    if q.hi != 0 {
        u128::MAX
    } else {
        q.lo
    }
}

/// Minimal unsigned 256-bit integer for exact intermediates. Field order (hi, lo) makes the
/// derived ordering numeric.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct U256 {
    hi: u128,
    lo: u128,
}

impl U256 {
    const ZERO: U256 = U256 { hi: 0, lo: 0 };

    fn from_u128(x: u128) -> U256 {
        U256 { hi: 0, lo: x }
    }

    /// Wrapping add (callers never come close to 2^256).
    fn add(self, o: U256) -> U256 {
        let (lo, carry) = self.lo.overflowing_add(o.lo);
        U256 {
            hi: self.hi.wrapping_add(o.hi).wrapping_add(carry as u128),
            lo,
        }
    }

    fn sub(self, o: U256) -> U256 {
        let (lo, borrow) = self.lo.overflowing_sub(o.lo);
        U256 {
            hi: self.hi.wrapping_sub(o.hi).wrapping_sub(borrow as u128),
            lo,
        }
    }

    /// Full 128x128 -> 256 product.
    fn mul_u128(a: u128, b: u128) -> U256 {
        const M: u128 = u64::MAX as u128;
        let (a0, a1) = (a & M, a >> 64);
        let (b0, b1) = (b & M, b >> 64);
        let p00 = a0 * b0;
        let p01 = a0 * b1;
        let p10 = a1 * b0;
        let p11 = a1 * b1;
        let mid = (p00 >> 64) + (p01 & M) + (p10 & M); // < 3 * 2^64
        U256 {
            hi: p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64),
            lo: (p00 & M) | ((mid & M) << 64),
        }
    }

    fn bits(self) -> u32 {
        if self.hi != 0 {
            256 - self.hi.leading_zeros()
        } else {
            128 - self.lo.leading_zeros()
        }
    }

    fn bit(self, i: u32) -> bool {
        if i >= 128 {
            (self.hi >> (i - 128)) & 1 == 1
        } else {
            (self.lo >> i) & 1 == 1
        }
    }

    fn shl1_or(self, b: bool) -> U256 {
        U256 {
            hi: (self.hi << 1) | (self.lo >> 127),
            lo: (self.lo << 1) | (b as u128),
        }
    }

    fn set_bit(&mut self, i: u32) {
        if i >= 128 {
            self.hi |= 1u128 << (i - 128);
        } else {
            self.lo |= 1u128 << i;
        }
    }

    /// Floor division by d > 0 (restoring long division). Only reached when the native path
    /// would overflow; the remainder stays < 2d, which fits because d < 2^255 here.
    fn div(self, d: U256) -> U256 {
        debug_assert!(d != U256::ZERO);
        if d == U256::ZERO {
            return U256 { hi: u128::MAX, lo: u128::MAX };
        }
        if self < d {
            return U256::ZERO;
        }
        if self.hi == 0 && d.hi == 0 {
            return U256::from_u128(self.lo / d.lo);
        }
        let mut q = U256::ZERO;
        let mut r = U256::ZERO;
        let mut i = self.bits();
        while i > 0 {
            i -= 1;
            r = r.shl1_or(self.bit(i));
            if r >= d {
                r = r.sub(d);
                q.set_bit(i);
            }
        }
        q
    }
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
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    fn k(b: u8) -> Pubkey {
        let mut a = [0u8; 32];
        a[0] = b;
        a[31] = b.wrapping_mul(37);
        Pubkey::new_from_array(a)
    }

    fn c(id: u8, pnl: u64, margin: u64, equity: u64, notional: u64) -> Candidate {
        Candidate { key: k(id), pnl, margin, equity, notional }
    }

    fn rand_cands(r: &mut Rng, n: usize) -> Vec<Candidate> {
        // Unique keys (id = index) so permutation invariance is well-defined.
        (0..n)
            .map(|i| {
                let scale = 1u64 << r.below(40);
                let pnl = r.below(scale) + u64::from(r.below(8) != 0); // occasionally 0
                let margin = r.below(scale.max(2));
                let equity = margin + pnl;
                let notional = r.below(scale.saturating_mul(50).max(1));
                c(i as u8, pnl, margin, equity, notional)
            })
            .collect()
    }

    fn check_invariants(cands: &[Candidate], shortfall: u64, res: &AdlResult) {
        assert_eq!(res.allocations.len(), cands.len());
        let total_pnl: u128 = cands.iter().map(|c| c.pnl as u128).sum();
        let mut sum: u128 = 0;
        for (a, c) in res.allocations.iter().zip(cands) {
            assert_eq!(a.key, c.key, "input order preserved");
            assert!(a.take <= c.pnl, "take {} > pnl {}", a.take, c.pnl);
            sum += a.take as u128;
        }
        assert_eq!(sum, res.total_taken as u128);
        assert_eq!(res.total_taken as u128 + res.socialized as u128, shortfall as u128);
        assert_eq!(res.total_taken as u128, total_pnl.min(shortfall as u128));
    }

    // ------------------------------------------------------------------ U256 internals

    #[test]
    fn u256_mul() {
        let p = U256::mul_u128(u128::MAX, u128::MAX); // 2^256 - 2^129 + 1
        assert_eq!(p, U256 { hi: u128::MAX - 1, lo: 1 });
        assert_eq!(U256::mul_u128(0, u128::MAX), U256::ZERO);
        assert_eq!(U256::mul_u128(1u128 << 64, 1u128 << 64), U256 { hi: 1, lo: 0 });
        assert_eq!(U256::mul_u128(u128::MAX, 2), U256 { hi: 1, lo: u128::MAX - 1 });
        let mut r = Rng(1);
        for _ in 0..10_000 {
            let a = r.next() as u128;
            let b = r.next() as u128;
            assert_eq!(U256::mul_u128(a, b), U256::from_u128(a * b));
        }
    }

    #[test]
    fn u256_div() {
        let p = U256::mul_u128(u128::MAX, u128::MAX);
        assert_eq!(p.div(U256::from_u128(u128::MAX)), U256::from_u128(u128::MAX));
        assert_eq!(p.div(U256::from_u128(1)), p);
        assert_eq!(U256::from_u128(5).div(U256::from_u128(7)), U256::ZERO);
        assert_eq!(U256 { hi: 1, lo: 0 }.div(U256::from_u128(2)), U256::from_u128(1u128 << 127));
        let mut r = Rng(2);
        for _ in 0..5_000 {
            let a = ((r.next() as u128) << 64) | r.next() as u128;
            let b = ((r.next() as u128) << 64) | r.next() as u128;
            let d = (((r.next() as u128) << 64) | r.next() as u128) >> r.below(128);
            let d = d.max(1);
            let n = U256::mul_u128(a, b);
            let q = n.div(U256::from_u128(d));
            // q * d <= n < (q + 1) * d  (q fits in 256 bits; check via hi == 0 split)
            if q.hi == 0 {
                let qd = U256::mul_u128(q.lo, d);
                assert!(qd <= n);
                assert!(n.sub(qd) < U256::from_u128(d));
            } else {
                // d small: check (q.hi, q.lo) * d reconstruction limb-wise.
                let lo = U256::mul_u128(q.lo, d);
                let hi = U256::mul_u128(q.hi, d);
                assert_eq!(hi.hi, 0);
                let qd = lo.add(U256 { hi: hi.lo, lo: 0 });
                assert!(qd <= n && n.sub(qd) < U256::from_u128(d));
            }
        }
    }

    #[test]
    fn mul_div_sat() {
        assert_eq!(mul_div_floor_sat(7, 3, U256::from_u128(2)), 10);
        assert_eq!(mul_div_floor_sat(u128::MAX, u128::MAX, U256::from_u128(u128::MAX)), u128::MAX);
        assert_eq!(mul_div_floor_sat(u128::MAX, u128::MAX, U256::from_u128(1)), u128::MAX); // saturates
        assert_eq!(mul_div_floor_sat(u128::MAX, 2, U256::from_u128(2)), u128::MAX); // exact via 256-bit
        assert_eq!(mul_div_floor_sat(u128::MAX, 2, U256::from_u128(4)), u128::MAX / 2);
        assert_eq!(mul_div_floor_sat(u128::MAX, u128::MAX, U256 { hi: 1, lo: 0 }), u128::MAX - 1);
    }

    // ------------------------------------------------------------------ scores

    #[test]
    fn scores_edges() {
        let z = c(1, 0, 0, 0, 0);
        assert_eq!(leverage_1e6(&z), 0);
        assert_eq!(queue_score(&z), 0);
        assert_eq!(pro_rata_weight(&z), 0);
        // equity 0 is treated as 1, margin 0 as 1.
        let x = c(1, 5_000_000, 0, 0, 100_000_000);
        assert_eq!(leverage_1e6(&x), 100_000_000_000_000);
        assert_eq!(queue_score(&x), 5_000_000_000_000 * 100_000_000_000_000 / 1_000_000);
        // Largest inputs: score / weight saturate to u128::MAX (exact value > 2^128).
        let m = c(1, u64::MAX, 0, 0, u64::MAX);
        assert_eq!(leverage_1e6(&m), (u64::MAX as u128) * 1_000_000);
        assert_eq!(queue_score(&m), u128::MAX);
        // pro-rata weight: u64::MAX * u64::MAX * 1e6 / 1e6 fits exactly.
        assert_eq!(pro_rata_weight(&m), (u64::MAX as u128) * (u64::MAX as u128));
        let y = c(1, 10_000_000, 20_000_000, 30_000_000, 300_000_000);
        assert_eq!(leverage_1e6(&y), 10_000_000);
        assert_eq!(queue_score(&y), 500_000 * 10_000_000 / 1_000_000);
        assert_eq!(pro_rata_weight(&y), 10_000_000 * 10_000_000 / 1_000_000);
    }

    #[test]
    fn rank_ties_by_key() {
        let a = c(3, 1, 1, 1, 1);
        let b = c(1, 1, 1, 1, 1);
        let d = c(2, 1, 1, 1, 1);
        assert_eq!(rank_queue(&[a, b, d]), vec![1, 2, 0]);
        // Duplicate key: index ascending.
        assert_eq!(rank_queue(&[a, a]), vec![0, 1]);
        assert_eq!(cmp_keys(&k(1), &k(2)), Ordering::Less);
        assert_eq!(cmp_keys(&k(2), &k(2)), Ordering::Equal);
        // Byte order is lexicographic from byte 0.
        let mut hi_last = [0u8; 32];
        hi_last[31] = 0xff;
        let mut hi_first = [0u8; 32];
        hi_first[0] = 1;
        assert_eq!(
            cmp_keys(&Pubkey::new_from_array(hi_last), &Pubkey::new_from_array(hi_first)),
            Ordering::Less
        );
    }

    #[test]
    fn size_reduction() {
        assert_eq!(size_reduction_for_take(100, 50, 0), 0);
        assert_eq!(size_reduction_for_take(0, 50, 10), 0);
        assert_eq!(size_reduction_for_take(100, 0, 10), 100);
        assert_eq!(size_reduction_for_take(100, 50, 50), 100);
        assert_eq!(size_reduction_for_take(100, 50, 51), 100);
        assert_eq!(size_reduction_for_take(100, 50, 25), 50);
        assert_eq!(size_reduction_for_take(100, 3, 1), 34); // ceil(33.3)
        assert_eq!(size_reduction_for_take(u64::MAX, u64::MAX, u64::MAX - 1), u64::MAX - 1);
        assert_eq!(size_reduction_for_take(u64::MAX, 1, u64::MAX), u64::MAX);
        let mut r = Rng(9);
        for _ in 0..20_000 {
            let size = r.next() >> r.below(64);
            let pnl = (r.next() >> r.below(64)).max(1);
            let take = r.below(pnl) + 1;
            let q = size_reduction_for_take(size, pnl, take);
            assert!(q <= size);
            if q < size {
                // the closed fraction covers the take, and is minimal
                assert!((q as u128) * (pnl as u128) >= (size as u128) * (take as u128));
                assert!(q == 0 || ((q - 1) as u128) * (pnl as u128) < (size as u128) * (take as u128));
            }
        }
    }

    // ------------------------------------------------------------------ allocation

    #[test]
    fn empty_and_zero() {
        for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
            let r = allocate(rule, &[], 100);
            assert_eq!(r, AdlResult { allocations: vec![], total_taken: 0, socialized: 100 });
            let cs = [c(1, 10, 1, 11, 10)];
            let r = allocate(rule, &cs, 0);
            assert_eq!(r.total_taken, 0);
            assert_eq!(r.socialized, 0);
            assert_eq!(r.allocations[0].take, 0);
        }
    }

    #[test]
    fn queue_walks_rank() {
        // Highest score first: b (score high), then a.
        let a = c(1, 10, 100, 110, 100);
        let b = c(2, 10, 1, 11, 1_000);
        let r = allocate_queue(&[a, b], 15);
        assert_eq!(r.allocations[1].take, 10);
        assert_eq!(r.allocations[0].take, 5);
        assert_eq!(r.socialized, 0);
        let r = allocate_queue(&[a, b], 25);
        assert_eq!((r.total_taken, r.socialized), (20, 5));
    }

    #[test]
    fn pro_rata_all_zero_weights_falls_back_to_pnl() {
        // notional 0 => leverage 0 => w = 0 for everyone: phase 2 splits by pnl.
        let cs = [c(1, 30, 1, 31, 0), c(2, 10, 1, 11, 0)];
        let r = allocate_pro_rata(&cs, 20);
        check_invariants(&cs, 20, &r);
        assert_eq!(r.allocations[0].take, 15);
        assert_eq!(r.allocations[1].take, 5);
    }

    #[test]
    fn pro_rata_dust_goes_to_highest_weight_then_key() {
        // Equal weights, shortfall not divisible: dust to the smallest key.
        let cs = [c(5, 100, 100, 200, 200), c(2, 100, 100, 200, 200), c(9, 100, 100, 200, 200)];
        let r = allocate_pro_rata(&cs, 10);
        check_invariants(&cs, 10, &r);
        let t: Vec<u64> = r.allocations.iter().map(|a| a.take).collect();
        assert_eq!(t, vec![3, 4, 3]);
    }

    #[test]
    fn pro_rata_caps_and_redistributes() {
        // One huge weight with tiny pnl gets capped; the rest is redistributed.
        let cs = [c(1, 1, 1, 2, 1_000_000_000), c(2, 1_000, 1_000, 2_000, 2_000), c(3, 1_000, 1_000, 2_000, 2_000)];
        let r = allocate_pro_rata(&cs, 501);
        check_invariants(&cs, 501, &r);
        assert_eq!(r.allocations[0].take, 1);
        assert_eq!(r.allocations[1].take + r.allocations[2].take, 500);
    }

    #[test]
    fn exact_cover_and_socialization() {
        for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
            let cs = [c(1, 7, 1, 8, 7), c(2, 3, 1, 4, 3)];
            let r = allocate(rule, &cs, 10);
            check_invariants(&cs, 10, &r);
            assert_eq!(r.socialized, 0);
            let r = allocate(rule, &cs, u64::MAX);
            check_invariants(&cs, u64::MAX, &r);
            assert_eq!(r.socialized, u64::MAX - 10);
        }
        // Huge pnl values: sum exceeds u64 (u128 sums), shortfall u64::MAX.
        let cs = [c(1, u64::MAX, 1, u64::MAX, u64::MAX), c(2, u64::MAX, 1, u64::MAX, u64::MAX)];
        for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
            let r = allocate(rule, &cs, u64::MAX);
            check_invariants(&cs, u64::MAX, &r);
        }
    }

    #[test]
    fn random_invariants_and_permutation_invariance() {
        let mut r = Rng(0xA57A_EA00);
        for iter in 0..3_000 {
            let n = (r.below(12) + 1) as usize;
            let cands = rand_cands(&mut r, n);
            let total: u64 = cands.iter().map(|c| c.pnl).sum();
            let shortfall = match iter % 4 {
                0 => r.below(total.max(1)),
                1 => total,
                2 => total.saturating_add(r.below(1_000)),
                _ => r.below(total.max(1) / 3 + 1),
            };
            // A fixed permutation (reverse + rotate) of the same set.
            let mut perm: Vec<usize> = (0..n).rev().collect();
            perm.rotate_left(iter % n);
            let pc: Vec<Candidate> = perm.iter().map(|&i| cands[i]).collect();
            for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
                let a = allocate(rule, &cands, shortfall);
                check_invariants(&cands, shortfall, &a);
                let b = allocate(rule, &pc, shortfall);
                check_invariants(&pc, shortfall, &b);
                for (j, &i) in perm.iter().enumerate() {
                    assert_eq!(b.allocations[j], a.allocations[i], "{rule:?} order dependence");
                }
                assert_eq!(allocate(rule, &cands, shortfall), a, "deterministic");
            }
        }
    }
}
