/**
 * Devnet smoke test for a deployed Astraea (run AFTER deploy + create-usdc + init-markets).
 *
 * Default mode is read-only (no transactions, no SOL spent):
 *   1. cluster is not mainnet-beta; RPC reachable
 *   2. Astraea program account is executable and upgradeable; prints the upgrade authority
 *   3. pm-AMM program, Pyth receiver and Metaplex token-metadata programs are executable
 *   4. config "testUsdcMint" exists, is an SPL mint with 6 decimals; mint authority = faucet PDA (WARN if not)
 *   5. per --market: Market PDA decodes, collateral mint matches config, oracle account exists
 *      (Pyth: owned by the receiver, PriceUpdateV2 discriminator, publish age reported),
 *      insurance fund / vault / pm_pool exist, current RiskWindow decodes and its pm-AMM market
 *      account exists and is owned by the pm-AMM program
 *   6. pm_authority PDA SOL balance (it pays rent for each window's pm-AMM accounts)
 *
 * With --tx it also sends two tiny transactions from --keypair: deposit_collateral then
 * withdraw_collateral of --amount test USDC (default 1) on the first --market. The wallet needs
 * that much test USDC in its ATA (pnpm faucet --keypair <path>). A withdraw rejected because of a
 * stale oracle is reported as a warning (run the keeper first to post a fresh Pyth update).
 *
 * Usage: pnpm tsx scripts/smoke-devnet.ts --keypair <path> [--market SOL-PERP[,BTC-PERP]]
 *          [--config config/devnet.json] [--rpc <url>] [--tx] [--amount <usdc>]
 *
 * No env files: the wallet is read from --keypair at runtime and never printed or stored.
 * Exit code 0 = all checks passed, 1 = at least one FAIL.
 */
import { PublicKey, type Connection } from "@solana/web3.js";
import { getAccount, getMint } from "@solana/spl-token";
import { connection as makeConnection, parseCommonArgs } from "./lib/common.js";
import {
  BPF_LOADER_UPGRADEABLE_ID,
  TOKEN_METADATA_PROGRAM_ID,
  USDC_DECIMALS,
  assertNotMainnet,
  astraeaPdas,
  astraeaProgram,
  ata,
  fetchAstraeaMarket,
  formatSol,
  formatUsdc,
  method,
  parseUsdc,
  programDataAddress,
  sendIxs,
  testUsdcMint,
  toBN,
} from "./lib.js";

const MAINNET_HINT = /mainnet/i;
const PRICE_UPDATE_V2_DISCRIMINATOR = Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]);
/** PriceUpdateV2: disc(8) write_authority(32) verification_level(1 or 2) feed_id(32) price(8) conf(8) expo(4) publish_time(8). */
function pythPublishTime(data: Buffer): bigint | null {
  if (data.length < 8 + 32 + 1 + 32 + 8 + 8 + 4 + 8) return null;
  if (!data.subarray(0, 8).equals(PRICE_UPDATE_V2_DISCRIMINATOR)) return null;
  // VerificationLevel: 0 = Partial { num_signatures: u8 } (2 bytes), 1 = Full (1 byte).
  const vlen = data.readUInt8(40) === 0 ? 2 : 1;
  const off = 40 + vlen + 32 + 8 + 8 + 4;
  if (data.length < off + 8) return null;
  return data.readBigInt64LE(off);
}

type Status = "PASS" | "WARN" | "FAIL";
const results: Array<{ status: Status; name: string; detail: string }> = [];
function report(status: Status, name: string, detail = ""): void {
  results.push({ status, name, detail });
  console.log(`[${status}] ${name}${detail ? ` - ${detail}` : ""}`);
}

async function checkExecutable(conn: Connection, id: PublicKey, label: string): Promise<boolean> {
  const info = await conn.getAccountInfo(id, "confirmed");
  if (!info) {
    report("FAIL", `${label} program exists`, `${id.toBase58()} not found`);
    return false;
  }
  if (!info.executable) {
    report("FAIL", `${label} program executable`, id.toBase58());
    return false;
  }
  report("PASS", `${label} program executable`, `${id.toBase58()} (owner ${info.owner.toBase58()})`);
  return true;
}

