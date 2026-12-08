//! Mock-oracle crash -> bankrupt liquidation -> insurance shortfall -> ADL event, driven by
//! batched `adl_step` calls under both rules (QUEUE and PRO_RATA_RISK). Takes are checked
//! against an independent re-implementation of the documented allocation (lib.rs `ref_*`).

use astraea_program_tests::*;
use solana_address::Address;
use solana_signer::Signer;

const P100: u64 = 100 * E6;
const P80: u64 = 80 * E6;

fn ceil_div(a: u128, b: u128) -> u128 {
    a.div_ceil(b)
}

/// Taker fee at default 5 bps: ceil(size * price * 5 / (1e6 * 1e4)).
fn fee(size: u64, price: u64) -> u64 {
    ceil_div(size as u128 * price as u128 * 5, 10_000_000_000) as u64
}

/// Initial margin at 10%: ceil(size * price * 1000 / 1e10).
fn im(size: u64, price: u64) -> u64 {
    ceil_div(size as u128 * price as u128 * 1_000, 10_000_000_000) as u64
}

struct Cascade {
    env: Env,
    m: MarketHandle,
    long: Trader,
    shorts: Vec<Trader>,
    liq: Trader,
    /// Expected ADL shortfall (deficit beyond the insurance balance).
    shortfall: u64,
    liq_ts: i64,
}

/// `n_shorts` shorts of `short_size` at 100 (margin IM + 7*i USDC so scores differ), one long of
/// `long_size` at 100 with ~1 USDC above IM, then the mock price crashes to 80 and the long is
/// liquidated with a deficit the insurance fund cannot cover.
fn cascade(rule: AdlRule, n_shorts: usize, short_size: u64, long_size: u64) -> Cascade {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", rule, P100);
    let mut shorts = Vec::new();
    for i in 0..n_shorts {
        let t = env.trader(100_000 * E6);
        let dep = im(short_size, P100) + fee(short_size, P100) + 7 * E6 * i as u64;
        assert_ok(env.open_position(&m, &t, Side::Short, short_size, dep));
        shorts.push(t);
    }
    let long = env.trader(100_000 * E6);
    let dep = im(long_size, P100) + fee(long_size, P100) + E6;
    assert_ok(env.open_position(&m, &long, Side::Long, long_size, dep));
    let liq = env.trader(0);

    let lp = env.position(&m, &long.kp.pubkey());
    let ins = env.insurance(&m).balance;

    // Crash.
    env.advance(5);
    env.set_price(&m, P80, 0);
    let mk0 = env.market(&m);
    assert_eq!(mk0.adl_count, 0);
    let liq_ts = env.now();
    assert_ok(env.liquidate(&liq.kp, &m, &long.kp.pubkey()));

    // Expected shortfall: equity at the crash price including the funding accrued until the
    // liquidation (liquidate accrues the market index first, then settles the position).
    let fi = env.market(&m).funding_index;
    let equity = lp.margin as i128 + ref_pnl(0, lp.size, lp.entry_price, P80) - ref_funding_owed(0, lp.size, lp.last_funding_index, fi);
    assert!(equity < 0, "scenario must bankrupt the long");
    let deficit = (-equity) as u64;
    assert!(deficit > ins, "scenario must exceed the insurance fund");
    let shortfall = deficit - ins;
    Cascade { env, m, long, shorts, liq, shortfall, liq_ts }
}

impl Cascade {
    fn short_keys_sorted(&self) -> Vec<Address> {
        let mut k: Vec<Address> = self.shorts.iter().map(|t| position_pda(&self.m.market, &t.kp.pubkey())).collect();
        sort_keys(&mut k);
        k
    }

    fn ref_cands(&self) -> Vec<RefCand> {
        let fi = self.env.market(&self.m).funding_index;
        self.shorts
            .iter()
            .filter_map(|t| {
                let key = position_pda(&self.m.market, &t.kp.pubkey());
                let p = decode_position(&self.env.account(&key).data);
                ref_candidate(key, &p, P80, fi)
            })
            .collect()
    }

