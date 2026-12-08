# DOCS: Astraea reference

Facts gathered 2026-11-18. Items marked **verify** must be confirmed in Phase 0.

## 1. Hackathon

| Item | Value |
|---|---|
| Name | Perps and Prediction Markets |
| Organizer | Solana Foundation (hackathons.solana.com) |
| Page | https://hackathons.solana.com/hackathons/perps-and-prediction-markets |
| How it works | https://hackathons.solana.com/how-it-works |
| Tagline | "The market never closes. $100K in prizes. One week to build perpetuals and prediction markets on Solana." |
| Status | SCHEDULED; 703 registered, 0 submissions (2026-11-18) |
| Deadline | `2026-12-05T21:00:00Z` (shown as Dec 6, 2026) |
| Build window | One week; start date not published (**verify**) |
| Main track | $100,000: 1st $50,000 · 2nd $30,000 · 3rd $20,000; judged across every submission |
| Sponsor bounty | Best use of the pm-AMM by PREDICT (Spark): $1,000, reportedly an investment, judged on onchain traction (users, trades, volume, fees), awarded only if a submission clears the bar (**verify**) |
| Sponsor resource | OrbitFlare: free RPC for all participants (no cash) |

**Process (How it works):** sponsors fund bounty tracks via onchain USDC escrow · register, form team, build ·
submit before deadline, **pick up to 3 sponsor tracks** · main-track judges (selected by SF) review all
submissions, score **1–10** · sponsor judges review only their track · projects private until after judging ·
main-track winners paid by SF, bounties from escrow · sign in with wallet or Google.

**Submission fields (all optional but recommended):** GitHub repo (open source) · live demo on devnet or
mainnet · pitch video ≤ 3 min · technical video ≤ 5 min · team members · sponsor tracks. Late submissions not
accepted.

## 2. Problem sources

| Fact | Source |
|---|---|
| ~$19B liquidated on 10 Oct 2025; Queue ADL took ~$650M, ~28× potential bad debt (claim); risk-aware pro-rata proposed; "ADL trilemma" | https://protos.com/outdated-algorithm-caused-650m-excess-losses-on-hyperliquid-report |
| Paper (Tarun Chitra, Gauntlet) | https://arxiv.org/pdf/2512.01112v3 |
| Venue's rebuttal context | https://unchainedcrypto.com/hyperliquid-founder-denies-claims-that-dex-prioritizes-revenue-over-traders/ |
| Crash autopsy | https://thedefiant.io/newsletter/defi-daily/the-ultimate-10-10-crash-autopsy |

Present the $650M / 28× figures as **claims from the paper**, with the rebuttal acknowledged.

## 3. pm-AMM

| Item | Value |
|---|---|
| Paper | Paradigm, "pm-AMM: A Uniform AMM for Prediction Markets", https://www.paradigm.xyz/2024/11/pm-amm |
| Solana implementation | https://github.com/Mattdgn/pm-amm ("First production implementation of the Paradigm pm-AMM on Solana"), third-party; **verify** it is the one PREDICT judges |
| Framework | Anchor (Rust), Anchor CLI v1.0+, Next.js frontend |
| Devnet program ID | `8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj` (**verify**) |
| IDL | `idl/pm_amm.json` in the repo |
| Instructions | `initialize_market`, `deposit_liquidity`, `swap_yes_no`, `withdraw_liquidity`, `resolve_market` (authority only), `mint_pair`, `redeem_pair`, `accrue`, `claim_lp_residuals`, `claim_winnings`, `suggest_l_zero` (CPI-callable) |
| Invariant | dynamic pm-AMM: `(y − x)·Φ((y − x)/L_eff) + L_eff·φ((y − x)/L_eff) − y = 0` |
| Liquidity decay | `L_eff = L_0·√(T − t)`; residual YES/NO released to LPs via `claim_lp_residuals` |
| Origin | built for the "$PREDICT hackathon" (justspark.fun) |

## 4. Solana / Pyth

| Item | Value |
|---|---|
| Devnet RPC | `https://api.devnet.solana.com` (or OrbitFlare free RPC) |
| Pyth | Pull oracle on Solana; use the official SOL/USD (and BTC/USD) feed on devnet; **look up feed IDs/accounts in Pyth docs in Phase 0**; do not hard-code unverified addresses |
| Collateral | Astraea-created devnet test USDC mint (6 decimals); mint authority handed to the faucet PDA |
| Hermes access | Since 2026-08-26 Hermes price updates need a Pyth API key (unauthenticated calls return 401; metadata routes still open). Keeper: `--pyth-api-key-file`. https://docs.pyth.network/price-feeds/getting-started |
| Devnet SOL | The RPC faucet is closed (`requestAirdrop` → 410); fund wallets at https://faucet.solana.com. Program deploy needs ~5.8 SOL total (`pnpm bootstrap-devnet --dry-run`) |

