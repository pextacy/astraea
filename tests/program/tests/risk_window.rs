//! ADL-risk windows against the real pm-AMM binary (read-only devnet dump loaded into litesvm):
//! open (initialize_market + seed deposit_liquidity CPIs), TWAP sampling guards, resolution
//! derived from the on-chain ADL trigger time (resolve_market CPI), window cycling.

use astraea_program_tests::*;
use solana_signer::Signer;

const P100: u64 = 100 * E6;

fn setup(rule: AdlRule) -> (Env, MarketHandle, Trader) {
    let mut env = Env::new(true);
    let m = env.create_market("SOL-PERP", rule, P100);
    let keeper = env.trader(1_000 * E6);
    // pm_authority pays pm-AMM rent up front (refunded by the caller in the same instruction).
    env.svm.airdrop(&pm_authority_pda(), 10 * 1_000_000_000).unwrap();
    assert_ok(env.fund_pm_pool(&m, &keeper, RISK_WINDOW_SEED_USDC));
    (env, m, keeper)
}

/// Long bankrupt beyond insurance with one profitable short: opens an ADL event now.
fn trigger_adl(env: &mut Env, m: &MarketHandle) -> i64 {
    let price = env.market(m).last_price.max(P100);
    env.set_price(m, price, 0);
    let short = env.trader(100_000 * E6);
    assert_ok(env.open_position(m, &short, Side::Short, 5 * E6, 60 * E6));
    let long = env.trader(100_000 * E6);
    let notional = 20 * price / E6 * E6; // 20 base
    assert_ok(env.open_position(m, &long, Side::Long, 20 * E6, notional / 10 + notional / 1_000 + E6));
    env.set_price(m, price * 8 / 10, 0);
    let liq = env.trader(0);
    let before = env.market(m).adl_count;
    let ts = env.now();
    assert_ok(env.liquidate(&liq.kp, m, &long.kp.pubkey()));
    assert_eq!(env.market(m).adl_count, before + 1, "ADL event opened");
    ts
}

#[test]
fn open_sample_resolve_no_adl() {
    let (mut env, m, keeper) = setup(AdlRule::Queue);
    let auth_before = env.svm.get_balance(&pm_authority_pda()).unwrap();
    let keeper_kp = keeper.kp.insecure_clone();

    // Resolving / sampling with no window: the market has none.
    assert_eq!(env.market(&m).current_window_id, 0);

    let t0 = env.now();
    let pm_id: u64 = 0xA57_0001;
    assert_ok(env.open_risk_window(&keeper_kp, &m, pm_id));

    let win = env.window(&m, 1);
    assert_eq!(win.market, m.market);
    assert_eq!(win.window_id, 1);
    assert_eq!(win.start_ts, t0);
    assert_eq!(win.end_ts, t0 + RISK_WINDOW_SECS);
    assert_eq!(win.adl_count_at_start, 0);
    assert_eq!(win.pm_market_id, pm_id);
    assert_eq!(win.pm_market, pm_pdas(pm_id).market);
    assert!(!win.resolved);
    assert_eq!(win.seed_liquidity, RISK_WINDOW_SEED_USDC);
    assert_eq!(win.oracle_mode, 1, "mock-oracle window is recorded as such");
    let mk = env.market(&m);
    assert_eq!(mk.current_window_id, 1);
    assert_eq!(mk.current_risk_window, window_pda(&m.market, 1));
    assert_eq!(mk.window_first_adl_ts, 0);
    // Seed liquidity left the protocol pool into pm-AMM.
    assert_eq!(env.token_balance(&m.pm_pool), 0);
    assert_eq!(env.token_balance(&pm_pdas(pm_id).vault), RISK_WINDOW_SEED_USDC);
    // pm-AMM market: authority is our PDA, end matches, liquidity seeded.
    let pm = decode_pm_market(&env.account(&win.pm_market).data);
    assert_eq!(env.account(&win.pm_market).owner, PM_AMM_ID);
    assert_eq!(pm.authority, pm_authority_pda());
    assert_eq!(pm.end_ts, win.end_ts);
    assert!(pm.l_zero > 0, "deposit_liquidity calibrated L_0");
    assert!(!pm.resolved);
    // Caller reimbursed every lamport pm_authority spent.
    assert_eq!(env.svm.get_balance(&pm_authority_pda()).unwrap(), auth_before);

    // Cannot open the next window while this one runs; cannot resolve early.
    let id2: u64 = 0xA57_0002;
    assert_custom_err(&env.open_risk_window(&keeper_kp, &m, id2), err::RISK_WINDOW_STILL_OPEN);
    assert_custom_err(&env.resolve_risk_window(&keeper_kp, &m, 1), err::RISK_WINDOW_NOT_ENDED);

    // TWAP: the pm-AMM market was touched in this second -> manipulable, rejected.
    assert_custom_err(&env.sample_twap(&keeper_kp, &m), err::TWAP_SAMPLE_MANIPULABLE);
    env.advance(1);
    assert_ok(env.sample_twap(&keeper_kp, &m));
    let win = env.window(&m, 1);
    assert_eq!(win.sample_count, 1);
    assert_eq!(win.last_sample_ts, env.now());
    let prob = win.samples[0].1;
    // Initial YES price 2% (200 bps); allow the pm-AMM approximation / time decay a small band.
    assert!((15_000..=25_000).contains(&prob), "implied prob {prob} ~ 2%");
    env.advance(1);
    assert_custom_err(&env.sample_twap(&keeper_kp, &m), err::SAMPLE_TOO_SOON);
    env.advance(60);
    assert_ok(env.sample_twap(&keeper_kp, &m));
    assert_eq!(env.window(&m, 1).sample_count, 2);

    // End of window, no ADL -> NO.
    env.set_time(t0 + RISK_WINDOW_SECS);
    assert_ok(env.resolve_risk_window(&keeper_kp, &m, 1));
    let win = env.window(&m, 1);
    assert!(win.resolved);
    assert!(!win.outcome_yes);
    assert_eq!(win.adl_event_ts, 0);
    assert_eq!(win.resolved_ts, env.now());
    let pm = decode_pm_market(&env.account(&win.pm_market).data);
    assert!(pm.resolved);
    assert_eq!(pm.winning_side, 2, "pm-AMM: 2 = No");
    assert_custom_err(&env.resolve_risk_window(&keeper_kp, &m, 1), err::RISK_WINDOW_RESOLVED);
    assert_custom_err(&env.sample_twap(&keeper_kp, &m), err::RISK_WINDOW_RESOLVED);

    // Reusing a pm-AMM market id is rejected cleanly.
    assert_custom_err(&env.open_risk_window(&keeper_kp, &m, pm_id), err::PM_MARKET_MISMATCH);

    // Next window: pool is empty now -> opens unseeded, never bricks.
    assert_ok(env.open_risk_window(&keeper_kp, &m, id2));
    let w2 = env.window(&m, 2);
    assert_eq!(w2.window_id, 2);
    assert_eq!(w2.seed_liquidity, 0);
    assert_eq!(w2.start_ts, env.now());
    assert_eq!(env.market(&m).current_window_id, 2);
}

