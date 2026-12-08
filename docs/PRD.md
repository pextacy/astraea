# PRD: Astraea, deleveraging you can see, price and hedge

| | |
|---|---|
| Hackathon | **Perps and Prediction Markets** (Solana Foundation) |
| Link | https://hackathons.solana.com/hackathons/perps-and-prediction-markets |
| Deadline | 2026-12-05 21:00 UTC (Istanbul: 2026-12-06 00:00) |
| Prize pool | $101,000: main track $50,000 / $30,000 / $20,000 + sponsor bounties |
| Tracks entered | **Main track** (all submissions) + **Best use of the pm-AMM by PREDICT** (sponsor bounty). Up to 3 sponsor tracks may be picked per submission. |

---

## 1. Problem

Perpetual futures are crypto's largest market. When a crash leaves positions bankrupt and the insurance fund
is short, venues **auto-deleverage (ADL)**: they forcibly close profitable traders' positions to cover the
hole.

- On **10 Oct 2025**, roughly **$19B** of positions were liquidated in one day.
- Gauntlet CEO Tarun Chitra's 95-page paper argues that the decade-old **Queue** ADL algorithm used by a major
  venue took **~$650M** from profitable traders, **~28×** more than the bad debt it needed to cover,
  concentrating losses on the biggest winners. He proposes a **risk-aware pro-rata** algorithm and frames an
  **ADL trilemma**: solvency, fairness, revenue. (The venue disputed the analysis.)
- Whatever the right algorithm is, three facts hold today:
  1. **Opaque**: traders don't see their live ADL rank or which rule will hit them.
  2. **Unpriced**: nobody can say "there is a 7% chance ADL triggers on SOL-PERP in the next 24h".
  3. **Unhedgeable**: the traders most exposed (big, profitable, levered) have no instrument to insure it.

Losing a winning trade to ADL during a crash is a real risk for perp traders, and today venues neither show it
nor price it.

## 2. Solution

Astraea is a perps venue on Solana that treats ADL as a first-class, public, tradable risk.

| Pillar | What it does |
|---|---|
| **Public ADL ledger** | Live onchain ADL rank for every position. Per-market rule: `QUEUE` or `PRO_RATA_RISK`. Deterministic formula shared by program, keeper and simulator. |
| **ADL-risk markets (pm-AMM)** | Rolling 24h binary markets per perp market: *Will ADL trigger on SOL-PERP before t?* Queue-exposed traders buy YES as insurance; LPs earn fees. Built on the Solana pm-AMM, which is designed for prediction markets whose liquidity must decay toward expiry. |
| **Market-aware risk engine** | The TWAP of the implied ADL probability adds a bounded maintenance-margin surcharge and raises the insurance-fund fee share. The venue de-risks *before* the cascade. |
| **Crash replay** | Replays a liquidation cascade deterministically and shows, side by side, how much Queue vs pro-rata vs Astraea takes from each winner. |

**Why it is new:** prediction markets and perps are usually separate products. Astraea makes the prediction
market the perp venue's forward-looking solvency oracle *and* its traders' insurance, the two halves of this
hackathon's theme, wired into one loop.

## 3. Users

| User | Pain | Astraea gives |
|---|---|---|
| Profitable, levered perp traders | Silent ADL at the worst moment | Live rank, rule transparency, YES insurance |
| Market makers / LPs | No way to monetise tail-risk views | Fees on ADL-risk markets |
| Perp venue operators & researchers | ADL design is guesswork | Replay tool + published, testable allocation |
| Prediction-market traders | Few markets with real, verifiable resolution | Markets that resolve from program state, not a human |

## 4. Scope for the hackathon

**In:** one or two perp markets (SOL-PERP, optionally BTC-PERP) on devnet with test USDC; isolated margin;
Pyth prices; liquidation + insurance fund + batched ADL; both ADL rules; rolling 24h ADL-risk markets via the
pm-AMM; risk-engine surcharge; ledger UI; crash replay.

**Out:** mainnet, real money, cross-margin portfolios, order book (a vAMM/oracle-priced model is enough),
token launch, any AI in pricing or risk.

## 5. Goals

- **G1** Liquidation → insurance shortfall → ADL works on devnet end-to-end, both rules.
- **G2** Conservation holds: deleveraged amount equals shortfall in every run.
- **G3** At least one ADL-risk market created, traded and **resolved from program state** on devnet.
- **G4** Risk surcharge visibly responds to the implied-probability TWAP, within caps.
- **G5** Crash replay shows Queue vs pro-rata vs Astraea allocation on a fixture cascade.
- **G6** pm-AMM bounty: real devnet activity on Astraea risk markets (trades, LPs). The bounty is judged on
  traction.

## 6. Judging alignment

Main-track judges (selected by the Solana Foundation) review every submission and score 1–10.

| What judges look for | How Astraea answers |
|---|---|
| Fit with the theme | Perps **and** prediction markets in one mechanism |
| Real problem | 10/10 ADL debate, documented with sources |
| Technical depth | Anchor program, CPI into pm-AMM, batched ADL, Pyth hygiene, golden-vector parity |
| Working demo | Devnet deployment + live UI + replay |
| Originality | Prediction market as solvency oracle and ADL insurance |

pm-AMM bounty: judged on onchain traction → seed the markets, invite traders, publish volume in the video.

## 7. Success metrics (shown in the demo)

ADL overshoot vs shortfall per rule on the replay · number of resolved risk markets · YES insurance payout to
a deleveraged trader · surcharge level over time vs implied probability · devnet trades/LPs on risk markets.

## 8. Risks and honesty

- The pm-AMM program is third-party; its `resolve_market` is authority-only → Astraea PDA must be the
  authority (verify feasible in Phase 0).
- Market manipulation of the signal → TWAP, caps, rate limits (PLAN §4).
- Devnet only; no real funds. Not financial advice.
