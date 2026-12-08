# PHASES: Astraea delivery plan

Today: 2026-11-18 · Deadline **2026-12-05 21:00 UTC** (Istanbul Dec 6 00:00) · target submit **Dec 4**.
The official one-week build window is not yet announced: build now, polish inside the window.

Owner rules: **no git commit/push without explicit approval** · **tests are written and run in the final
build phase (Phase 4)**, not before · **no `.env` files**.

---

## Phase 0: Confirm & scaffold (Nov 18–19)

- [ ] Register on the hackathon page (wallet or Google).
- [ ] Ask the PREDICT/Spark sponsor: which pm-AMM deployment counts for the bounty? Can a program PDA be the
      market authority? Record answer: `________` (local litesvm test against the dumped devnet pm-AMM binary shows a program PDA works as market authority; sponsor answer still pending)
- [x] Confirm pm-AMM devnet program ID + IDL; confirm Pyth devnet SOL/USD feed.
- [x] Monorepo: Anchor workspace, pnpm workspaces, `packages/core`, `apps/keeper`, `apps/web`.
- [ ] Devnet test USDC mint + faucet script. (scripts and the onchain faucet `claim_test_usdc` verified on a local validator cloned from devnet; deployer wallet funded with 10 devnet SOL on 2026-12-06; next: `pnpm bootstrap-devnet --keypair <path>` for deploy + mint + markets + windows + smoke)

**Exit:** program skeleton deploys to devnet; pm-AMM market can be initialised from a script.

## Phase 1: Perp engine (Nov 19–24)

- [x] `Market`, `Position`, `InsuranceFund`; open/modify/close with margin checks.
- [x] Pyth integration with age/confidence checks.
- [x] `liquidate` → insurance fund → shortfall cursor.
- [x] `packages/core` fixed-point helpers and position math (mirrors program).
- [x] Minimal `/trade` UI.
- [x] Skew-based funding accrual (program + `packages/core` + keeper + `/trade` rate and live funding owed).

**Exit:** a position can be opened and liquidated on devnet at a real Pyth price.

## Phase 2: ADL ledger + both rules (Nov 24–27)

- [x] QUEUE and PRO_RATA_RISK in Rust and TS (golden vectors kept side by side).
- [x] Batched `adl_step`, `AdlExecuted` events, `adl_count`.
- [x] `/ledger` with live ranks and "your rank".
- [x] `replay` simulator + `/replay` chart on a fixture cascade.

**Exit:** forced devnet scenario triggers ADL; ledger and replay agree.

## Phase 3: ADL-risk markets + risk engine (Nov 27 – Dec 1)

