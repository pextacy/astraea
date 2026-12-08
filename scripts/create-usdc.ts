/**
 * Create the Astraea devnet test-USDC mint (6 decimals, mint authority = --keypair, no freeze
 * authority) and write its address to config/devnet.json (key "testUsdcMint").
 *
 * Usage: pnpm create-usdc --keypair <path> [--initial <usdc>] [--force] [--config <path>] [--rpc <url>]
 *   --initial  also mint this many test USDC to the --keypair wallet (default 0)
 *   --force    create a new mint even if config already points at an existing one
 *   --faucet   AFTER the --initial mint, hand the mint authority to the Astraea faucet PDA
 *              ["faucet", mint] so anyone can claim 1,000 test USDC per 12 h with the program's
 *              claim_test_usdc instruction (web /trade "Get test USDC"). Irreversible for this
 *              mint: mint enough --initial first for insurance / pm-pool seeding.
 *
 * Only the public mint address is stored; the mint keypair lives in memory for one transaction and
 * is discarded (the mint authority is the --keypair wallet). Refuses to run against mainnet-beta.
 */
import { Keypair, PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import {
  AuthorityType,
  MINT_SIZE,
  createSetAuthorityInstruction,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getMinimumBalanceForRentExemptMint,
  getMint,
} from "@solana/spl-token";
import { connection, loadAstraeaIdl, parseCommonArgs } from "./lib/common.js";
import {
  TEST_USDC_MINT_KEY,
  USDC_DECIMALS,
  assertNotMainnet,
  ata,
  configPathFrom,
  explorerAddress,
  explorerTx,
  formatUsdc,
  parseUsdc,
  sendIxs,
  setConfigString,
  testUsdcMint,
} from "./lib.js";

/** ["faucet", mint] under the Astraea program id from target/idl/astraea.json. */
export function faucetAuthority(mint: PublicKey): PublicKey {
  const idl = loadAstraeaIdl() as { address?: string };
  if (!idl.address) throw new Error("target/idl/astraea.json has no address; run anchor build");
  return PublicKey.findProgramAddressSync([Buffer.from("faucet"), mint.toBuffer()], new PublicKey(idl.address))[0];
}

async function handOverToFaucet(
  conn: Connection,
  payer: Keypair,
  mint: PublicKey,
  config: Parameters<typeof explorerTx>[1],
  rpcUrl: string,
): Promise<void> {
  const pda = faucetAuthority(mint);
  const sig = await sendIxs(conn, payer, [createSetAuthorityInstruction(mint, payer.publicKey, AuthorityType.MintTokens, pda)], {
    label: "mint authority -> faucet PDA",
  });
  console.log(`mint authority handed to the faucet PDA ${pda.toBase58()}: ${explorerTx(sig, config, rpcUrl)}`);
  console.log("  anyone can now claim 1,000 test USDC per 12 h (claim_test_usdc / web /trade)");
}

async function main(): Promise<void> {
  const { values, config, rpcUrl, payer } = parseCommonArgs(process.argv.slice(2), {
    initial: { type: "string", default: "0" },
    force: { type: "boolean", default: false },
    faucet: { type: "boolean", default: false },
  });
  const initial = parseUsdc(String(values.initial), "--initial");
  const cfgPath = configPathFrom(values);
  const conn = connection(rpcUrl);
  await assertNotMainnet(conn);

  // Reuse an existing, valid mint unless --force.
  if (!values.force && typeof config[TEST_USDC_MINT_KEY] === "string") {
    const existing = testUsdcMint(config);
    const mint = await getMint(conn, existing, "confirmed").catch(() => null);
    if (mint) {
      if (mint.decimals !== USDC_DECIMALS) {
        throw new Error(`config ${TEST_USDC_MINT_KEY} ${existing.toBase58()} has ${mint.decimals} decimals; rerun with --force`);
      }
      const authority = mint.mintAuthority?.toBase58() ?? "none";
      console.log(`test USDC mint already exists: ${existing.toBase58()} (mint authority ${authority})`);
      console.log("pass --force to create a new one");
      if (initial > 0n) {
        if (!mint.mintAuthority?.equals(payer.publicKey)) {
          throw new Error(`--keypair ${payer.publicKey.toBase58()} is not the mint authority; cannot mint --initial`);
        }
        const dest = ata(existing, payer.publicKey);
        const sig = await sendIxs(conn, payer, [
          createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, dest, payer.publicKey, existing),
          createMintToInstruction(existing, dest, payer.publicKey, initial),
        ], { label: "mint initial" });
        console.log(`minted ${formatUsdc(initial)} test USDC to ${dest.toBase58()}: ${explorerTx(sig, config, rpcUrl)}`);
      }
      if (values.faucet) {
        if (mint.mintAuthority?.equals(faucetAuthority(existing))) console.log("mint authority is already the faucet PDA");
        else if (!mint.mintAuthority?.equals(payer.publicKey)) throw new Error("--keypair is not the mint authority; cannot enable the faucet");
        else await handOverToFaucet(conn, payer, existing, config, rpcUrl);
      }
      return;
    }
    console.log(`config ${TEST_USDC_MINT_KEY} ${existing.toBase58()} not found on this cluster; creating a new mint`);
  }

  const balance = await conn.getBalance(payer.publicKey, "confirmed");
  const rent = await getMinimumBalanceForRentExemptMint(conn);
  if (balance < rent + 10_000) {
    throw new Error(`wallet ${payer.publicKey.toBase58()} has ${balance} lamports; airdrop devnet SOL first (solana airdrop 1)`);
  }

  const mintKp = Keypair.generate(); // ephemeral; never persisted
  const ixs = [
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: mintKp.publicKey,
      space: MINT_SIZE,
      lamports: rent,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(mintKp.publicKey, USDC_DECIMALS, payer.publicKey, null),
  ];
  if (initial > 0n) {
    const dest = ata(mintKp.publicKey, payer.publicKey);
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, dest, payer.publicKey, mintKp.publicKey),
      createMintToInstruction(mintKp.publicKey, dest, payer.publicKey, initial),
    );
  }
  const sig = await sendIxs(conn, payer, ixs, { signers: [mintKp], label: "create mint" });

  setConfigString(cfgPath, TEST_USDC_MINT_KEY, mintKp.publicKey.toBase58());

  console.log(`created test USDC mint ${mintKp.publicKey.toBase58()} (${USDC_DECIMALS} decimals)`);
  console.log(`  mint authority: ${payer.publicKey.toBase58()}  freeze authority: none`);
  console.log(`  tx: ${explorerTx(sig, config, rpcUrl)}`);
  console.log(`  mint: ${explorerAddress(mintKp.publicKey, config, rpcUrl)}`);
  if (initial > 0n) console.log(`  minted ${formatUsdc(initial)} test USDC to the wallet ATA`);
  console.log(`  saved "${TEST_USDC_MINT_KEY}" to ${cfgPath}`);
  if (values.faucet) await handOverToFaucet(conn, payer, mintKp.publicKey, config, rpcUrl);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