## 5. Astraea constants (defaults)

| Name | Default | Meaning |
|---|---|---|
| `MAX_PRICE_AGE` | 30 s | Max Pyth price age for liquidation/ADL |
| `MAX_CONF_BPS` | 50 | Max confidence / price |
| `MM_BASE_BPS` | 500 | Base maintenance margin (5%) |
| `MM_ADDON_MAX_BPS` | 300 | Max surcharge (3%) |
| `MAX_ADDON_STEP_BPS` / `ADDON_STEP_SECS` | 25 / 300 | Rate limit |
| `P0` | 20,000 (2%) | Probability below which no surcharge |
| `TWAP_WINDOW` | 1,800 s | Implied-probability TWAP |
| `RISK_WINDOW_SECS` | 86,400 | Rolling market length |
| `ADL_BATCH` | 8 | Positions per `adl_step` |
| `FAUCET_CLAIM_AMOUNT` / `FAUCET_COOLDOWN_SECS` | 1,000 USDC / 43,200 s | Devnet `claim_test_usdc` per wallet |

ADL price: an ADL event values every take at the mark frozen in its `AdlCursor` when `liquidate`
accepted the oracle price (it passed `MAX_PRICE_AGE` / `MAX_CONF_BPS` then). The event keeps that price
for its whole duration, however long it runs, because trading, liquidation, withdrawals and deposits into
open positions are halted while `adl_in_progress`; no fresh price is read by `adl_step`.

## 6. Glossary

**ADL** auto-deleveraging · **Queue** rank-and-take-from-top ADL · **Pro-rata (risk-aware)** shortfall spread
across winners by PnL × leverage, capped by PnL · **Shortfall** bad debt the insurance fund cannot cover ·
**Socialized loss** shortfall left after all winners' PnL is used · **pm-AMM** AMM for binary outcome tokens
with uniform LVR and time-decaying liquidity.

## 7. Keeper operator runbook

The keeper (`apps/keeper`) is the off-chain process that keeps every Astraea market alive on devnet:
it refreshes oracles, liquidates, runs ADL, rolls risk windows and samples the TWAP. Every
instruction it sends is permissionless and idempotent, so several keepers can run at once and a
crashed keeper loses nothing: the next tick re-reads chain state.

It runs on **devnet / localnet only**. It checks the RPC's genesis hash at startup and refuses
mainnet-beta, whatever the URL says. The only secret is the `--keypair` file; there are no env files.

### 1. Start

```bash
pnpm keeper --keypair ~/.config/solana/keeper.json            # all markets, 5 s ticks
pnpm keeper --keypair <path> --mock-feed coinbase             # default, free: Coinbase/Kraken spot feed
pnpm keeper --keypair <path> --pyth-api-key-file <path>       # Pyth markets (Hermes needs a key)
pnpm keeper --keypair <path> --once --dry-run --verbose       # one simulated tick, nothing sent
pnpm keeper --keypair <path> --print-config                   # show the resolved config and exit
```

Before the first run: `pnpm preflight` (environment checklist) and `pnpm status` (markets exist).

### 2. What one tick does

For every market, in order (each duty reads a fresh snapshot):

| Step | Duty name | What it sends |
|---|---|---|
| 1 | (always) oracle | Pyth update when the on-chain price is older than `MAX_PRICE_AGE - 10 s`; with `--mock-feed coinbase`, `set_mock_price` for MOCK markets the keeper administers |
| 2 | `liquidator` | `liquidate` for every position with equity < maintenance at a valid price |
| 3 | `adl` | `adl_step` batches until the active ADL cursor is done |
| 4 | `windows` | `resolve_risk_window` after `end_ts`, then `open_risk_window` for the next window |
| 5 | `twap` | `sample_twap` every 60 s, `update_risk_addon` every 300 s |

A failing market or duty never stops the others; it is logged and counted.

### 3. Flags