- [x] `open_risk_window` (CPI pm-AMM, PDA authority), protocol seed liquidity.
- [x] `resolve_risk_window` from `adl_count`; claim path.
- [x] TWAP sampling + `update_risk_addon` with cap and rate limit.
- [x] `/risk` UI: buy YES as insurance, see payout.
- [x] `/risk` LP flow: deposit (simulated first), collect residuals, withdraw, redeem YES+NO pairs.
- [ ] Seed traction: invite traders/LPs to the live devnet markets (bounty is traction-judged). (tooling ready: "Get 1,000 test USDC" on `/trade`, `/stats` traction page read from chain; the invites themselves are the owner's)

**Exit:** one window opened, traded and resolved on devnet; surcharge moved within caps.

## Phase 4: Tests (final build phase) (Dec 1–3)

Per the owner, the test suite is written and run now, after the features exist.

- [x] `tests/adl.test.ts`: Queue vs pro-rata allocation, conservation, determinism, edge cases.
- [x] `tests/risk_engine.test.ts`: monotonic, capped, rate-limited, staleness rejection.
- [x] `tests/resolution.test.ts`: YES iff ADL in window, no early resolve, refunds.
- [x] `tests/replay.test.ts`: determinism; pro-rata ≤ Queue overshoot on the fixture.
- [x] Anchor program tests for liquidation, ADL batching, PDA resolution.
- [x] Fix every failure; rerun until green.
- [x] Added with the devnet bring-up: `tests/keeper.test.ts` (pm-AMM field decode, mock feeder parsing, keeper flags), `tests/program/tests/faucet.rs` (PDA authority, cooldown, spoofed claim record).

- [x] Golden vectors and tests for funding accrual (`funding_index_delta` Rust ↔ `fundingIndexDelta` TS); full
      suite rerun on Dec 8: vitest 242/242, `cargo test -p astraea` (incl. golden) and the litesvm program
      tests 18/18 green after rebuilding the stale `target/deploy/astraea.so` (it predated funding) and
      teaching the test reference about funding (ADL shortfall and candidate equity now subtract funding owed).
- [ ] Tests for the `/risk` LP transaction builders.

**Exit:** full suite green locally (`pnpm test`, `anchor test`).

## Phase 4c: 50 missing features (Dec 6)

Found by walking the app page by page, the keeper and the scripts. Typecheck, `cargo check` and the
static web build pass; the vitest suite is rerun with the funding tests in Phase 4.

- [x] Web shell (1-11): 404 page, error boundary with retry, favicon, robots.txt, Open Graph / Twitter
      metadata, copy buttons on every address and signature, RPC health and latency in the nav, wallet
      test-USDC balance in the nav, keys 1-6 jump between pages, last market remembered per device,
      `?market=` share links on /trade and /risk.
- [x] /trade (12-19): faucet cooldown countdown, max-size button, return on margin, estimated funding
      per day, your live ADL rank with links to the ledger and a hedge, recent transactions on your
      position, opt-in browser alert below 1.2x health, mark price in the tab title.
- [x] /ledger (20-24): `?owner=` deep link, pause auto-refresh, ranks CSV, ADL events CSV, copy a link
      to an owner's rank.
- [x] /risk (25-31): sell YES/NO back to USDC (swap + redeem, slippage-bounded), "insure my profit"
      sizing from the open position, window history CSV, Brier score of the TWAP forecasts, resolve
      several ended windows in one transaction, claim several windows in one transaction, pool reserves /
      collateral / LP shares.
- [x] /replay (32-34): results CSV, download the fixture as a template, `?fixture=` deep link.
- [x] /stats (35-37): JSON export, refresh button with last-updated time, insurance / ADL taken /
      socialised per market.
- [x] Keeper (38-43): `--health-port` (/health, 503 when unhealthy), Prometheus `/metrics` incl. per-duty
      timings and per-market ADL / add-on / implied probability, `--alert-webhook` (failing ticks, low
      SOL, new ADL event), `--min-sol` low-balance check, `--max-failures` exit for a supervisor,
      `--log-json`.
- [x] CLI (44-45): `pnpm status` (all markets: price and age, OI, funding, margin, insurance, ADL,
      window; `--json`), `pnpm positions --market` (health, liquidatable flag, ADL rank; `--csv`).
- [x] Settings and extras (46-50): custom RPC (checked against the cluster genesis hash before saving),
      explorer choice (Solana Explorer / Solscan / SolanaFM), priority fee on every app transaction,
      calendar (.ics) reminder for a risk window's end, installable web app manifest.

## Phase 4d: 50 more features (Dec 7)

Found by a second page-by-page pass. Typecheck, `next build` (16 static pages) and a headless-Chrome
pass over every page (no runtime errors; palette, help, theme, replay what-if and share link, activity
re-check exercised) pass. The new CLIs were run against devnet and against a local validator with
seeded accounts. Panels that need an open position on chain (/trade scenario, break-even, confirm
dialog) are typechecked and their core math checked by hand, not yet clicked through on devnet.

- [x] App shell (1-11): command palette (Ctrl/Cmd+K), shortcut help (`?`), transaction toasts, local
      transaction journal on every send path, `/activity` (re-check statuses on chain, CSV, clear),
      offline banner, skip-to-content link, light theme, refresh-speed setting, settings
      export / import / reset, "confirm every trade" setting.
- [x] `/portfolio` (12-17): all positions of a wallet or any `?owner=` (read-only) across markets,
      totals (equity, uPnL, realised, gross leverage, weakest health), live ADL rank per position,
      YES/NO tokens of the current windows, CSV/JSON export, watched-address chips.
- [x] `/tools` calculators on `@astraea/core` (18-24): PnL at target, liquidation price (base / today /
      max add-on), ADL score and pro-rata weight, funding over a holding period, risk-engine curve,
      ADL insurance sizing with EV, position size from risk.
- [x] `/learn` (25-27): cascade walkthrough, live Queue vs pro-rata allocation on sample winners with
      editable shortfall, glossary and FAQ.
- [x] `/system` (28): RPC latency, slot, clock skew, program / pm-AMM / mint presence, per market
      oracle age, keeper liveness from TWAP-sample / add-on / funding timestamps, window state, JSON.
- [x] `/trade` (29-35): size in USDC notional, confirmation dialog at >= 5x leverage, break-even price,
      price-move scenario table (-20%..+20%), session mark-price sparkline, client-side price alerts,
      copy position summary.
- [x] `/ledger` (36-38): find by position or owner, watch stars with "only watched" filter, JSON
      snapshot of the ranked book.
- [x] `/risk` (39-41): odds formats (decimal, 1 in N, American), alert when the implied probability
      crosses a level, window elapsed bar.
- [x] `/replay` (42-43): insurance-fund what-if re-runs every rule, share link that embeds the
      scenario (uploads and what-ifs included) in the URL hash.
- [x] `/stats` (44): leaderboard by realised PnL with portfolio links.
- [x] `packages/core` (45-46): `scenarios.ts`: `breakEvenPrice`, `priceScenarios`, `sizeForRisk`,
      `leverageOf`, `yesHedgeSize`, `yesValue` (display/planning only, not used by the program).
- [x] CLI (47-51): `pnpm windows`, `pnpm adl-events` (with conservation check), `pnpm preflight`
      (environment checklist), `pnpm wallet`, `pnpm snapshot` (every program account decoded to JSON).

## Phase 4e: 50 more features (Dec 8)

Third pass, top to bottom (core, program parity, web, keeper, CLI, docs). Typecheck (web, keeper,
scripts + tests), `cargo test --no-run` for the golden test, `pnpm golden:check`, `next build`
(18 static pages) and a headless-Chrome pass over every page (no runtime errors; replay playback,
/learn funding slider, /tools rescue and the home checklist exercised) pass. The full suite was then run
and fixed (see Phase 4).
The program is still not deployed, so panels that need on-chain data render their empty states.

- [x] Funding parity and core (1-8): golden vectors `oiSkewPpm`, `fundingIndexDelta` and the composite
      `fundingAccrual` (Market::accrue_funding semantics) in `fixtures/golden/position.json`, checked in
      Rust (`tests/golden.rs`) and TS (`tests/golden.test.ts`); `packages/core/src/funding.ts`
      (`projectFundingIndex`, `liveFundingOwed`, `fundingAprPpm`, `projectedFunding`); `dt` range-checked
      as i64 like Rust; `liquidationDistanceBps`, `marginToReachHealth`; `tests/funding.test.ts`,
      `tests/scenarios.test.ts`.
- [x] `/trade` (9-12): margin rescue (one-click deposit to 1.5x / 2x / 3x health), uPnL since your last
      visit, distance to liquidation, funding APR.
- [x] `/markets` (13-16): every market in one sortable table (mark, OI and skew bar, funding / APR,
      maintenance, insurance, ADL count, window probability), CSV, rows link to /trade.
- [x] `/portfolio` (17-18): equity history recorded on this device (sparkline, CSV), print / PDF
      statement with a print stylesheet; plus (31) a distance-to-liquidation column.
- [x] `/activity` (19-20): status filter and search, JSON export.
- [x] `/risk` (21-22): calibration table (final TWAP bucket vs how often ADL happened), probability and
      time left in the tab title.
- [x] `/ledger` (23, 33): alert when your wallet or a watched owner enters the top N of an ADL queue;
      your rank trail over recent refreshes.
- [x] `/replay` (24): step-by-step playback with each rule's running totals.
- [x] `/stats` (25): traction over time in this browser (OI notional, insurance, open positions,
      traders), CSV.
- [x] `/system` (26): copy a diagnostic report (markdown; RPC shown as host only, also in the JSON).
- [x] Settings (27): local or UTC times.
- [x] `/embed?market=` (29): chrome-free live card for iframes, snippet and preview on /markets.
- [x] Service worker (30): static shell cached (cache-first `/_next/static`, network-first pages,
      never other origins), production builds only.
- [x] Home (32): getting-started checklist ticked from chain state and the local journal.
- [x] `/learn` (34): funding explained with a live skew slider (core math).
- [x] Keeper (35-42): `--duties`, `--status-file` (atomic JSON), `--jitter`, `--alert-cooldown`,
      `--print-config` (secrets redacted), `--tick-warn-ms` slow-tick counter, shutdown summary,
      `GET /ready` + uptime / ready metrics; (28) flag tests in `tests/keeper.test.ts`.
- [x] CLI (43-48): `pnpm funding`, `pnpm insurance`, `pnpm replay`, `pnpm adl-sim`, `pnpm health`,
      `pnpm help-cli`.
- [x] `/tools` (49): margin rescue calculator; funding APR row in the funding calculator.
- [x] Docs (50): keeper operator runbook as `docs/DOCS.md` section 7 (flags, endpoints, alerts, exit
      codes, systemd / bash supervisor, two keepers splitting duties, troubleshooting).

## Phase 4f: review fixes (Dec 8)

- Program: an ADL snapshot that skips a position restarts instead of freezing the market.
- Program: close and modify need an oracle price published after the position's last trade (`PriceNotNewerThanTrade`); margin moves no longer reset that clock. Stops a same-transaction open/close against a lagging price.
- Program: funding accrual keeps its clock (up to 60 s) while a skewed delta truncates to 0, so frequent calls cannot round funding away. `core.accrueFunding` mirrors it and the `fundingAccrual` golden vectors cover it.
- Program: withdraw accrues funding before its margin check.
- Keeper: `/health` counts stuck ADL events and rejected liquidations; the snapshot planner restarts like the program; error names come from the IDL; RPC URL redacted in `--print-config`; keypair errors never echo file bytes.
- Web: trade buttons off while the price is not newer than the last trade, the oracle is not tradable or ADL blocks margin moves; notifications cannot crash a page; claim batch 3 (fits 1,232 bytes); `/embed` only accepts listed markets; RPC URL must be https (localhost excepted); /stats counts user activity only and reads every LP position in one call; dead hooks and helpers removed.
- Speed: web hooks polling the same key share one request (results reused for 1 s, `refresh()` always fresh) and refetch as soon as the tab is visible again; the keeper reads market, clock and insurance fund in parallel for each duty snapshot.
- Build: `target/deploy/astraea.so` rebuilt from this source; program tests run against it (21/21).
- Checked, not a bug: an ADL remainder that is socialised (invariant 2) is never a hole in the vault. It only appears when the winning side holds less PnL than the deficit, and ADL has already taken all of it, so nobody is owed the rest. A litesvm test (`socialised_remainder_leaves_the_vault_solvent`) has a crash with no shorts; the whole shortfall is socialised and the surviving long still closes and is paid in full.

## Phase 5: Ship (Dec 3–4)

- [x] Security pass: account constraints, overflow, rounding direction, no admin outcome power.
- [ ] Record pitch video (≤ 3 min) and technical video (≤ 5 min).
- [ ] Ask the owner before any commit/push; then publish the repo.
- [ ] Submit: repo, devnet demo link, both videos, team, sponsor track **pm-AMM by PREDICT**.

**Exit:** submitted Dec 4; Dec 5 is buffer only.

---

## Pre-recording run (owner, ~10 min)

1. Fund the deployer wallet (~5.8 SOL, https://faucet.solana.com); `pnpm bootstrap-devnet --keypair <path>`.
2. `pnpm keeper --keypair <path> --mock-feed coinbase` (leave running; free, no API key).
3. `pnpm --filter @astraea/web build` → upload `apps/web/out/` to any static host = demo URL.
4. Local, for the cascade shot: `solana-test-validator` cloned from devnet (pm-AMM, Metaplex, Pyth receiver)
   and `pnpm demo-cascade --keypair <path>` (13.5 s, on-chain takes bit-identical to `@astraea/core`).

## Pitch video (≤ 3 min)

1. 10/10: $19B liquidated; winners deleveraged; the overshoot debate.
2. "You couldn't see it, price it or hedge it."
3. Astraea ledger: live rank. Market: "7.4% chance ADL triggers today". Buy YES.
4. Cascade on devnet → ADL executes → YES pays out; margin surcharge had risen beforehand.
5. Replay: Queue vs pro-rata vs Astraea.
6. "Perps and prediction markets, one loop."

## Technical video (≤ 5 min)

Program accounts · ADL math and conservation · golden-vector parity Rust↔TS · pm-AMM CPI with PDA authority
· derived resolution · signal caps and TWAP · keeper safety.

## Submission checklist

- [ ] Public GitHub repo (only after owner approval to push)
- [ ] Devnet program ID(s) and live demo URL
- [ ] Pitch video ≤ 3 min · technical video ≤ 5 min
- [ ] Team members invited
- [ ] Sponsor track selected: Best use of the pm-AMM by PREDICT
- [x] Disclaimer: devnet, test funds, not financial advice
