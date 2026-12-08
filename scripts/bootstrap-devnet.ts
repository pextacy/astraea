/**
 * One-command devnet bring-up of Astraea, in order, skipping every step that is already done:
 *   1. checks: not mainnet, wallet SOL balance vs. what the remaining steps need
 *   2. deploy target/deploy/astraea.so upgradeable at the program id of
 *      target/deploy/astraea-keypair.json (`solana program deploy`; upgrade authority = --keypair)
 *   3. create-usdc --initial <usdc> --faucet (mint authority handed to the onchain faucet PDA so
 *      invited traders self-serve 1,000 test USDC per 12 h from /trade)
 *   4. init-markets: every market in config "marketCatalog" (15, rule per market), insurance + pm-pool.
 *      Free by default: MOCK oracle seeded at the public spot price and kept fresh by
 *      `pnpm keeper --mock-feed coinbase` (Coinbase / Kraken, cross-checked, no API key).
 *      --oracle pyth uses Pyth instead (the keeper then needs a Pyth API key: Hermes answers 401
 *      without one since 2026-08-26).
 *      seeded, ADL-risk window #1 opened on the pm-AMM
 *   6. writes config "markets" (UI market list) and runs smoke-devnet (read-only)
 *
 * Usage: pnpm bootstrap-devnet --keypair <path> [--rpc <url>] [--config <path>] [--initial <usdc>]
 *          [--oracle mock|pyth] [--dry-run]
 *   --initial   test USDC minted to the wallet before the faucet handover (default 1000000)
 *   --dry-run   only print the plan and the SOL needed
 *
 * Fund the wallet first (the devnet RPC faucet is closed): https://faucet.solana.com
 * No env files; the wallet is read from --keypair and never printed or stored. Refuses mainnet.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { getMint } from "@solana/spl-token";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { REPO_ROOT, connection, loadKeypair, parseCommonArgs } from "./lib/common.js";
import { assertNotMainnet, configPathFrom, marketCatalog, programDataAddress, testUsdcMint, TEST_USDC_MINT_KEY } from "./lib.js";
import { fetchSpotPrice1e6 } from "../apps/keeper/src/client.js";


/** 1e6 fixed point -> exact decimal string (for --mock-price). */
const fmt1e6 = (x: bigint) => `${x / 1_000_000n}.${(x % 1_000_000n).toString().padStart(6, "0")}`;

/** Set config "markets" (public symbols only) in place, keeping the rest of the file's formatting. */
function setMarkets(path: string, symbols: string[]): void {
  for (const sym of symbols) if (!/^[A-Z0-9-]+$/.test(sym)) throw new Error(`refusing to write symbol ${sym}`);
  const text = readFileSync(path, "utf8");
  const value = JSON.stringify(symbols).replace(/,/g, ", ");
  const existing = /^(\s*"markets"\s*:\s*)\[[^\]\n]*\]/m;
  const next = existing.test(text) ? text.replace(existing, `$1${value}`) : text.replace(/^\{\s*\n(\s*)/, (_m, ind: string) => `{\n${ind}"markets": ${value},\n${ind}`);
  const parsed = JSON.parse(next) as { markets?: unknown };
  if (JSON.stringify(parsed.markets) !== JSON.stringify(symbols)) throw new Error(`could not update "markets" in ${path}`);
  writeFileSync(path, next);
}

const SO = resolve(REPO_ROOT, "target/deploy/astraea.so");
const PROGRAM_KP = resolve(REPO_ROOT, "target/deploy/astraea-keypair.json");
/** Upgradeable ProgramData header (tag 4 + slot 8 + Option<Pubkey> 33). */
const PROGRAMDATA_HEADER = 45;
/** ProgramData sized to the binary (cheapest faucet ask); grow later with `solana program extend`. */
/** Fees, mint, markets, pm_authority top-up (0.25 SOL x 1 shared PDA), window rent, slack. */
const SETUP_SOL = 1.5;

function solanaBin(): string {
  const local = resolve(homedir(), ".local/share/solana/install/active_release/bin/solana");
  try {
    statSync(local);
    return local;
  } catch {
    return "solana";
  }
}

function run(label: string, cmd: string, args: string[]): void {
  console.log(`\n=== ${label}\n$ ${[cmd, ...args].join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${label} failed (exit ${r.status ?? "signal"})`);
}