    fn taken_by(&self) -> Vec<(Address, u64)> {
        self.shorts
            .iter()
            .map(|t| {
                let key = position_pda(&self.m.market, &t.kp.pubkey());
                (key, decode_position(&self.env.account(&key).data).adl_taken_total)
            })
            .collect()
    }

    fn adl_step(&mut self, keys: &[Address]) -> TxResult {
        let caller = self.liq.kp.insecure_clone();
        self.env.adl_step(&caller, &self.m, 0, keys)
    }
}

/// Liquidation state right after the crash: ADL event opened, counted and timestamped.
fn assert_event_opened(c: &Cascade, rule: AdlRule) {
    let mk = c.env.market(&c.m);
    assert_eq!(mk.adl_count, 1, "liquidate opening an ADL event increments adl_count");
    assert_eq!(mk.next_adl_event_id, 1);
    assert!(mk.adl_in_progress);
    assert_eq!(mk.active_adl_cursor, adl_cursor_pda(&c.m.market, 0));
    assert_eq!(mk.window_first_adl_ts, c.liq_ts);
    let ins = c.env.insurance(&c.m);
    assert_eq!(ins.balance, 0, "insurance fully used before ADL");
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.market, c.m.market);
    assert_eq!(cur.event_id, 0);
    assert_eq!(cur.rule, rule as u8);
    assert_eq!(cur.bankrupt_position, position_pda(&c.m.market, &c.long.kp.pubkey()));
    assert_eq!(cur.bankrupt_side, Side::Long as u8);
    assert_eq!(cur.mark_price, P80);
    assert_eq!(cur.shortfall_total, c.shortfall);
    assert_eq!(cur.shortfall_remaining, c.shortfall);
    assert!(!cur.done);
}

/// Final conservation checks of a completed event.
fn assert_event_done(c: &Cascade, oi_short_before: u64) {
    let cur = c.env.cursor(&c.m, 0);
    assert!(cur.done);
    assert_eq!(cur.shortfall_remaining, 0);
    assert_eq!(cur.total_taken + cur.socialized, c.shortfall, "taken + socialized == shortfall");
    let mk = c.env.market(&c.m);
    assert!(!mk.adl_in_progress);
    assert_eq!(mk.active_adl_cursor, Address::default());
    assert_eq!(mk.total_adl_taken, cur.total_taken);
    assert_eq!(mk.total_socialized_loss, cur.socialized);
    assert_eq!(mk.adl_count, 1, "adl_step never changes adl_count");

    let taken: u64 = c.taken_by().iter().map(|x| x.1).sum();
    assert_eq!(taken, cur.total_taken);
    // Size reductions all came out of short open interest.
    let sizes: u64 = c.shorts.iter().map(|t| c.env.position(&c.m, &t.kp.pubkey()).size).sum();
    assert_eq!(mk.open_interest_short, sizes);
    assert!(mk.open_interest_short <= oi_short_before);
}

// ------------------------------------------------------------------------------- QUEUE batched

