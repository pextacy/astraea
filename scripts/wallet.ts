/**
 * Read-only wallet view: SOL balance, test-USDC ATA balance, Astraea faucet claim record
 * (claims, total claimed, next claim time; cooldown 43,200 s) and every Astraea Position account of
 * the owner across markets (side, size, entry, margin, realised PnL, ADL taken).
 * Sends nothing. With --keypair only the PUBLIC key is derived; the secret is never printed or
 * stored.
 *
 * Usage: pnpm wallet (--owner <pubkey> | --keypair <path>) [--mint <pubkey>] [--json] [--config <path>] [--rpc <url>]
 *   --mint  test USDC mint (default config "testUsdcMint")
 * Exit code 0 = read ok (also when the program is not deployed: SOL/USDC still shown),
 * 1 = bad arguments or RPC/decode failure.
 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { loadConfig } from "./lib/common.js";
import { encodeBase58, programIdFrom } from "./status.js";
import { fetchMarkets } from "./lib/markets.js";
import { DISC, decodePosition } from "../apps/keeper/src/liquidator.js";
import { FAUCET_COOLDOWN_SECS, chainNow, publicKeyFromKeypairFile, decodeFaucetClaim, faucetClaimPda, fmt, requireProgram, runCli, toJson, utc } from "./lib/accounts.js";
// Free public RPC: batch reads into getMultipleAccounts and retry 429 quietly (shared with web + keeper).
import { CONNECTION_CONFIG as RPC_CONFIG } from "../apps/web/src/lib/rpcBatch.js";

function parseKey(s: string, label: string): PublicKey {
  try {
    return new PublicKey(s);
  } catch {
    throw new Error(`${label}: "${s}" is not a valid base58 public key`);
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      owner: { type: "string" },
      keypair: { type: "string" },
      mint: { type: "string" },
      json: { type: "boolean", default: false },
      config: { type: "string" },
      rpc: { type: "string" },
    },
    allowPositionals: false,
  });
  if (!!values.owner === !!values.keypair) throw new Error("pass exactly one of --owner <pubkey> or --keypair <path>");
  let owner: PublicKey;
  if (values.owner) owner = parseKey(values.owner, "--owner");
  else owner = publicKeyFromKeypairFile(values.keypair!);
  const config = loadConfig(values.config ? resolve(values.config) : undefined);
  const connection = new Connection(values.rpc ?? config.rpcUrl, RPC_CONFIG);
  const programId = programIdFrom(config);
  const mintStr = values.mint ?? (typeof config.testUsdcMint === "string" ? config.testUsdcMint : undefined);
  const mint = mintStr ? parseKey(mintStr, "--mint / config testUsdcMint") : null;
  const notes: string[] = [];

  const now = await chainNow(connection);
  const lamports = BigInt(await connection.getBalance(owner, "confirmed"));

  // ---- test USDC
  let usdc: { ata: string; exists: boolean; amount1e6: string | null } | null = null;
  if (mint) {
    const ata = getAssociatedTokenAddressSync(mint, owner, true);
    // Only "account does not exist" means no ATA; any other RPC failure (timeout, 429) must surface
    // instead of being reported as an empty wallet.
    const ataInfo = await connection.getAccountInfo(ata, "confirmed");
    const bal = ataInfo ? await connection.getTokenAccountBalance(ata, "confirmed") : null;
    usdc = { ata: ata.toBase58(), exists: bal !== null, amount1e6: bal ? bal.value.amount : null };
  } else notes.push('no test USDC mint configured (config "testUsdcMint" or --mint): USDC balance and faucet record skipped');

  // ---- program-dependent reads
  let deployed = true;
  try {
    await requireProgram(connection, programId);
  } catch (e) {
    deployed = false;
    notes.push((e as Error).message);
  }

  let faucet: null | { address: string; exists: boolean; claims: number; totalClaimed1e6: string; lastClaimTs: string; nextClaimTs: string; canClaimNow: boolean } = null;
  const positions: Array<Record<string, unknown>> = [];
  if (deployed) {
    if (mint) {
      const addr = faucetClaimPda(programId, mint, owner);
      const ai = await connection.getAccountInfo(addr, "confirmed");
      if (ai) {
        const f = decodeFaucetClaim(ai.data);
        const next = f.lastClaimTs + FAUCET_COOLDOWN_SECS;
        faucet = { address: addr.toBase58(), exists: true, claims: f.claims, totalClaimed1e6: f.totalClaimed.toString(), lastClaimTs: f.lastClaimTs.toString(), nextClaimTs: next.toString(), canClaimNow: now >= next };
      } else {
        faucet = { address: addr.toBase58(), exists: false, claims: 0, totalClaimed1e6: "0", lastClaimTs: "0", nextClaimTs: "0", canClaimNow: true };
      }
    }
    const markets = await fetchMarkets(connection, programId, []);
    const symbolOf = new Map(markets.map((x) => [x.address.toBase58(), x.m.symbol]));
    const accts = await connection.getProgramAccounts(programId, {
      commitment: "confirmed",
      filters: [{ memcmp: { offset: 0, bytes: encodeBase58(DISC.position) } }, { memcmp: { offset: 40, bytes: owner.toBase58() } }],
    });
    for (const { pubkey, account } of accts) {
      const p = decodePosition(pubkey, account.data);
      positions.push({
        market: symbolOf.get(p.market.toBase58()) ?? p.market.toBase58(),
        address: pubkey.toBase58(),
        side: p.size > 0n ? p.side : "FLAT",
        size1e6: p.size.toString(),
        entryPrice1e6: p.entryPrice.toString(),
        margin1e6: p.margin.toString(),
        realizedPnl1e6: p.realizedPnl.toString(),
        adlTakenTotal1e6: p.adlTakenTotal.toString(),
        openTs: p.openTs.toString(),
        lastUpdateTs: p.lastUpdateTs.toString(),
      });
    }
    positions.sort((a, b) => String(a.market).localeCompare(String(b.market)));
  }

  if (values.json) {
    console.log(toJson({ owner: owner.toBase58(), chainTs: now, solLamports: lamports, programId: programId.toBase58(), programDeployed: deployed, testUsdcMint: mint?.toBase58() ?? null, usdc, faucet, positions, notes }));
    return 0;
  }
  console.log(`wallet   ${owner.toBase58()}`);
  console.log(`SOL      ${fmt(lamports, 4, 1_000_000_000n)}`);
  if (usdc) console.log(`USDC     ${usdc.exists ? `${fmt(BigInt(usdc.amount1e6!))} (ATA ${usdc.ata})` : `no token account (ATA ${usdc.ata} not created)`}`);
  if (faucet) {
    if (!faucet.exists) console.log("faucet   never claimed (claim available now)");
    else
      console.log(
        `faucet   ${faucet.claims} claim(s), ${fmt(BigInt(faucet.totalClaimed1e6))} USDC total; last ${utc(BigInt(faucet.lastClaimTs))}; ` +
          `next ${faucet.canClaimNow ? "available now" : utc(BigInt(faucet.nextClaimTs))}`,
      );
  }
  if (deployed) {
    console.log(`positions (${positions.length})`);
    if (positions.length === 0) console.log("  none");
    const u = (v: unknown, d = 2) => fmt(BigInt(String(v)), d);
    for (const p of positions) {
      console.log(
        `  ${String(p.market).padEnd(10)} ${String(p.side).padEnd(5)} size ${u(p.size1e6, 4).padStart(12)} @ ${u(p.entryPrice1e6, 4).padStart(10)}  margin ${u(p.margin1e6).padStart(10)}  ` +
          `realised ${u(p.realizedPnl1e6).padStart(10)}  adl taken ${u(p.adlTakenTotal1e6)}  ${p.address}`,
      );
    }
  }
  for (const n of notes) console.log(`note: ${n}`);
  return 0;
}

runCli("wallet", main);
