/**
 * Mint test USDC to a wallet (creates its associated token account if needed).
 * The amount is in whole USDC (decimals allowed, e.g. 250.5) and is converted exactly to 1e6 units.
 *
 * Usage: pnpm faucet --keypair <path> [--to <pubkey>] [--amount <usdc>] [--mint <pubkey>]
 *   --keypair  mint authority of the test USDC mint (pays the fees and ATA rent)
 *   --to       recipient wallet (default: the --keypair wallet)
 *   --amount   test USDC to mint (default 1000; capped at 10,000,000 per call)
 *   --mint     override config "testUsdcMint"
 *   --allow-off-curve  allow a PDA recipient
 * Refuses to run against mainnet-beta.
 */
import { PublicKey } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import { connection, parseCommonArgs } from "./lib/common.js";
import {
  USDC_DECIMALS,
  assertNotMainnet,
  explorerTx,
  formatUsdc,
  parsePubkey,
  parseUsdc,
  sendIxs,
  testUsdcMint,
} from "./lib.js";

/** Per-call cap (10M test USDC, 1e6 units) to catch typos such as an amount already in raw units. */
const MAX_PER_CALL = 10_000_000n * 1_000_000n;

async function main(): Promise<void> {
  const { values, config, rpcUrl, payer } = parseCommonArgs(process.argv.slice(2), {
    to: { type: "string" },
    amount: { type: "string", default: "1000" },
    mint: { type: "string" },
    "allow-off-curve": { type: "boolean", default: false },
  });
  const amount = parseUsdc(String(values.amount), "--amount");
  if (amount === 0n) throw new Error("--amount must be > 0");
  if (amount > MAX_PER_CALL) throw new Error(`--amount above per-call cap of ${formatUsdc(MAX_PER_CALL)} USDC`);

  const to = typeof values.to === "string" ? parsePubkey(values.to, "--to") : payer.publicKey;
  const allowOffCurve = values["allow-off-curve"] === true;
  if (!allowOffCurve && !PublicKey.isOnCurve(to.toBytes())) {
    throw new Error(`--to ${to.toBase58()} is off-curve (a PDA); pass --allow-off-curve if intended`);
  }

  const mintKey = testUsdcMint(config, values.mint);
  const conn = connection(rpcUrl);
  await assertNotMainnet(conn);

  const mint = await getMint(conn, mintKey, "confirmed").catch(() => {
    throw new Error(`test USDC mint ${mintKey.toBase58()} not found on this cluster; run create-usdc first`);
  });
  if (mint.decimals !== USDC_DECIMALS) throw new Error(`mint has ${mint.decimals} decimals, expected ${USDC_DECIMALS}`);
  if (!mint.mintAuthority?.equals(payer.publicKey)) {
    throw new Error(
      `--keypair ${payer.publicKey.toBase58()} is not the mint authority (${mint.mintAuthority?.toBase58() ?? "none"})`,
    );
  }

  const dest = getAssociatedTokenAddressSync(mintKey, to, allowOffCurve);
  const sig = await sendIxs(
    conn,
    payer,
    [
      createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, dest, to, mintKey),
      createMintToInstruction(mintKey, dest, payer.publicKey, amount),
    ],
    { label: "faucet" },
  );
  const acct = await getAccount(conn, dest, "confirmed");
  console.log(`minted ${formatUsdc(amount)} test USDC to ${to.toBase58()}`);
  console.log(`  token account: ${dest.toBase58()}  balance: ${formatUsdc(acct.amount)} USDC`);
  console.log(`  tx: ${explorerTx(sig, config, rpcUrl)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