#[test]
fn queue_batched_two_pass_matches_reference() {
    // 10 candidates > ADL_BATCH: snapshot in 2 steps, apply in 2 steps.
    let mut c = cascade(AdlRule::Queue, 10, 5 * E6, 100 * E6);
    assert_event_opened(&c, AdlRule::Queue);
    let oi0 = c.env.market(&c.m).open_interest_short;
    let refc = c.ref_cands();
    assert_eq!(refc.len(), 10);
    let total_pnl: u64 = refc.iter().map(|x| x.pnl).sum();
    assert!(total_pnl >= c.shortfall, "fully coverable");

    // Trading, liquidation and deposits into open positions are frozen during the event.
    let newbie = c.env.trader(1_000 * E6);
    assert_custom_err(&c.env.open_position(&c.m, &newbie, Side::Long, E6, 20 * E6), err::ADL_IN_PROGRESS);
    let liq = c.liq.kp.insecure_clone();
    let s0 = c.shorts[0].kp.pubkey();
    assert_custom_err(&c.env.liquidate(&liq, &c.m, &s0), err::ADL_IN_PROGRESS);

    let keys = c.short_keys_sorted();

    // Batch bound and snapshot ordering.
    assert_custom_err(&c.adl_step(&keys[..9]), err::ADL_BATCH_TOO_LARGE);
    let mut swapped = keys[..8].to_vec();
    swapped.swap(0, 1);
    assert_custom_err(&c.adl_step(&swapped), err::ADL_ORDER_VIOLATION);
    // The bankrupt (long, now flat) position is not a valid candidate.
    let long_pos = position_pda(&c.m.market, &c.long.kp.pubkey());
    assert_custom_err(&c.adl_step(&[long_pos]), err::INVALID_ADL_CANDIDATE);

    // PASS 1 step 1.
    assert_ok(c.adl_step(&keys[..8]));
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.candidate_count, 8);
    assert_eq!(cur.last_score, 8 * 5 * E6 as u128, "running size total of the snapshot");
    assert_eq!(cur.last_key, keys[7]);
    assert_eq!(cur.ranked_until, 0);
    // Re-sending an already scanned key cannot double count: the snapshot restarts from zero.
    assert_ok(c.adl_step(&keys[7..9]));
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!((cur.candidate_count, cur.last_key), (2, keys[8]), "restarted with the two re-sent keys");
    assert_ok(c.adl_step(&keys[..8]));
    assert_eq!(c.env.cursor(&c.m, 0).candidate_count, 8, "restarted again from the first key");

    // PASS 1 step 2 completes the snapshot (size total == short OI). No takes yet.
    assert_ok(c.adl_step(&keys[8..]));
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.last_score, u128::MAX, "snapshot-complete sentinel");
    assert_eq!(cur.candidate_count, 10);
    assert_eq!(cur.total_candidate_pnl, total_pnl);
    assert_eq!(cur.total_weight, refc.iter().map(ref_weight).sum::<u128>());
    assert_eq!(cur.shortfall_remaining, c.shortfall);
    assert_eq!(cur.steps, 4, "includes the two restart calls");

    // On-chain ranking == reference QUEUE order (score desc, key asc), with the same scores.
    let ranking = c.env.ranking(&c.m, 0);
    let expect: Vec<(u128, Address)> = ref_queue_order(&refc).iter().map(|x| (ref_queue_score(x), x.key)).collect();
    assert_eq!(ranking, expect);
    let order: Vec<Address> = ranking.iter().map(|x| x.1).collect();

    // PASS 2 must follow the committed ranking: no skipping the top, no reordering.
    assert_custom_err(&c.adl_step(&order[1..9]), err::ADL_RANKING_MISMATCH);
    let mut reordered = order[..8].to_vec();
    reordered.swap(2, 3);
    assert_custom_err(&c.adl_step(&reordered), err::ADL_RANKING_MISMATCH);

    // PASS 2 step 1: top 8 by rank.
    assert_ok(c.adl_step(&order[..8]));
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.ranked_until, 8);
    assert!(!cur.done);
    assert!(c.env.market(&c.m).adl_in_progress);
    // Starting the second batch at the wrong rank is rejected.
    assert_custom_err(&c.adl_step(&order[9..]), err::ADL_RANKING_MISMATCH);

    // PASS 2 step 2: the rest -> event complete.
    assert_ok(c.adl_step(&order[8..]));
    assert_event_done(&c, oi0);
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.socialized, 0);
    assert_eq!(cur.total_taken, c.shortfall);
    assert_eq!(cur.steps, 6, "2 snapshot + 2 restart + 2 apply");

    // Per-position takes == reference queue allocation.
    let want = ref_queue_takes(&refc, c.shortfall);
    let got = c.taken_by();
    for (k, t) in &want {
        let g = got.iter().find(|x| x.0 == *k).unwrap().1;
        assert_eq!(g, *t, "queue take of {k}");
    }
    // QUEUE semantics: everyone ranked above the marginal candidate gave its full pnl.
    let partial = want.iter().position(|x| x.1 < refc.iter().find(|c| c.key == x.0).unwrap().pnl).unwrap();
    assert_eq!(partial, 9, "nine full takes then one partial");
    for k in &order {
        assert_eq!(decode_position(&c.env.account(k).data).last_adl_event_id, 1);
    }

    // Done cursor rejects further steps; trading resumes.
    assert_custom_err(&c.adl_step(&order[..1]), err::ADL_CURSOR_DONE);
    assert_ok(c.env.open_position(&c.m, &newbie, Side::Long, E6, 20 * E6));
}

