# PLAN: Astraea technical design

## 1. Architecture

```
                          Solana devnet
 ┌───────────────────────────────────────────────────────────────────────┐
 │  programs/astraea                                   pm-AMM program      │
 │  ┌──────────────┐  ┌──────────────┐  ┌───────────┐   ┌──────────────┐ │
 │  │ Market       │  │ Position[]   │  │ Insurance │   │ ADL-risk     │ │
 │  │ (oracle, MM, │  │ (size, entry,│  │ Fund      │   │ markets      │ │
 │  │  adl_rule,   │  │  margin,     │  └───────────┘   │ (YES/NO)     │ │
 │  │  adl_count)  │  │  adl_score)  │                  └──────▲───────┘ │
 │  └──────┬───────┘  └──────────────┘                         │ CPI     │
 │         └──── RiskWindow (window_start, adl_count_at_start, pm_market) ┘
 └───────────────▲──────────────────────────────▲────────────────────────┘
                 │ ixs (anyone may call)        │ Pyth price accounts
        ┌────────┴────────┐               ┌─────┴──────┐
        │ apps/keeper     │               │ Pyth (pull)│
        │ liquidate, adl, │               └────────────┘
        │ roll windows,   │
        │ resolve         │──────▶ packages/core (same math, off-chain)
        └────────┬────────┘                     │
                 ▼                              ▼
             apps/web  ◀─────────────  replay (deterministic simulator)
```

## 2. Program accounts (Anchor)

| Account | Seeds | Key fields |
|---|---|---|
| `Market` | `["market", symbol]` | `pyth_feed`, `mm_base_bps`, `mm_addon_bps` (current), `adl_rule` (`QUEUE`/`PRO_RATA_RISK`), `adl_count: u64`, `open_interest_long/short`, `funding_index` |
| `Position` | `["pos", market, owner]` | `side`, `size` (base, 1e6), `entry_price` (1e6), `margin` (quote, 1e6), `last_funding_index` |
| `InsuranceFund` | `["insurance", market]` | `balance` (quote) |
| `RiskWindow` | `["window", market, window_id]` | `start_ts`, `end_ts`, `adl_count_at_start`, `pm_market`, `resolved` |
| `AdlCursor` | `["adl", market, event_id]` | `shortfall_remaining`, `ranked_until`, `rule` |

Scales: price and quote amounts 1e6; probability 1e6 = 100%; bps 1e4 = 100%.

## 3. Core instructions

| Instruction | Who | What |
|---|---|---|
| `init_market` | admin (once): signer must be the program's upgrade authority (ProgramData check) | creates market + insurance fund; Pyth markets must use the push-oracle sponsored feed PDA (shard 0) |
| `open_position` / `modify` / `close` | trader | margin checks use `mm_base_bps + mm_addon_bps` |
| `liquidate(position)` | anyone | if equity < maintenance at a valid Pyth price; remaining margin → insurance (100%); shortfall → `AdlCursor`, increments `adl_count` and records the trigger time `window_first_adl_ts` |
| `adl_step(cursor, batch)` | anyone | snapshot pass commits the candidate order on chain (`AdlRanking`, PDA `["adl_rank", cursor]`); apply pass deleverages exactly the next ranking entries until `shortfall_remaining == 0` (no caller-chosen order, no skips); emits `AdlExecuted` |
| `open_risk_window` | anyone, when previous ended and resolved | resets `window_first_adl_ts`, CPIs `initialize_market` on pm-AMM with Astraea PDA as authority, seeds liquidity from the protocol pool; the caller reimburses all rent the PDA paid; records `oracle_mode` (Mock windows are admin-priced demo markets) |
| `resolve_risk_window` | anyone, after `end_ts` | YES iff an ADL event was triggered (by `liquidate`) at `start_ts <= window_first_adl_ts < end_ts`, independent of when `adl_step` / resolve run; CPIs `resolve_market` signed by PDA |
| `claim_test_usdc` | anyone (devnet) | mints 1,000 test USDC per wallet every 12 h; only works for a mint whose authority was handed to the data-less `["faucet", mint]` PDA (`create-usdc --faucet`), cooldown in `FaucetClaim` `["faucet_claim", mint, claimer]` |
| `update_risk_addon` | anyone, rate-limited | reads TWAP of implied probability (only once samples cover the full `TWAP_WINDOW`), moves `mm_addon_bps` toward target by ≤ `MAX_ADDON_STEP_BPS` |

## 4. Math (identical in `packages/core` and `programs/astraea/src/math`)

### 4.1 Positions
`pnl = side · size · (mark − entry)`; `equity = margin + pnl − funding_owed`;
`funding_owed = side · size · (funding_index − last_funding_index)`.
`maintenance = |size| · mark · (mm_base_bps + mm_addon_bps) / 1e4`. Bankruptcy price = price where equity = 0.

Funding (skew-based; the venue is oracle-priced, so there is no mark/index premium):
`skew = (OI_long − OI_short) / (OI_long + OI_short)`,
`Δfunding_index = price · FUNDING_MAX_BPS_PER_HOUR · skew · dt / (1e4 · 3600)`, truncated toward zero.
Accrued by `open_position`, `modify_position`, `close_position` and `liquidate` before they change open
interest (not during an ADL event, when the market is halted). The heavier side pays the lighter one, so
the venue never pays out more funding than it collects.

### 4.2 ADL candidates
Profitable positions on the **opposite side** of the bankrupt position, `pnl > 0`.
`leverage_i = notional_i / max(equity_i, 1)`.

