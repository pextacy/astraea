/**
 * Initialise Astraea perp markets (default SOL-PERP) on devnet/localnet:
 *   1. init_market with the chosen ADL rule and oracle mode (+ init_mock_oracle in mock mode),
 *   2. top_up_insurance and fund_pm_pool from the --keypair wallet's test-USDC account,
 *   3. top up the shared ["pm_authority"] PDA with SOL (it pays for pm-AMM account inits),
 *   4. open_risk_window #1 (fresh, hard-to-predict pm-AMM market id).
 * Idempotent: an existing market is not re-initialised (its rule/oracle cannot change; a mismatch
 * is reported). Funding of an existing market only happens when --insurance / --pm-pool are given.
 *
 * Usage: pnpm init-markets --keypair <path> [options]
 *   --symbol <S[,S]>       market symbol(s), e.g. SOL-PERP or SOL-PERP,BTC-PERP (default SOL-PERP)
 *   --rule <R>             QUEUE | PRO_RATA_RISK (default PRO_RATA_RISK)
 *   --oracle <M>           pyth | mock (default pyth); --mock is shorthand for --oracle mock
 *   --mock-price <usd>     initial mock price (default: config marketCatalog mockPrice); 1e6 fixed point
 *   --mock-conf <usd>      initial mock confidence (default price / 10_000)
 *   --im-bps / --mm-bps / --fee-bps   market parameters (default 0 = program defaults)
 *   --insurance <usdc>     insurance donation (default 1000 on a new market, else 0)
 *   --pm-pool <usdc>       pm-AMM seed pool donation (default 500 on a new market, else 0)
 *   --pm-authority-sol <sol>  target SOL balance of the pm_authority PDA (default 0.25)
 *   --skip-window          do not open the first risk window
 * Refuses to run against mainnet-beta. Never writes keys anywhere.
 */
import { PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { getAccount, getMint } from "@solana/spl-token";
import type * as anchor from "@coral-xyz/anchor";
import { connection, parseCommonArgs } from "./lib/common.js";
import {
  MAX_SYMBOL_LEN,
  QUOTE_SCALE,
  TOKEN_METADATA_PROGRAM_ID,
  USDC_DECIMALS,
  assertNotMainnet,
  astraeaPdas,
  assertUpgradeAuthority,
  astraeaProgram,
  ata,
  explorerAddress,
  explorerTx,
  fetchAstraeaMarket,
  method,
  formatSol,
  formatUsdc,
  parsePubkey,
  parseSol,
  parseU16,
  parseUsdc,
  pmAmmPdas,
  pmLpPosition,
  pythFeedFor,
  marketCatalog,
  randomU64NonZero,
  riskWindowPda,
  sendIxs,
  testUsdcMint,
  toBN,
} from "./lib.js";

type RuleArg = "QUEUE" | "PRO_RATA_RISK";
type OracleArg = "pyth" | "mock";

const DEFAULT_INSURANCE_NEW = "1000";
const DEFAULT_PM_POOL_NEW = "500";
const OPEN_WINDOW_CU = 1_400_000;
const MAX_PM_ID_ATTEMPTS = 8;

function parseRule(v: unknown): RuleArg {
  const s = String(v).toUpperCase().replace(/-/g, "_");
  if (s === "QUEUE" || s === "PRO_RATA_RISK") return s;
  throw new Error(`--rule must be QUEUE or PRO_RATA_RISK (got ${String(v)})`);
}

function parseOracle(values: Record<string, unknown>): OracleArg {
  if (values.mock === true) {
    if (typeof values.oracle === "string" && values.oracle.toLowerCase() !== "mock") {
      throw new Error("--mock conflicts with --oracle " + values.oracle);
    }
    return "mock";
  }
  const s = String(values.oracle ?? "pyth").toLowerCase();
  if (s === "pyth" || s === "mock") return s;
  throw new Error(`--oracle must be pyth or mock (got ${String(values.oracle)})`);
}

const ruleIdl = (r: RuleArg) => (r === "QUEUE" ? { queue: {} } : { proRataRisk: {} });
const ruleOnChain = (r: RuleArg) => (r === "QUEUE" ? "Queue" : "ProRataRisk");
const oracleIdl = (o: OracleArg) => (o === "mock" ? { mock: {} } : { pyth: {} });
const oracleOnChain = (o: OracleArg) => (o === "mock" ? "Mock" : "Pyth");

async function main(): Promise<void> {
  const { values, config, rpcUrl, payer } = parseCommonArgs(process.argv.slice(2), {
    symbol: { type: "string", default: "SOL-PERP" },
    rule: { type: "string", default: "PRO_RATA_RISK" },
    oracle: { type: "string" },
    mock: { type: "boolean", default: false },
    "mock-price": { type: "string" },
    "mock-conf": { type: "string" },
    "im-bps": { type: "string", default: "0" },
    "mm-bps": { type: "string", default: "0" },
    "fee-bps": { type: "string", default: "0" },
    insurance: { type: "string" },
    "pm-pool": { type: "string" },
    "pm-authority-sol": { type: "string", default: "0.25" },
    "skip-window": { type: "boolean", default: false },
  });

  const symbols = String(values.symbol)
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);
  if (symbols.length === 0) throw new Error("--symbol is empty");
  for (const s of symbols) {
    if (Buffer.byteLength(s, "utf8") > MAX_SYMBOL_LEN) throw new Error(`symbol ${s} longer than ${MAX_SYMBOL_LEN} bytes`);
  }
  if (symbols.length > 1 && typeof values["mock-price"] === "string") {
    throw new Error("--mock-price applies to one market; run once per symbol");
  }
  const rule = parseRule(values.rule);
  const oracle = parseOracle(values);
  const imBps = parseU16(String(values["im-bps"]), "--im-bps");
  const mmBps = parseU16(String(values["mm-bps"]), "--mm-bps");
  const feeBps = parseU16(String(values["fee-bps"]), "--fee-bps");
  const pmAuthorityTarget = parseSol(String(values["pm-authority-sol"]), "--pm-authority-sol");

  const conn = connection(rpcUrl);
  await assertNotMainnet(conn);
  const program = astraeaProgram(conn, payer);
  const programInfo = await conn.getAccountInfo(program.programId, "confirmed");
  if (!programInfo?.executable) {
    throw new Error(`Astraea program ${program.programId.toBase58()} is not deployed on ${rpcUrl}`);
  }
  const pmProgramId = parsePubkey(config.pmAmmProgramId, "pmAmmProgramId");
  const usdcMint = testUsdcMint(config);
  const mint = await getMint(conn, usdcMint, "confirmed").catch(() => {
    throw new Error(`test USDC mint ${usdcMint.toBase58()} not found; run create-usdc first`);
  });
  if (mint.decimals !== USDC_DECIMALS) throw new Error(`test USDC mint has ${mint.decimals} decimals, expected 6`);
  const payerUsdc = ata(usdcMint, payer.publicKey);

  console.log(`wallet ${payer.publicKey.toBase58()}  program ${program.programId.toBase58()}  rpc ${rpcUrl}`);
  console.log(`rule ${rule}  oracle ${oracle}  symbols ${symbols.join(", ")}`);

  for (const symbol of symbols) {
    await initOne({
      program,
      symbol,
      rule,
      oracle,
      imBps,
      mmBps,
      feeBps,
      values,
      usdcMint,
      payerUsdc,
      pmProgramId,
      pmAuthorityTarget,
    });
  }

  // ------------------------------------------------------------------ one market
  async function initOne(a: {
    program: anchor.Program;
    symbol: string;
    rule: RuleArg;
    oracle: OracleArg;
    imBps: number;
    mmBps: number;
    feeBps: number;
    values: Record<string, unknown>;
    usdcMint: PublicKey;
    payerUsdc: PublicKey;
    pmProgramId: PublicKey;
    pmAuthorityTarget: bigint;
  }): Promise<void> {
    const { symbol } = a;
    const pdas = astraeaPdas(a.program.programId, symbol);
    console.log(`\n=== ${symbol}  market ${pdas.market.toBase58()}`);

    // ---- 1. init_market (+ init_mock_oracle)
    let market = await fetchAstraeaMarket(a.program, pdas.market);
    const isNew = market === null;
    if (market) {
      console.log(`market exists (rule ${market.adlRule}, oracle ${market.oracleMode}); not re-initialising`);
      if (market.adlRule !== ruleOnChain(a.rule) || market.oracleMode !== oracleOnChain(a.oracle)) {
        console.warn(
          `WARNING: requested rule ${ruleOnChain(a.rule)} / oracle ${oracleOnChain(a.oracle)} differ from on-chain; ` +
            "an existing market cannot be changed (use a different --symbol)",
        );
      }
      if (!market.collateralMint.equals(a.usdcMint)) {
        throw new Error(`market collateral ${market.collateralMint.toBase58()} != config testUsdcMint ${a.usdcMint.toBase58()}`);
      }
    } else {
      const ixs: TransactionInstruction[] = [];
      let oracleKey: PublicKey;
      let pythFeed: number[];
      if (a.oracle === "pyth") {
        const feed = pythFeedFor(config, symbol);
        oracleKey = feed.account;
        pythFeed = [...feed.feedId];
        const info = await conn.getAccountInfo(oracleKey, "confirmed");
        if (!info) throw new Error(`Pyth price account ${oracleKey.toBase58()} for ${symbol} not found on this cluster`);
        console.log(`oracle: Pyth ${feed.feedHex} via ${oracleKey.toBase58()} (keeper must post fresh updates)`);
      } else {
        oracleKey = pdas.mockOracle;
        pythFeed = new Array<number>(32).fill(0);
      }
      ixs.push(
        await method(a.program, "initMarket", {
            symbol,
            oracleMode: oracleIdl(a.oracle),
            pythFeed,
            adlRule: ruleIdl(a.rule),
            imBps: a.imBps,
            mmBaseBps: a.mmBps,
            takerFeeBps: a.feeBps,
          })
          .accountsPartial({
            authority: payer.publicKey,
            // Admin gate: payer must be the program's upgrade authority (checked on-chain).
            programData: await assertUpgradeAuthority(conn, a.program.programId, payer.publicKey),
            market: pdas.market,
            insuranceFund: pdas.insuranceFund,
            collateralMint: a.usdcMint,
            vault: pdas.vault,
            pmAuthority: pdas.pmAuthority,
            pmPool: pdas.pmPool,
            oracle: oracleKey,
          })
          .instruction(),
      );
      if (a.oracle === "mock") ixs.push(await mockOracleIx(a.program, symbol, pdas.market, pdas.mockOracle, a.values));
      const sig = await sendIxs(conn, payer, ixs, { label: "init_market" });
      console.log(`init_market: ${explorerTx(sig, config, rpcUrl)}`);
      market = await fetchAstraeaMarket(a.program, pdas.market);
      if (!market) throw new Error("market not found after init_market");
    }

    // Mock oracle missing on an existing mock market (e.g. an earlier partial run).
    if (market.oracleMode === "Mock" && !(await conn.getAccountInfo(pdas.mockOracle, "confirmed"))) {
      const sig = await sendIxs(conn, payer, [await mockOracleIx(a.program, symbol, pdas.market, pdas.mockOracle, a.values)], {
        label: "init_mock_oracle",
      });
      console.log(`init_mock_oracle: ${explorerTx(sig, config, rpcUrl)}`);
    }

    // ---- 2. funding
    const insurance = parseUsdc(
      typeof a.values.insurance === "string" ? a.values.insurance : isNew ? DEFAULT_INSURANCE_NEW : "0",
      "--insurance",
    );
    const pmPool = parseUsdc(
      typeof a.values["pm-pool"] === "string" ? a.values["pm-pool"] : isNew ? DEFAULT_PM_POOL_NEW : "0",
      "--pm-pool",
    );
    if (insurance > 0n || pmPool > 0n) {
      const need = insurance + pmPool;
      const bal = await getAccount(conn, a.payerUsdc, "confirmed")
        .then((t) => t.amount)
        .catch(() => 0n);
      if (bal < need) {
        throw new Error(
          `wallet test-USDC balance ${formatUsdc(bal)} < ${formatUsdc(need)} needed; ` +
            `run: pnpm faucet --keypair <path> --amount ${formatUsdc(need - bal)}`,
        );
      }
      const ixs: TransactionInstruction[] = [];
      if (insurance > 0n) {
        ixs.push(
          await method(a.program, "topUpInsurance", toBN(insurance))
            .accountsPartial({
              depositor: payer.publicKey,
              market: pdas.market,
              insuranceFund: pdas.insuranceFund,
              vault: pdas.vault,
              depositorCollateral: a.payerUsdc,
            })
            .instruction(),
        );
      }
      if (pmPool > 0n) {
        ixs.push(
          await method(a.program, "fundPmPool", toBN(pmPool))
            .accountsPartial({
              funder: payer.publicKey,
              market: pdas.market,
              pmPool: pdas.pmPool,
              funderCollateral: a.payerUsdc,
            })
            .instruction(),
        );
      }
      const sig = await sendIxs(conn, payer, ixs, { label: "funding" });
      console.log(`insurance +${formatUsdc(insurance)} USDC, pm_pool +${formatUsdc(pmPool)} USDC: ${explorerTx(sig, config, rpcUrl)}`);
    }

    // ---- 3. pm_authority SOL (shared by all markets; pays pm-AMM + ATA rent each window)
    const pmAuthLamports = BigInt(await conn.getBalance(pdas.pmAuthority, "confirmed"));
    if (pmAuthLamports < a.pmAuthorityTarget) {
      const delta = a.pmAuthorityTarget - pmAuthLamports;
      const sig = await sendIxs(
        conn,
        payer,
        [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: pdas.pmAuthority, lamports: delta })],
        { label: "fund pm_authority" },
      );
      console.log(`pm_authority ${pdas.pmAuthority.toBase58()} +${formatSol(delta)} SOL: ${explorerTx(sig, config, rpcUrl)}`);
    } else {
      console.log(`pm_authority holds ${formatSol(pmAuthLamports)} SOL (target ${formatSol(a.pmAuthorityTarget)})`);
    }

    // ---- 4. first risk window
    if (a.values["skip-window"] === true) {
      console.log("skipping open_risk_window (--skip-window)");
    } else if (market.currentWindowId !== 0n) {
      console.log(`risk window #${market.currentWindowId} already exists; the keeper rolls windows`);
    } else {
      await openFirstWindow(a.program, pdas, a.usdcMint, a.pmProgramId);
    }
    console.log(`market: ${explorerAddress(pdas.market, config, rpcUrl)}`);
  }

  async function mockOracleIx(
    prog: anchor.Program,
    symbol: string,
    marketKey: PublicKey,
    mockOracle: PublicKey,
    vals: Record<string, unknown>,
  ): Promise<TransactionInstruction> {
    const base = symbol.split("-")[0] ?? symbol;
    const priceStr = typeof vals["mock-price"] === "string" ? vals["mock-price"] : marketCatalog(config).find((m) => m.symbol.split("-")[0] === base)?.mockPrice;
    if (!priceStr) throw new Error(`no default mock price for ${symbol}; pass --mock-price`);
    const price = parseUnits6(priceStr, "--mock-price");
    if (price === 0n) throw new Error("--mock-price must be > 0");
    const conf = typeof vals["mock-conf"] === "string" ? parseUnits6(vals["mock-conf"], "--mock-conf") : price / 10_000n;
    console.log(`oracle: mock ${mockOracle.toBase58()} price ${formatUsdc(price)} conf ${formatUsdc(conf)}`);
    return method(prog, "initMockOracle", toBN(price), toBN(conf))
      .accountsPartial({ authority: payer.publicKey, market: marketKey, mockOracle })
      .instruction();
  }

  async function openFirstWindow(
    prog: anchor.Program,
    pdas: ReturnType<typeof astraeaPdas>,
    usdcMint: PublicKey,
    pmProgramId: PublicKey,
  ): Promise<void> {
    // Hard-to-predict pm-AMM market id; retry if (improbably) taken.
    let pmMarketId = 0n;
    let pm: ReturnType<typeof pmAmmPdas> | null = null;
    for (let i = 0; i < MAX_PM_ID_ATTEMPTS && !pm; i++) {
      const id = randomU64NonZero();
      const cand = pmAmmPdas(pmProgramId, id);
      if (!(await conn.getAccountInfo(cand.market, "confirmed"))) {
        pmMarketId = id;
        pm = cand;
      }
    }
    if (!pm) throw new Error("could not find a free pm-AMM market id");

    const riskWindow = riskWindowPda(prog.programId, pdas.market, 1n);
    const ix = await method(prog, "openRiskWindow", toBN(pmMarketId))
      .accountsPartial({
        caller: payer.publicKey,
        market: pdas.market,
        // Optional account: absent for window #1 (Anchor encodes None as the program id).
        previousWindow: null as unknown as PublicKey,
        riskWindow,
        pmAuthority: pdas.pmAuthority,
        pmPool: pdas.pmPool,
        collateralMint: usdcMint,
        pmMarket: pm.market,
        pmYesMint: pm.yesMint,
        pmNoMint: pm.noMint,
        pmVault: pm.vault,
        pmPoolYes: pm.poolYes,
        pmPoolNo: pm.poolNo,
        pmYesMetadata: pm.yesMetadata,
        pmNoMetadata: pm.noMetadata,
        pmLpPosition: pmLpPosition(pmProgramId, pm.market, pdas.pmAuthority),
        pmAuthorityYes: ata(pm.yesMint, pdas.pmAuthority),
        pmAuthorityNo: ata(pm.noMint, pdas.pmAuthority),
        pmAmmProgram: pmProgramId,
        tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
      })
      .instruction();
    const sig = await sendIxs(conn, payer, [ix], { cuLimit: OPEN_WINDOW_CU, label: "open_risk_window" });
    console.log(`open_risk_window #1: window ${riskWindow.toBase58()} pm-AMM market ${pm.market.toBase58()} (id ${pmMarketId})`);
    console.log(`  tx: ${explorerTx(sig, config, rpcUrl)}`);
  }
}

/** Decimal USD -> 1e6 fixed point (exact, no floats). */
function parseUnits6(s: string, label: string): bigint {
  const v = parseUsdc(s, label);
  // parseUsdc already uses 6 decimals == QUOTE_SCALE; assert the invariant.
  if (10n ** BigInt(USDC_DECIMALS) !== QUOTE_SCALE) throw new Error("scale mismatch");
  return v;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