// ------------------------------------------------------------------------------- PRO_RATA batched

#[test]
fn pro_rata_batched_sequential_waterfill_matches_reference() {
    let mut c = cascade(AdlRule::ProRataRisk, 10, 5 * E6, 100 * E6);
    assert_event_opened(&c, AdlRule::ProRataRisk);
    let oi0 = c.env.market(&c.m).open_interest_short;
    let refc = c.ref_cands();
    let keys = c.short_keys_sorted();

    assert_ok(c.adl_step(&keys[..8]));
    assert_ok(c.adl_step(&keys[8..]));
    let ranking = c.env.ranking(&c.m, 0);
    // PRO_RATA ranking: key ascending, score = risk weight.
    let mut sorted = refc.clone();
    sorted.sort_by(|a, b| a.key.to_bytes().cmp(&b.key.to_bytes()));
    let expect: Vec<(u128, Address)> = sorted.iter().map(|x| (ref_weight(x), x.key)).collect();
    assert_eq!(ranking, expect);

    // Wrong start is rejected, then apply in two batches.
    assert_custom_err(&c.adl_step(&keys[1..9]), err::ADL_RANKING_MISMATCH);
    assert_ok(c.adl_step(&keys[..8]));
    let mid = c.env.cursor(&c.m, 0);
    assert_eq!(mid.ranked_until, 8);
    // Remaining (unprocessed) totals are decremented in place during PASS 2.
    assert_eq!(mid.total_candidate_pnl, sorted[8..].iter().map(|x| x.pnl).sum::<u64>());
    assert_eq!(mid.total_weight, sorted[8..].iter().map(ref_weight).sum::<u128>());
    assert_ok(c.adl_step(&keys[8..]));
    assert_event_done(&c, oi0);
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.total_taken, c.shortfall);
    assert_eq!(cur.socialized, 0);

    let want = ref_sequential_pro_rata(&refc, c.shortfall);
    let got = c.taken_by();
    let mut nonzero = 0;
    for (k, t) in &want {
        let g = got.iter().find(|x| x.0 == *k).unwrap().1;
        assert_eq!(g, *t, "pro-rata take of {k}");
        let pnl = refc.iter().find(|x| x.key == *k).unwrap().pnl;
        assert!(g <= pnl);
        if g > 0 {
            nonzero += 1;
        }
    }
    assert_eq!(nonzero, 10, "pro-rata spreads the loss over every candidate");
}

// ------------------------------------------------------------------------------- exact mode

#[test]
fn exact_mode_single_call_both_rules() {
    for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
        // 5 candidates (<= ADL_BATCH): snapshot + reference allocator in ONE adl_step.
        let mut c = cascade(rule, 5, 5 * E6, 20 * E6);
        assert_event_opened(&c, rule);
        let oi0 = c.env.market(&c.m).open_interest_short;
        let refc = c.ref_cands();
        let keys = c.short_keys_sorted();
        assert_ok(c.adl_step(&keys));
        assert_event_done(&c, oi0);
        let cur = c.env.cursor(&c.m, 0);
        assert_eq!(cur.steps, 1, "{rule:?}: one call");
        assert_eq!(cur.total_taken, c.shortfall);
        assert_eq!(cur.socialized, 0);
        let got = c.taken_by();
        for (k, g) in &got {
            let pnl = refc.iter().find(|x| x.key == *k).unwrap().pnl;
            assert!(*g <= pnl, "{rule:?}: take <= pnl");
        }
        match rule {
            AdlRule::Queue => {
                for (k, t) in ref_queue_takes(&refc, c.shortfall) {
                    assert_eq!(got.iter().find(|x| x.0 == k).unwrap().1, t, "queue exact take");
                }
            }
            AdlRule::ProRataRisk => {
                // Water-filling: nobody is capped here (each share < pnl), so every take is
                // floor(S * w_i / W) plus at most 1 unit of dust.
                let s = c.shortfall as u128;
                let wsum: u128 = refc.iter().map(ref_weight).sum();
                for x in &refc {
                    let share = (s * ref_weight(x) / wsum) as u64;
                    let g = got.iter().find(|y| y.0 == x.key).unwrap().1;
                    assert!(g == share || g == share + 1, "pro-rata exact share {g} vs {share}");
                }
            }
        }
    }
}