#[test]
fn adl_inside_window_resolves_yes() {
    let (mut env, m, keeper) = setup(AdlRule::ProRataRisk);
    let k = keeper.kp.insecure_clone();
    let t0 = env.now();
    assert_ok(env.open_risk_window(&k, &m, 0xB0B_0001));
    let count0 = env.market(&m).adl_count;
    assert_eq!(env.window(&m, 1).adl_count_at_start, count0);

    env.advance(3_600);
    let adl_ts = trigger_adl(&mut env, &m);
    assert_eq!(env.market(&m).window_first_adl_ts, adl_ts);

    // The event is NOT stepped before resolution: the trigger time alone decides the outcome.
    assert!(env.market(&m).adl_in_progress);
    env.set_time(t0 + RISK_WINDOW_SECS + 5);
    assert_ok(env.resolve_risk_window(&k, &m, 1));
    let win = env.window(&m, 1);
    assert!(win.outcome_yes);
    assert_eq!(win.adl_event_ts, adl_ts);
    let pm = decode_pm_market(&env.account(&win.pm_market).data);
    assert!(pm.resolved);
    assert_eq!(pm.winning_side, 1, "pm-AMM: 1 = Yes");

    // A new window resets the trigger time and snapshots adl_count.
    env.svm.airdrop(&pm_authority_pda(), 1_000_000_000).unwrap();
    assert_ok(env.open_risk_window(&k, &m, 0xB0B_0002));
    assert_eq!(env.market(&m).window_first_adl_ts, 0);
    assert_eq!(env.window(&m, 2).adl_count_at_start, count0 + 1);
}

#[test]
fn adl_after_window_end_does_not_count() {
    let (mut env, m, keeper) = setup(AdlRule::Queue);
    let k = keeper.kp.insecure_clone();
    let t0 = env.now();
    assert_ok(env.open_risk_window(&k, &m, 0xC0C_0001));

    // Trigger exactly at end_ts (window is [start, end)), before anyone resolves.
    env.set_time(t0 + RISK_WINDOW_SECS);
    let adl_ts = trigger_adl(&mut env, &m);
    assert_eq!(adl_ts, t0 + RISK_WINDOW_SECS);
    env.advance(100);
    assert_ok(env.resolve_risk_window(&k, &m, 1));
    let win = env.window(&m, 1);
    assert!(!win.outcome_yes, "ADL at/after end_ts never counts for this window");
    assert_eq!(win.adl_event_ts, 0);
    assert_eq!(decode_pm_market(&env.account(&win.pm_market).data).winning_side, 2);
}