const tsx = (script: string, args: string[]) => ["exec", "tsx", `scripts/${script}`, ...args];

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { values, config, rpcUrl, payer } = parseCommonArgs(argv, {
    initial: { type: "string", default: "1000000" },
    "dry-run": { type: "boolean", default: false },
    oracle: { type: "string", default: "mock" },
  });
  const keypairPath = String(values.keypair);
  const common = ["--keypair", keypairPath, "--rpc", rpcUrl, ...(typeof values.config === "string" ? ["--config", resolve(values.config)] : [])];
  const conn = connection(rpcUrl);
  await assertNotMainnet(conn);

  const programId = loadKeypair(PROGRAM_KP).publicKey;
  const soLen = BigInt(statSync(SO).size);
  const maxLen = soLen;

  const programInfo = await conn.getAccountInfo(programId, "confirmed");
  const deployed = !!programInfo?.executable;
  let needLamports = BigInt(Math.round(SETUP_SOL * LAMPORTS_PER_SOL));
  if (!deployed) {
    // The payer funds the write buffer first; DeployWithMaxDataLen moves the buffer lamports into
    // ProgramData and the payer covers the difference, so the total is the ProgramData rent.
    const buffer = await conn.getMinimumBalanceForRentExemption(Number(soLen) + 37);
    const programData = await conn.getMinimumBalanceForRentExemption(Number(maxLen) + PROGRAMDATA_HEADER);
    needLamports += BigInt(Math.max(buffer, programData));
  }
  const balance = BigInt(await conn.getBalance(payer.publicKey, "confirmed"));
  const fmt = (l: bigint) => `${(Number(l) / LAMPORTS_PER_SOL).toFixed(3)} SOL`;

  const mintKey = typeof config[TEST_USDC_MINT_KEY] === "string" ? testUsdcMint(config) : null;
  const mintInfo = mintKey ? await getMint(conn, mintKey, "confirmed").catch(() => null) : null;

  console.log(`wallet   ${payer.publicKey.toBase58()}  balance ${fmt(balance)}`);
  console.log(`program  ${programId.toBase58()}  ${deployed ? "deployed" : `NOT deployed (${soLen} bytes, max-len ${maxLen})`}`);
  if (deployed) console.log(`         programdata ${programDataAddress(programId).toBase58()}`);
  console.log(`usdc     ${mintInfo && mintKey ? `${mintKey.toBase58()} exists` : "NOT created"}`);
  console.log(`needs    ~${fmt(needLamports)} for the remaining steps`);

  if (balance < needLamports) {
    console.log(`\nwallet short by ${fmt(needLamports - balance)}. Fund ${payer.publicKey.toBase58()} at https://faucet.solana.com, then rerun.`);
    if (!values["dry-run"]) process.exit(2);
  }
  if (values["dry-run"]) return;

  if (!deployed) {
    run("deploy program", solanaBin(), [
      "program",
      "deploy",
      SO,
      "--program-id",
      PROGRAM_KP,
      "--keypair",
      keypairPath,
      "--url",
      rpcUrl,
      "--max-len",
      maxLen.toString(),
      "--commitment",
      "confirmed",
    ]);
  }

  if (!mintInfo) run("create test USDC + faucet", "pnpm", tsx("create-usdc.ts", [...common, "--initial", String(values.initial), "--faucet"]));

  // Every market of config "marketCatalog" (15), each with its own ADL rule. Free by default: a
  // MOCK oracle seeded at the live public spot price (catalog mockPrice if the exchanges are down).
  const oracle = String(values.oracle).toLowerCase();
  if (oracle !== "mock" && oracle !== "pyth") throw new Error(`--oracle must be mock or pyth (got ${oracle})`);
  const catalog = marketCatalog(JSON.parse(readFileSync(configPathFrom(values), "utf8")));
  if (catalog.length === 0) throw new Error('config "marketCatalog" is empty');
  for (const m of catalog) {
    if (oracle === "pyth") {
      run(`init ${m.symbol} (${m.rule}, Pyth)`, "pnpm", tsx("init-markets.ts", [...common, "--symbol", m.symbol, "--rule", m.rule]));
      continue;
    }
    const spot = await fetchSpotPrice1e6(m.symbol).then(fmt1e6, () => m.mockPrice);
    run(`init ${m.symbol} (${m.rule}, spot feed @ ${spot})`, "pnpm", tsx("init-markets.ts", [...common, "--symbol", m.symbol, "--rule", m.rule, "--mock", "--mock-price", spot]));
  }
  const symbols = catalog.map((m) => m.symbol);
  setMarkets(configPathFrom(values), symbols);
  console.log(`\nconfig "markets" = ${JSON.stringify(symbols)}`);
  run("smoke test (read-only)", "pnpm", tsx("smoke-devnet.ts", [...common, "--market", symbols.join(",")]));

  console.log(`\nAstraea is live on devnet: program ${new PublicKey(programId).toBase58()}`);
  console.log(`next: pnpm keeper --keypair ${keypairPath}`);
  console.log("      (free: keeps every market priced from Coinbase / Kraken, liquidates, ADL, rolls windows, TWAP)");
  console.log("      pnpm web                                 (UI; deploy apps/web anywhere static for the demo URL)");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