// ------------------------------------------------------------------------------- socialised loss

#[test]
fn insufficient_profitable_pnl_is_socialised_explicitly() {
    for rule in [AdlRule::Queue, AdlRule::ProRataRisk] {
        // 3 shorts with 100 pnl each vs a ~997 shortfall.
        let mut c = cascade(rule, 3, 5 * E6, 100 * E6);
        let oi0 = c.env.market(&c.m).open_interest_short;
        let refc = c.ref_cands();
        let pnl: u64 = refc.iter().map(|x| x.pnl).sum();
        assert!(pnl < c.shortfall);
        let keys = c.short_keys_sorted();
        assert_ok(c.adl_step(&keys));
        assert_event_done(&c, oi0);
        let cur = c.env.cursor(&c.m, 0);
        assert_eq!(cur.total_taken, pnl, "{rule:?}: every candidate gives its full pnl");
        assert_eq!(cur.socialized, c.shortfall - pnl);
        assert_eq!(c.env.market(&c.m).total_socialized_loss, c.shortfall - pnl);
        // Full pnl taken at mark closes the whole position.
        assert_eq!(c.env.market(&c.m).open_interest_short, 0);
        assert_eq!(c.env.market(&c.m).position_count, 0);
    }
}

// ------------------------------------------------------------------------------- snapshot completeness

#[test]
fn snapshot_cannot_skip_unprofitable_candidate_side_positions() {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let mut shorts = Vec::new();
    for i in 0..3 {
        let t = env.trader(100_000 * E6);
        assert_ok(env.open_position(&m, &t, Side::Short, 5 * E6, im(5 * E6, P100) + fee(5 * E6, P100) + E6 * i));
        shorts.push(t);
    }
    let long = env.trader(100_000 * E6);
    assert_ok(env.open_position(&m, &long, Side::Long, 20 * E6, im(20 * E6, P100) + fee(20 * E6, P100) + E6));
    let mut profitable: Vec<Address> = shorts.iter().map(|t| position_pda(&m.market, &t.kp.pubkey())).collect();
    sort_keys(&mut profitable);
    let last = *profitable.last().unwrap();

    // A short opened at 70 is losing at 80: on the candidate side, but not a candidate. Its key
    // is picked above the profitable ones so it can legally come last in the snapshot.
    env.set_price(&m, 70 * E6, 0);
    let loser = loop {
        let t = env.trader(100_000 * E6);
        if position_pda(&m.market, &t.kp.pubkey()).to_bytes() > last.to_bytes() {
            break t;
        }
    };
    assert_ok(env.open_position(&m, &loser, Side::Short, E6, 20 * E6));
    env.set_price(&m, P80, 0);
    let liq = env.trader(0);
    assert_ok(env.liquidate(&liq.kp, &m, &long.kp.pubkey()));
    assert_eq!(env.market(&m).adl_count, 1);

    // Only the profitable ones: size total (15) < short OI (16), snapshot stays open.
    assert_ok(env.adl_step(&liq.kp, &m, 0, &profitable));
    let cur = env.cursor(&m, 0);
    assert_eq!(cur.last_score, 15 * E6 as u128);
    assert_eq!(cur.candidate_count, 3);
    assert_eq!(cur.total_taken, 0, "no takes before the snapshot is complete");
    assert!(env.market(&m).adl_in_progress);
    // An empty batch makes no progress and is rejected.
    assert!(env.adl_step(&liq.kp, &m, 0, &[]).is_err());
    // Going back to or below the last scanned key restarts the snapshot from zero (no double
    // counting, and a skipped position can always be picked up again).
    assert_ok(env.adl_step(&liq.kp, &m, 0, &profitable[..1]));
    let cur = env.cursor(&m, 0);
    assert_eq!((cur.last_score, cur.candidate_count), (5 * E6 as u128, 1), "restarted with one position");
    assert_eq!(env.ranking(&m, 0).len(), 1);
    assert_ok(env.adl_step(&liq.kp, &m, 0, &profitable[1..]));
    assert_eq!(env.cursor(&m, 0).candidate_count, 3);

    // The missing position completes the snapshot; it is scanned but not ranked.
    let loser_key = position_pda(&m.market, &loser.kp.pubkey());
    assert_ok(env.adl_step(&liq.kp, &m, 0, &[loser_key]));
    let cur = env.cursor(&m, 0);
    assert_eq!(cur.last_score, u128::MAX);
    assert_eq!(cur.candidate_count, 3);
    assert_eq!(env.ranking(&m, 0).len(), 3);
    // Snapshot did not start in this call: exact apply follows in one call, in rank order.
    let order: Vec<Address> = env.ranking(&m, 0).iter().map(|x| x.1).collect();
    let mut wrong = order.clone();
    wrong.swap(0, 2);
    assert_custom_err(&env.adl_step(&liq.kp, &m, 0, &wrong), err::ADL_ORDER_VIOLATION);
    // A non-candidate (losing) position is rejected in PASS 2.
    assert_custom_err(&env.adl_step(&liq.kp, &m, 0, &[order[0], order[1], loser_key]), err::INVALID_ADL_CANDIDATE);
    assert_ok(env.adl_step(&liq.kp, &m, 0, &order));
    let cur = env.cursor(&m, 0);
    assert!(cur.done);
    assert_eq!(cur.total_taken, cur.shortfall_total);
    let lp = env.position(&m, &loser.kp.pubkey());
    assert_eq!((lp.size, lp.adl_taken_total, lp.last_adl_event_id), (E6, 0, 0), "non-candidate untouched");
}