async function main(): Promise<number> {
  const { values, config, rpcUrl, payer } = parseCommonArgs(process.argv.slice(2), {
    market: { type: "string" },
    tx: { type: "boolean" },
    amount: { type: "string" },
  });
  if (MAINNET_HINT.test(rpcUrl)) throw new Error(`refusing mainnet RPC ${rpcUrl}`);
  const symbols = String(values.market ?? "SOL-PERP")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const conn = makeConnection(rpcUrl);

  console.log(`Astraea devnet smoke test  rpc=${rpcUrl}  wallet=${payer.publicKey.toBase58()}  mode=${values.tx ? "tx" : "read-only"}`);

  // 1. cluster
  const genesis = await assertNotMainnet(conn);
  report("PASS", "cluster is not mainnet-beta", `genesis ${genesis}`);
  const bal = BigInt(await conn.getBalance(payer.publicKey, "confirmed"));
  report(bal > 0n ? "PASS" : "WARN", "wallet SOL balance", `${formatSol(bal)} SOL`);

  // 2. Astraea program
  const program = astraeaProgram(conn, payer);
  const programId = program.programId;
  if (await checkExecutable(conn, programId, "Astraea")) {
    const pd = await conn.getAccountInfo(programDataAddress(programId), "confirmed");
    if (pd && pd.owner.equals(BPF_LOADER_UPGRADEABLE_ID) && pd.data.length >= 45 && pd.data.readUInt32LE(0) === 3) {
      const auth = pd.data.readUInt8(12) === 1 ? new PublicKey(pd.data.subarray(13, 45)).toBase58() : "none (immutable)";
      report("PASS", "Astraea upgradeable ProgramData", `upgrade authority ${auth}, ${pd.data.length - 45} program bytes`);
    } else {
      report("FAIL", "Astraea upgradeable ProgramData", "missing; init_market is admin-only and needs it");
    }
  }

  // 3. dependencies
  await checkExecutable(conn, new PublicKey(config.pmAmmProgramId), "pm-AMM");
  await checkExecutable(conn, TOKEN_METADATA_PROGRAM_ID, "Metaplex token-metadata");
  const pyth = (config.pyth ?? {}) as { receiverProgramId?: string };
  const receiverId = pyth.receiverProgramId ? new PublicKey(pyth.receiverProgramId) : null;
  if (receiverId) await checkExecutable(conn, receiverId, "Pyth receiver");

  // 4. test USDC mint
  let mint: PublicKey | null = null;
  try {
    mint = testUsdcMint(config);
    const m = await getMint(conn, mint, "confirmed");
    report(m.decimals === USDC_DECIMALS ? "PASS" : "FAIL", "test USDC mint", `${mint.toBase58()} decimals=${m.decimals} supply=${formatUsdc(m.supply)}`);
    const faucetPda = PublicKey.findProgramAddressSync([Buffer.from("faucet"), mint.toBuffer()], programId)[0];
    report(
      m.mintAuthority?.equals(faucetPda) ? "PASS" : "WARN",
      "self-serve faucet",
      m.mintAuthority?.equals(faucetPda)
        ? `mint authority is the faucet PDA ${faucetPda.toBase58()} (claim_test_usdc enabled)`
        : `mint authority ${m.mintAuthority?.toBase58() ?? "none"}; run create-usdc --faucet so traders can self-serve`,
    );
  } catch (e) {
    report("FAIL", "test USDC mint", (e as Error).message);
  }

  // 5. markets
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  for (const symbol of symbols) {
    const pdas = astraeaPdas(programId, symbol);
    let market;
    try {
      market = await fetchAstraeaMarket(program, pdas.market);
    } catch (e) {
      report("FAIL", `${symbol} market decodes`, (e as Error).message);
      continue;
    }
    if (!market) {
      report("FAIL", `${symbol} market exists`, `${pdas.market.toBase58()} not found; run init-markets`);
      continue;
    }
    report("PASS", `${symbol} market`, `${pdas.market.toBase58()} rule=${market.adlRule} oracle=${market.oracleMode} window=${market.currentWindowId}`);
    if (mint) {
      report(market.collateralMint.equals(mint) ? "PASS" : "FAIL", `${symbol} collateral mint matches config`, market.collateralMint.toBase58());
    }

    const oracleInfo = await conn.getAccountInfo(market.oracle, "confirmed");
    if (!oracleInfo) {
      report("FAIL", `${symbol} oracle account`, `${market.oracle.toBase58()} not found`);
    } else if (market.oracleMode === "Pyth") {
      const ownerOk = receiverId ? oracleInfo.owner.equals(receiverId) : true;
      const pt = pythPublishTime(oracleInfo.data);
      if (!ownerOk || pt === null) {
        report("FAIL", `${symbol} Pyth price account`, `${market.oracle.toBase58()} owner ${oracleInfo.owner.toBase58()} (not a PriceUpdateV2)`);
      } else {
        const age = nowSec - pt;
        const maxAge = BigInt((config.constants as { MAX_PRICE_AGE_SECS?: number } | undefined)?.MAX_PRICE_AGE_SECS ?? 30);
        report(age <= maxAge ? "PASS" : "WARN", `${symbol} Pyth price age`, `${age}s (max ${maxAge}s; keeper posts fresh updates)`);
      }
    } else {
      report(oracleInfo.owner.equals(programId) ? "PASS" : "FAIL", `${symbol} mock oracle`, market.oracle.toBase58());
    }

    for (const [label, addr] of [
      ["insurance fund", pdas.insuranceFund],
      ["vault", pdas.vault],
      ["pm_pool", market.pmPool],
    ] as const) {
      const info = await conn.getAccountInfo(addr, "confirmed");
      report(info ? "PASS" : "FAIL", `${symbol} ${label}`, addr.toBase58());
    }
    try {
      const vault = await getAccount(conn, pdas.vault, "confirmed");
      report("PASS", `${symbol} vault balance`, `${formatUsdc(vault.amount)} USDC`);
    } catch {
      /* vault may be a program account rather than an SPL token account; existence checked above */
    }

    if (market.currentWindowId === 0n || market.currentRiskWindow.equals(PublicKey.default)) {
      report("WARN", `${symbol} risk window`, "none open; run open-window");
    } else {
      try {
        const accounts = program.account as unknown as Record<string, { fetch(a: PublicKey): Promise<Record<string, unknown>> }>;
        const w = await accounts.riskWindow!.fetch(market.currentRiskWindow);
        const endTs = BigInt(String(w.endTs));
        const resolved = Boolean(w.resolved);
        const pmMarket = w.pmMarket as PublicKey;
        const pmInfo = await conn.getAccountInfo(pmMarket, "confirmed");
        const pmOk = !!pmInfo && pmInfo.owner.equals(new PublicKey(config.pmAmmProgramId));
        report(pmOk ? "PASS" : "FAIL", `${symbol} window #${market.currentWindowId} pm-AMM market`, `${pmMarket.toBase58()}${pmInfo ? ` (${pmInfo.data.length} bytes)` : " missing"}`);
        const left = endTs - nowSec;
        report(
          resolved || left > 0n ? "PASS" : "WARN",
          `${symbol} window #${market.currentWindowId} state`,
          resolved ? "resolved (keeper should roll the next one)" : left > 0n ? `ends in ${left}s` : `ended ${-left}s ago, awaiting resolve`,
        );
      } catch (e) {
        report("FAIL", `${symbol} risk window decodes`, (e as Error).message);
      }
    }
  }

  // 6. pm_authority PDA
  const pmAuthority = astraeaPdas(programId, symbols[0] ?? "SOL-PERP").pmAuthority;
  const pmBal = BigInt(await conn.getBalance(pmAuthority, "confirmed"));
  report(pmBal >= 50_000_000n ? "PASS" : "WARN", "pm_authority PDA SOL", `${pmAuthority.toBase58()} ${formatSol(pmBal)} SOL`);

  // 7. optional write smoke
  if (values.tx && mint) {
    const symbol = symbols[0]!;
    const pdas = astraeaPdas(programId, symbol);
    const market = await fetchAstraeaMarket(program, pdas.market);
    const amount = parseUsdc(String(values.amount ?? "1"), "--amount");
    const userAta = ata(mint, payer.publicKey);
    let have = 0n;
    try {
      have = (await getAccount(conn, userAta, "confirmed")).amount;
    } catch {
      /* no ATA */
    }
    if (!market) {
      report("FAIL", "tx: deposit/withdraw", `${symbol} market missing`);
    } else if (have < amount) {
      report("FAIL", "tx: deposit/withdraw", `wallet has ${formatUsdc(have)} test USDC, needs ${formatUsdc(amount)}; run pnpm faucet`);
    } else {
      try {
        const ix = await method(program, "depositCollateral", toBN(amount))
          .accountsPartial({ owner: payer.publicKey, market: pdas.market, vault: pdas.vault, userCollateral: userAta })
          .instruction();
        const sig = await sendIxs(conn, payer, [ix], { label: "deposit_collateral" });
        report("PASS", "tx: deposit_collateral", sig);
      } catch (e) {
        report("FAIL", "tx: deposit_collateral", (e as Error).message);
      }
      try {
        const ix = await method(program, "withdrawCollateral", toBN(amount))
          .accountsPartial({
            owner: payer.publicKey,
            market: pdas.market,
            vault: pdas.vault,
            insuranceFund: pdas.insuranceFund,
            userCollateral: userAta,
            oracle: market.oracle,
          })
          .instruction();
        const sig = await sendIxs(conn, payer, [ix], { label: "withdraw_collateral" });
        report("PASS", "tx: withdraw_collateral", sig);
      } catch (e) {
        const msg = (e as Error).message;
        report(/stale|Stale|price/i.test(msg) ? "WARN" : "FAIL", "tx: withdraw_collateral", msg);
      }
    }
  }

  const fails = results.filter((r) => r.status === "FAIL").length;
  const warns = results.filter((r) => r.status === "WARN").length;
  console.log(`\n${results.length - fails - warns} pass, ${warns} warn, ${fails} fail`);
  return fails > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`smoke-devnet: ${(e as Error).message}`);
    process.exit(1);
  },
);
