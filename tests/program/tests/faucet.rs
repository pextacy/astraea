//! Devnet test-USDC faucet: claim_test_usdc mints 1,000 test USDC per wallet every 12 h, only for a
//! mint whose authority is the ["faucet", mint] PDA.

use astraea_program_tests::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

const CLAIM: u64 = 1_000 * E6;
const COOLDOWN: i64 = 43_200;

#[test]
fn faucet_requires_pda_mint_authority() {
    let mut env = Env::new(false);
    let user = Keypair::new();
    env.svm.airdrop(&user.pubkey(), 1_000_000_000).unwrap();
    // Mint authority is still the ephemeral test key: the PDA cannot mint.
    let ix = env.claim_test_usdc_ix(&user.pubkey());
    assert_custom_err(&env.send(&[ix], &[&user]), err::UNAUTHORIZED);
}

#[test]
fn faucet_mints_once_per_cooldown_and_creates_ata() {
    let mut env = Env::new(false);
    let pda = faucet_authority_pda(&env.mint);
    env.set_mint_authority(&pda);
    let user = Keypair::new();
    env.svm.airdrop(&user.pubkey(), 1_000_000_000).unwrap();
    let dest = ata(&user.pubkey(), &env.mint);

    let ix = env.claim_test_usdc_ix(&user.pubkey());
    assert_ok(env.send(&[ix], &[&user]));
    assert_eq!(env.token_balance(&dest), CLAIM);

    // Second claim inside the cooldown is rejected.
    env.advance(COOLDOWN - 1);
    let ix = env.claim_test_usdc_ix(&user.pubkey());
    assert_custom_err(&env.send(&[ix], &[&user]), err::FAUCET_COOLDOWN);
    assert_eq!(env.token_balance(&dest), CLAIM);

    // After the cooldown it works again.
    env.advance(1);
    let ix = env.claim_test_usdc_ix(&user.pubkey());
    assert_ok(env.send(&[ix], &[&user]));
    assert_eq!(env.token_balance(&dest), 2 * CLAIM);

    // Claim record: claimer, mint, counters (disc 8 | claimer 32 | mint 32 | bump 1 | ts 8 | claims 4 | total 8).
    let d = env.account(&faucet_claim_pda(&env.mint, &user.pubkey())).data;
    assert_eq!(&d[0..8], &account_discriminator("FaucetClaim"));
    assert_eq!(&d[8..40], user.pubkey().as_ref());
    assert_eq!(&d[40..72], env.mint.as_ref());
    assert_eq!(i64::from_le_bytes(d[73..81].try_into().unwrap()), env.now());
    assert_eq!(u32::from_le_bytes(d[81..85].try_into().unwrap()), 2);
    assert_eq!(u64::from_le_bytes(d[85..93].try_into().unwrap()), 2 * CLAIM);

    // Another wallet has its own cooldown.
    let other = Keypair::new();
    env.svm.airdrop(&other.pubkey(), 1_000_000_000).unwrap();
    let ix = env.claim_test_usdc_ix(&other.pubkey());
    assert_ok(env.send(&[ix], &[&other]));
    assert_eq!(env.token_balance(&ata(&other.pubkey(), &env.mint)), CLAIM);
}

#[test]
fn faucet_rejects_spoofed_claim_record() {
    let mut env = Env::new(false);
    let pda = faucet_authority_pda(&env.mint);
    env.set_mint_authority(&pda);
    let a = Keypair::new();
    let b = Keypair::new();
    env.svm.airdrop(&a.pubkey(), 1_000_000_000).unwrap();
    env.svm.airdrop(&b.pubkey(), 1_000_000_000).unwrap();
    let ix = env.claim_test_usdc_ix(&a.pubkey());
    assert_ok(env.send(&[ix], &[&a]));
    // b passes a's claim record to dodge its own cooldown later: seeds constraint rejects it.
    let mut ix = env.claim_test_usdc_ix(&b.pubkey());
    ix.accounts[3].pubkey = faucet_claim_pda(&env.mint, &a.pubkey());
    assert_custom_err(&env.send(&[ix], &[&b]), err::ANCHOR_CONSTRAINT_SEEDS);
}