/// Regression: a caller that starts the snapshot with the highest key (skipping every other
/// position) must not be able to halt the market. The next correct batch restarts the snapshot.
#[test]
fn skipped_snapshot_cannot_halt_the_market() {
    let mut c = cascade(AdlRule::ProRataRisk, 5, 5 * E6, 20 * E6);
    let keys = c.short_keys_sorted();
    assert_ok(c.adl_step(&keys[keys.len() - 1..]));
    assert!(c.env.cursor(&c.m, 0).last_score > 0, "attacker's batch was scanned");
    // Full sorted set restarts and completes the snapshot, then the event finishes.
    assert_ok(c.adl_step(&keys));
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.candidate_count as usize, keys.len());
    assert!(cur.done, "fresh full snapshot runs the exact allocation in the same call");
    assert_eq!(cur.total_taken + cur.socialized, c.shortfall);
    assert!(!c.env.market(&c.m).adl_in_progress, "market unfrozen");
}

// ------------------------------------------------------------------------------- adl_count across events

#[test]
fn adl_count_increments_once_per_event() {
    let mut c = cascade(AdlRule::Queue, 5, 5 * E6, 20 * E6);
    assert_eq!(c.env.market(&c.m).adl_count, 1);
    let keys = c.short_keys_sorted();
    assert_ok(c.adl_step(&keys));
    assert_eq!(c.env.market(&c.m).adl_count, 1);

    // Second event: a new long at 80 crashes to 60.
    let first_ts = c.env.market(&c.m).window_first_adl_ts;
    let long2 = c.env.trader(100_000 * E6);
    assert_ok(c.env.open_position(&c.m, &long2, Side::Long, 20 * E6, im(20 * E6, P80) + fee(20 * E6, P80) + E6));
    c.env.advance(10);
    c.env.set_price(&c.m, 60 * E6, 0);
    let liq = c.liq.kp.insecure_clone();
    assert_ok(c.env.liquidate(&liq, &c.m, &long2.kp.pubkey()));
    let mk = c.env.market(&c.m);
    assert_eq!(mk.adl_count, 2);
    assert_eq!(mk.next_adl_event_id, 2);
    assert_eq!(mk.active_adl_cursor, adl_cursor_pda(&c.m.market, 1));
    assert_eq!(mk.window_first_adl_ts, first_ts, "first trigger time is kept until a new window opens");
    let cur = c.env.cursor(&c.m, 1);
    assert_eq!(cur.event_id, 1);
    assert_eq!(cur.mark_price, 60 * E6);

    // The finished event-0 cursor cannot be stepped.
    assert_custom_err(&c.adl_step(&keys[..1]), err::ADL_CURSOR_DONE);

    // Event 1: remaining open shorts (some may have been closed by event 0).
    let mut open: Vec<Address> = keys.into_iter().filter(|k| decode_position(&c.env.account(k).data).size > 0).collect();
    sort_keys(&mut open);
    assert_ok(c.env.adl_step(&liq, &c.m, 1, &open));
    let cur = c.env.cursor(&c.m, 1);
    assert!(cur.done);
    assert_eq!(cur.total_taken + cur.socialized, cur.shortfall_total);
    assert_eq!(c.env.market(&c.m).adl_count, 2);
    for k in &open {
        assert_eq!(decode_position(&c.env.account(k).data).last_adl_event_id, 2, "event_id + 1");
    }
}