| Flag | Default | Meaning |
|---|---|---|
| `--keypair <path>` | required | Solana CLI keypair JSON (64-byte array). Never stored in the repo. |
| `--config <path>` | `config/devnet.json` | Non-secret config (RPC, program ids, Pyth feeds, constants). |
| `--rpc <url>` | config `rpcUrl` | RPC endpoint. |
| `--market <SYMBOL>` | every market | Restrict to these symbols (repeatable). |
| `--once` | off | Run one tick and exit (exit 1 if it failed). |
| `--dry-run` | off | Simulate every transaction; never posts oracle updates. |
| `--interval <ms>` | 5000 | Delay between ticks (min 250). Doubles per consecutive error, capped at 60 s. |
| `--jitter <ms>` | 0 | Random extra 0..ms delay per tick, so several keepers do not fire in lockstep. |
| `--duties <list>` | all | Comma list of `liquidator,adl,windows,twap` to run. The oracle refresh always runs. Use it to split work across keepers (e.g. one keeper `--duties liquidator,adl`, another `--duties windows,twap`). |
| `--idl <path>` | `target/idl/astraea.json` | Astraea IDL. |
| `--program-id <base58>` | config / IDL | Override the Astraea program id. |
| `--hermes <url>` | config | Hermes endpoint. |
| `--pyth-api-key-file <path>` | none | File with the Pyth API key; read at runtime, kept in memory, never logged. |
| `--mock-feed coinbase` | off | Keep MOCK markets fresh from the public Coinbase spot price. |
| `--no-pyth-post` | off | Never post Pyth updates (someone else keeps the feed fresh). |
| `--priority-fee <µlamports>` | 0 | Compute-unit price for keeper transactions. |
| `--compute-units <n>` | 400000 | Compute-unit limit. |
| `--verbose` | off | Debug logging (snapshots, duty results, suppressed alert repeats). |
| `--log-json` | off | One JSON object per log line. |
| `--health-port <port>` | off | Serve `/health`, `/ready`, `/metrics` on `127.0.0.1:<port>`. |
| `--status-file <path>` | off | After every tick, rewrite this JSON file atomically (write `<path>.tmp`, then rename). |
| `--alert-webhook <url>` | off | POST alerts as JSON (Slack/Discord-compatible `text`/`content` fields). |
| `--alert-cooldown <secs>` | 300 | The same alert is not re-sent (and only debug-logged) within this window. |
| `--min-sol <sol>` | 0.1 | Alert when the keeper wallet holds less. |
| `--tick-warn-ms <ms>` | 0 (off) | Warn and count every tick slower than this. |
| `--max-failures <n>` | 0 (never) | Exit with code 3 after n consecutive failed ticks, for a supervisor to restart. |
| `--print-config` | off | Print the resolved config as JSON and exit 0. Reads no keypair bytes, contacts no RPC, sends nothing; the Pyth key and the webhook path are redacted. |

### 4. Health, readiness, metrics

With `--health-port 9464`:

| Endpoint | 200 when | 503 when |
|---|---|---|
| `GET /health` | ticks are completing and the last one succeeded | no tick for `max(2 min, 5 × (interval + jitter))`, or the last tick failed |
| `GET /ready` | at least one tick has completed without failures since start | still starting, or every tick so far failed |
| `GET /metrics` | always (Prometheus text) | |

Use `/ready` for "has it come up" (deploy checks, load balancers) and `/health` for liveness
(restart when it stays 503).

`/health` body: `ok, reason, ready, ticks, failedTicks, slowTicks, lastTickAt, lastTickMs, walletLamports, uptimeSecs`.

Metrics:

| Metric | Type |
|---|---|
| `astraea_keeper_ticks_total`, `_failed_ticks_total`, `_duty_failures_total`, `_slow_ticks_total`, `_pyth_posts_total` | counter |
| `astraea_keeper_uptime_seconds`, `_ready`, `_last_tick_seconds`, `_last_tick_duration_ms`, `_wallet_lamports` | gauge |
| `astraea_keeper_duty_duration_ms{duty}` | gauge |
| `astraea_market_adl_count{market}`, `_adl_in_progress`, `_mm_addon_bps`, `_implied_adl_prob_1e6` | per market |

Example Prometheus alert rules:

```yaml
- alert: AstraeaKeeperDown
  expr: time() - astraea_keeper_last_tick_seconds > 120
- alert: AstraeaKeeperLowSol
  expr: astraea_keeper_wallet_lamports < 100000000
- alert: AstraeaAdlRunning
  expr: astraea_market_adl_in_progress == 1
```