### 4.3 QUEUE (industry baseline)
`score_i = (pnl_i / margin_i) · leverage_i` (fixed-point). Sort desc, tie → pubkey bytes asc.
Walk the list; take `t_i = min(pnl_i, shortfall_remaining)` from each by reducing its size at mark until
covered. This reproduces "hit the biggest winners first".

### 4.4 PRO_RATA_RISK (risk-aware pro-rata)
Weights `w_i = pnl_i · leverage_i`. Water-filling with caps `t_i ≤ pnl_i`:
1. `S = shortfall`, active set `A` = all candidates.
2. `t_i = S · w_i / Σ_{A} w_j` (integer, floor).
3. Any `t_i > pnl_i` → set `t_i = pnl_i`, remove from `A`, subtract from `S`, repeat.
4. Distribute rounding dust (≤ |A| units) to largest weights, deterministic order.
Result: `Σ t_i == shortfall` exactly when `Σ pnl_i ≥ shortfall`.

### 4.5 Insufficient profit
If `Σ pnl_i < shortfall`: take all `pnl_i`, record `socialized_loss = shortfall − Σ pnl_i`, emit event.

### 4.6 Risk engine
- Implied probability `p` from the pm-AMM YES price; `p̄` = TWAP over `TWAP_WINDOW` (default 30 min),
  sampled by the keeper into the `RiskWindow` ring buffer.
- Target add-on: `addon* = MM_ADDON_MAX_BPS · clamp((p̄ − P0) / (1e6 − P0), 0, 1)`, `P0` = 2% default.
- Applied: `mm_addon_bps` moves toward `addon*` by at most `MAX_ADDON_STEP_BPS` per `ADDON_STEP_SECS`.
- Insurance fee share: `fee_ins = FEE_INS_BASE + (FEE_INS_MAX − FEE_INS_BASE) · clamp(...)` same shape.
- Manipulation: moving `p̄` requires sustained capital in a decaying-liquidity AMM for 30 min, and the
  effect is capped and slowed. The add-on applies to all positions equally (no targeted liquidation).
  `sample_twap` rejects same-transaction / same-second sandwiches (top-level only, no pm-AMM
  instruction in the transaction, pm-AMM untouched in the current second), and `update_risk_addon`
  requires the samples to cover the whole `TWAP_WINDOW` (`addon_twap`), so a fresh window cannot move
  margins until 30 min of history exists.

### 4.7 Replay
`replay(fixture) → {per_rule: {taken_by_position[], total_taken, overshoot, socialized}}`.
Deterministic, no clock, no RNG. Fixtures: synthetic cascades + any public 10/10 data we can obtain legally.

## 5. pm-AMM integration

- Use the Solana pm-AMM program (third-party, Anchor; see DOCS). CPI: `initialize_market`,
  `deposit_liquidity` (protocol seed), `resolve_market` (PDA-signed). Traders use `swap_yes_no` /
  `mint_pair` / `redeem_pair` / `claim_winnings` directly or via the Astraea UI.
- If the bounty requires a specific PREDICT deployment, swap the program ID in config; interface is the
  same IDL.
- Liquidity decays with `L_eff = L_0·√(T−t)`, which suits 24h windows.

## 6. Keeper (`apps/keeper`)

Loops: price watch → `liquidate` candidates → `adl_step` until cursor done → window rollover/resolve →
TWAP sampling → `update_risk_addon`. Idempotent, safe to run multiple instances.

Price watch: Pyth markets get a fresh Hermes update posted when the shard feed is older than
`MAX_PRICE_AGE − 10 s`; Hermes needs a Pyth API key since 2026-08-26 (`--pyth-api-key-file <path>`,
read at runtime, never stored). Opt-in `--mock-feed coinbase` keeps MOCK markets whose oracle authority
is the keeper wallet fresh with the free public spot price (Coinbase, Kraken for JUP, each cross-checked
against the other exchange; a >5% disagreement is never published). This is the default, keyless setup.

Bring-up: `pnpm bootstrap-devnet --keypair <path>` deploys the program, creates test USDC with the
faucet, initialises the 15 markets of config `marketCatalog` (SOL, BTC, ETH, HYPE, XRP, SUI, DOGE, ZEC,
TRUMP, JUP, JTO, PYTH, RAY, WIF, PENGU; rule per market) on the free spot feed (`--oracle pyth` for Pyth with
an API key), opens window #1 on each and runs the read-only smoke test. Idempotent; `--dry-run` prints the
SOL needed.

## 7. Web (`apps/web`)

`/trade` (open/close, live margin incl. add-on) · `/ledger` (live ADL ranks, your rank, rule per market) ·
`/risk` (current ADL-risk market, buy YES/NO, LP deposit / residuals / withdraw, redeem YES+NO pairs, history) · `/replay` (side-by-side allocation chart) · `/stats` (traction read from chain: faucet wallets,
traders, risk-market txs and LPs per window) · "Get 1,000 test USDC" faucet button on `/trade` ·
disclaimer bar (devnet, test funds, not financial advice).

## 8. Risks

| Risk | Mitigation |
|---|---|
| pm-AMM authority model blocks PDA resolution | Phase 0 check; fallback: wrap with a thin Astraea resolver program that is the authority |
| Compute limits on ADL | Batched cursor, ≤ N positions per ix |
| Pyth devnet feed availability | Hermes needs a paid/trial API key since 2026-08-26, so markets default to MOCK oracles fed by the keeper from free Coinbase / Kraken spot (cross-checked); `--oracle pyth` + `--pyth-api-key-file` when a key exists |
| One-week official build window unknown | Build now, polish inside the window |
| Signal manipulation | TWAP + cap + rate limit + equal application |
