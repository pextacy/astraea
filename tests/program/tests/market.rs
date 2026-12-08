//! init_market access control, mock oracle, positions, oracle hygiene, liquidation without ADL.

use astraea_program_tests::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

const P100: u64 = 100 * E6;

#[test]
fn init_market_sets_defaults_and_rejects_non_upgrade_authority() {
    let mut env = Env::new(false);

    // A random signer is not the program's upgrade authority.
    let squatter = env.trader(0);
    let market = market_pda("SOL-PERP");
    let ix = env.init_market_ix(&squatter.kp.pubkey(), "SOL-PERP", AdlRule::Queue, mock_oracle_pda(&market));
    let res = env.send(&[ix], &[&squatter.kp]);
    assert_custom_err(&res, err::UNAUTHORIZED);

    // Mock oracle account must be the market's MockOracle PDA.
    let ix = env.init_market_ix(&env.admin.pubkey(), "SOL-PERP", AdlRule::Queue, Keypair::new().pubkey());
    let admin = env.admin.insecure_clone();
    assert_custom_err(&env.send(&[ix], &[&admin]), err::ORACLE_MISMATCH);

    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let mk = env.market(&m);
    assert_eq!(mk.authority, env.admin.pubkey());
    assert_eq!(mk.symbol, "SOL-PERP");
    assert_eq!(mk.collateral_mint, env.mint);
    assert_eq!(mk.vault, m.vault);
    assert_eq!(mk.insurance_fund, m.insurance);
    assert_eq!(mk.oracle, m.oracle);
    assert_eq!(mk.oracle_mode, 1);
    assert_eq!(mk.pm_pool, m.pm_pool);
    assert_eq!((mk.im_bps, mk.mm_base_bps, mk.taker_fee_bps, mk.fee_ins_bps), (1_000, 500, 5, 2_000));
    assert_eq!(mk.adl_rule, AdlRule::Queue as u8);
    assert_eq!(mk.adl_count, 0);
    assert!(!mk.adl_in_progress);
    assert_eq!(mk.position_count, 0);

    // Vault and pm_pool are token accounts of the collateral mint.
    assert_eq!(env.token_balance(&m.vault), 0);
    assert_eq!(env.token_balance(&m.pm_pool), 0);

    // Same symbol twice: PDA already in use.
    let ix = env.init_market_ix(&env.admin.pubkey(), "SOL-PERP", AdlRule::Queue, m.oracle);
    assert!(env.send(&[ix], &[&admin]).is_err());
}

#[test]
fn mock_price_only_by_authority() {
    let mut env = Env::new(false);
    let m = env.create_market("BTC-PERP", AdlRule::ProRataRisk, P100);
    let eve = env.trader(0);
    let ix = env.set_price_ix(&eve.kp.pubkey(), &m, 1, 0);
    assert_custom_err(&env.send(&[ix], &[&eve.kp]), err::UNAUTHORIZED);
    env.set_price(&m, 90 * E6, 0);
}

#[test]
fn open_position_fee_routing_and_initial_margin() {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let alice = env.trader(10_000 * E6);

    // 10 base at 100 = 1000 notional: IM 100, fee ceil(1000 * 5 / 1e4) = 0.5.
    // 100.4 deposit leaves 99.9 after the fee < IM.
    assert_custom_err(&env.open_position(&m, &alice, Side::Long, 10 * E6, 100_400_000), err::INSUFFICIENT_MARGIN);
    // The failed transaction moved nothing.
    assert_eq!(env.token_balance(&alice.usdc), 10_000 * E6);

    assert_ok(env.open_position(&m, &alice, Side::Long, 10 * E6, 100_500_000));
    let p = env.position(&m, &alice.kp.pubkey());
    assert_eq!((p.side, p.size, p.entry_price, p.margin), (0, 10 * E6, P100, 100 * E6));
    let ins = env.insurance(&m);
    // 20% of the 0.5 fee.
    assert_eq!(ins.balance, 100_000);
    assert_eq!(ins.total_fees_in, 100_000);
    let mk = env.market(&m);
    assert_eq!(mk.open_interest_long, 10 * E6);
    assert_eq!(mk.position_count, 1);
    assert_eq!(mk.total_margin, 100 * E6);
    assert_eq!(env.token_balance(&m.vault), 100_500_000);

    // Not flat any more.
    assert!(env.open_position(&m, &alice, Side::Long, E6, 0).is_err());
}