#[test]
fn queue_batched_stops_when_shortfall_covered() {
    // 10 candidates (batched mode) but the shortfall (~498) is covered inside the first batch.
    let mut c = cascade(AdlRule::Queue, 10, 5 * E6, 50 * E6);
    let oi0 = c.env.market(&c.m).open_interest_short;
    let refc = c.ref_cands();
    let keys = c.short_keys_sorted();
    assert_ok(c.adl_step(&keys[..8]));
    assert_ok(c.adl_step(&keys[8..]));
    let order: Vec<Address> = c.env.ranking(&c.m, 0).iter().map(|x| x.1).collect();
    assert_ok(c.adl_step(&order[..8]));
    assert_event_done(&c, oi0);
    let cur = c.env.cursor(&c.m, 0);
    assert_eq!(cur.total_taken, c.shortfall);
    assert_eq!(cur.ranked_until, 5, "four full takes and one partial, then the event ends");
    let want = ref_queue_takes(&refc, c.shortfall);
    for (k, t) in &want {
        let p = decode_position(&c.env.account(k).data);
        assert_eq!(p.adl_taken_total, *t);
        let rank = order.iter().position(|x| x == k).unwrap();
        assert_eq!(p.last_adl_event_id, if rank < 5 { 1 } else { 0 }, "only processed ranks are marked");
    }
    assert_custom_err(&c.adl_step(&order[5..8]), err::ADL_CURSOR_DONE);
}

/// A socialised remainder is not a hole in the vault: it only appears when the winning side holds
/// less PnL than the bankrupt deficit, so nobody is owed it. Here there is no short at all: the
/// whole shortfall is socialised, and the surviving long can still close and be paid in full.
#[test]
fn socialised_remainder_leaves_the_vault_solvent() {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let size = 10 * E6;
    let bankrupt = env.trader(100_000 * E6);
    assert_ok(env.open_position(&m, &bankrupt, Side::Long, size, im(size, P100) + fee(size, P100) + E6));
    let survivor = env.trader(100_000 * E6);
    assert_ok(env.open_position(&m, &survivor, Side::Long, size, 1_000 * E6));
    let liq = env.trader(0);

    env.advance(5);
    env.set_price(&m, P80, 0);
    assert_ok(env.liquidate(&liq.kp, &m, &bankrupt.kp.pubkey()));
    assert!(env.market(&m).adl_in_progress, "deficit beyond insurance opens an ADL event");
    for _ in 0..4 {
        if !env.market(&m).adl_in_progress {
            break;
        }
        assert_ok(env.adl_step(&liq.kp, &m, 0, &[]));
    }
    let cur = env.cursor(&m, 0);
    assert!(cur.done);
    assert_eq!(cur.total_taken, 0, "no short holds PnL to take");
    assert!(cur.socialized > 0 && cur.socialized == cur.shortfall_total, "the whole shortfall is socialised");

    // The survivor closes at a newer price and receives its whole equity.
    env.advance(2);
    env.set_price(&m, P80, 0);
    let before = env.token_balance(&survivor.usdc);
    assert_ok(env.close_position(&m, &survivor));
    let pos = env.position(&m, &survivor.kp.pubkey());
    assert_eq!(pos.size, 0);
    assert!(env.token_balance(&survivor.usdc) > before, "survivor paid out");
    // Vault still backs the insurance balance: no trader claim was left unfunded.
    assert!(env.token_balance(&m.vault) >= env.insurance(&m).balance);
}