The status file (`--status-file`) holds the same data as `/health` plus `consecutiveFailedTicks`,
`dutyFailures`, `pythPosts`, `lastError`, per-duty timings, per-market observations, `pid` and
`updatedAt`. It is handy where no HTTP port may be opened: `watch -n5 cat /var/run/astraea-keeper.json`.

### 5. Alerts

Alerts always go to the log; with `--alert-webhook` they are also POSTed as
`{ source, level, kind, message, ts, text, content }`.

| Kind | Level | When |
|---|---|---|
| `ticks-failing` | error | 3 or more ticks in a row failed |
| `low-sol` | warn | wallet below `--min-sol` (checked every 12 ticks) |
| `adl:<market>:<n>` | warn | a new ADL event opened on a market |

Repeats of the same kind inside `--alert-cooldown` are suppressed (counted in the shutdown summary).

### 6. Exit codes

| Code | Meaning | Supervisor action |
|---|---|---|
| 0 | stopped by SIGINT/SIGTERM, `--once` tick succeeded, or `--print-config` | none |
| 1 | `--once` tick failed, or fatal error | inspect logs |
| 2 | config / startup error (bad flag, missing keypair, RPC unreachable, program not deployed, mainnet RPC) | fix config, do not loop |
| 3 | `--max-failures` reached | restart (after a short delay) |
| 130 | second SIGINT while stopping | none |

On exit the keeper logs one summary line: uptime, ticks, failed ticks, duty failures, slow ticks,
oracle posts and suppressed alerts (a structured `extra` object under `--log-json`). The first
SIGINT/SIGTERM finishes the current step; a second one exits immediately.

### 7. Supervising

#### systemd

```ini
# /etc/systemd/system/astraea-keeper.service
[Unit]
Description=Astraea keeper (devnet)
After=network-online.target

[Service]
WorkingDirectory=/opt/astraea
ExecStart=/usr/bin/pnpm keeper --keypair /etc/astraea/keeper.json --mock-feed coinbase \
  --health-port 9464 --status-file /run/astraea-keeper.json --max-failures 20 --tick-warn-ms 15000 --log-json
Restart=on-failure
RestartSec=10
# Config errors (exit 2) will not fix themselves; stop retrying.
RestartPreventExitStatus=2
KillSignal=SIGTERM
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
```

#### Plain bash

```bash
#!/usr/bin/env bash
# keeper-loop.sh: restart the keeper unless it stopped cleanly or the config is wrong.
while true; do
  pnpm keeper --keypair "$HOME/.config/solana/keeper.json" --mock-feed coinbase \
    --health-port 9464 --max-failures 20
  code=$?
  case $code in
    0|130) echo "keeper stopped (exit $code)"; break ;;
    2)     echo "config error, not restarting"; exit 2 ;;
    *)     echo "keeper exited $code, restarting in 10 s"; sleep 10 ;;
  esac
done
```

#### Two keepers splitting duties

```bash
pnpm keeper --keypair k1.json --duties liquidator,adl --interval 2000 --jitter 500 --health-port 9464
pnpm keeper --keypair k2.json --duties windows,twap  --interval 10000 --jitter 2000 --health-port 9465
```

Both refresh oracles; lost races between them come back as benign outcomes.

### 8. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `config error: missing --keypair` | flag missing | pass `--keypair <path>` |
| `Astraea program ... is not deployed` | wrong cluster or program not deployed yet | `pnpm bootstrap-devnet --keypair <path>`, or `--program-id` |
| `refusing to run against mainnet-beta` | RPC points at mainnet | use a devnet RPC |
| oracle `stale` in snapshots, no liquidations | Pyth feed not refreshed | `--pyth-api-key-file`, or `--mock-feed coinbase` for MOCK markets |
| `pm_authority ... holds N lamports` warning | windows cannot open | send devnet SOL to the printed `pm_authority` address |
| `low-sol` alerts | keeper wallet running dry | `solana airdrop 1 <keeper> --url devnet` or https://faucet.solana.com |
| `slow tick` warnings | slow RPC or many markets | dedicated RPC, `--market` subsets, split `--duties`, raise `--interval` |
| `/ready` stays 503 | every tick so far had a failure | run with `--verbose`; check the `lastError` in `/health` or the status file |
| keeper exits 3 repeatedly | persistent failure | read the last errors; `--once --dry-run --verbose` reproduces one tick without sending |

Read-only views that need no keeper: `pnpm status`, `pnpm positions --market <SYMBOL>`,
`pnpm windows`, `pnpm adl-events`, the web `/system` page.