#[test]
fn oracle_staleness_and_confidence_are_rejected() {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let alice = env.trader(10_000 * E6);
    let bob = env.trader(10_000 * E6);

    // publish_ts + 30 >= now is fresh (boundary inclusive).
    env.advance(MAX_PRICE_AGE);
    assert_ok(env.open_position(&m, &alice, Side::Long, E6, 20 * E6));

    // One more second: stale.
    env.advance(1);
    assert_custom_err(&env.open_position(&m, &bob, Side::Long, E6, 20 * E6), err::STALE_PRICE);

    // Crash the price far below alice's bankruptcy, then let it go stale: liquidation must refuse
    // the stale price even though the position is deeply underwater at that price.
    env.set_price(&m, 50 * E6, 0);
    env.advance(MAX_PRICE_AGE + 1);
    let liq = env.trader(0);
    assert_custom_err(&env.liquidate(&liq.kp, &m, &alice.kp.pubkey()), err::STALE_PRICE);
    assert_eq!(env.position(&m, &alice.kp.pubkey()).size, E6, "never liquidate on a stale price");

    // Confidence wider than 50 bps of price is rejected; exactly 50 bps is accepted.
    env.set_price(&m, P100, P100 * 50 / 10_000 + 1);
    assert_custom_err(&env.open_position(&m, &bob, Side::Long, E6, 20 * E6), err::CONFIDENCE_TOO_WIDE);
    assert_custom_err(&env.liquidate(&liq.kp, &m, &alice.kp.pubkey()), err::CONFIDENCE_TOO_WIDE);
    env.set_price(&m, P100, P100 * 50 / 10_000);
    assert_ok(env.open_position(&m, &bob, Side::Long, E6, 20 * E6));

    // Wrong oracle account (another market's mock) is rejected by the address constraint.
    let m2 = env.create_market("ETH-PERP", AdlRule::Queue, P100);
    let carol = env.trader(10_000 * E6);
    let mut ix = env.open_position_ix(&m, &carol, Side::Long, E6, 20 * E6);
    ix.accounts[6].pubkey = m2.oracle;
    assert!(env.send(&[ix], &[&carol.kp]).is_err());
}

#[test]
fn liquidation_covered_by_insurance_does_not_trigger_adl() {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let alice = env.trader(10_000 * E6);
    let donor = env.trader(10_000 * E6);
    let liq = env.trader(0);

    // Long 10 base, margin 100 (after 0.5 fee).
    assert_ok(env.open_position(&m, &alice, Side::Long, 10 * E6, 100_500_000));
    assert_ok(env.top_up_insurance(&m, &donor, 1_000 * E6));
    let ins0 = env.insurance(&m);
    assert_eq!(ins0.balance, 1_000 * E6 + 100_000);

    // Healthy at 100: not liquidatable.
    assert_custom_err(&env.liquidate(&liq.kp, &m, &alice.kp.pubkey()), err::NOT_LIQUIDATABLE);

    // At 95.5: equity = 100 - 45 = 55, maintenance = ceil(955 * 5%) = 47.75 -> healthy.
    env.set_price(&m, 95_500_000, 0);
    assert_custom_err(&env.liquidate(&liq.kp, &m, &alice.kp.pubkey()), err::NOT_LIQUIDATABLE);

    // At 94: equity = 40 < maintenance 47 -> liquidated; positive equity goes to insurance.
    env.set_price(&m, 94 * E6, 0);
    assert_ok(env.liquidate(&liq.kp, &m, &alice.kp.pubkey()));
    let ins1 = env.insurance(&m);
    assert_eq!(ins1.balance, ins0.balance + 40 * E6);
    assert_eq!(ins1.total_liquidation_in, 40 * E6);
    let p = env.position(&m, &alice.kp.pubkey());
    assert_eq!((p.size, p.margin), (0, 0));
    assert_eq!(p.realized_pnl, -60 * E6 as i64);
    let mk = env.market(&m);
    assert_eq!(mk.position_count, 0);
    assert_eq!(mk.open_interest_long, 0);
    assert_eq!(mk.adl_count, 0);
    assert!(!mk.adl_in_progress);

    // Bankrupt but fully covered by insurance: bob long 10 at 94, crash to 80.
    let bob = env.trader(10_000 * E6);
    assert_ok(env.open_position(&m, &bob, Side::Long, 10 * E6, 94_470_000));
    let bob_margin = env.position(&m, &bob.kp.pubkey()).margin;
    assert_eq!(bob_margin, 94 * E6);
    env.set_price(&m, 80 * E6, 0);
    let before = env.insurance(&m).balance;
    assert_ok(env.liquidate(&liq.kp, &m, &bob.kp.pubkey()));
    // equity = 94 - 140 = -46 -> paid by insurance.
    let ins2 = env.insurance(&m);
    assert_eq!(ins2.balance, before - 46 * E6);
    assert_eq!(ins2.total_paid_out, 46 * E6);
    let mk = env.market(&m);
    assert_eq!(mk.adl_count, 0, "insurance covered the deficit: no ADL event");
    assert!(!mk.adl_in_progress);
    assert_eq!(mk.next_adl_event_id, 0);
    assert!(env.svm.get_account(&adl_cursor_pda(&m.market, 0)).is_none());

    // Flat position cannot be liquidated again.
    assert!(env.liquidate(&liq.kp, &m, &bob.kp.pubkey()).is_err());
}

/// Regression: no open-and-close round trip at one oracle price. Closing needs a price published
/// after the position's last trade; margin moves do not reset that clock.
#[test]
fn close_requires_a_price_newer_than_the_last_trade() {
    let mut env = Env::new(false);
    let m = env.create_market("SOL-PERP", AdlRule::Queue, P100);
    let t = env.trader(10_000 * E6);
    env.set_price(&m, P100, 0);
    assert_ok(env.open_position(&m, &t, Side::Long, E6, 50 * E6));
    // Same price the position was opened at: rejected, even after time passes.
    env.advance(3);
    assert_custom_err(&env.close_position(&m, &t), err::PRICE_NOT_NEWER_THAN_TRADE);
    // A price published after the open is accepted (same level: the vault has no counterparty
    // margin to pay a profit in this one-trader market).
    env.set_price(&m, P100, 0);
    assert_ok(env.close_position(&m, &t));
    assert_eq!(env.position(&m, &t.kp.pubkey()).size, 0);
}

