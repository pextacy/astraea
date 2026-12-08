<p align="center">
  <img src="apps/web/public/brand/astraea-logo.svg" alt="Astraea" height="72" />
</p>

<p align="center"><b>Perpetuals where deleveraging risk is public, priced and hedgeable.</b><br/>
Solana devnet · Perps and Prediction Markets hackathon</p>

<p align="center">
  <a href="https://astraea-ten.vercel.app">Live demo</a> ·
  <a href="https://explorer.solana.com/address/BscgHPBcPdy1rSqAFxo3z8fv5UBWXGmQRpHqqit94tvh?cluster=devnet">Program on devnet</a> ·
  <a href="https://astraea-ten.vercel.app/replay/">Crash replay</a> ·
  <a href="https://astraea-ten.vercel.app/ledger/">ADL ledger</a>
</p>

---

## The problem

When a crash leaves positions bankrupt and the insurance fund runs dry, a perp venue **auto-deleverages
(ADL)**: it closes profitable traders' positions to cover the hole. On 10 Oct 2025 about $19B of positions
were liquidated in a day, and Gauntlet's analysis argues the standard "Queue" ADL took ~$650M from winners
on one venue, roughly 28× the bad debt it had to cover.

A winning trader today cannot **see** their place in the ADL queue, cannot **price** the chance of being
deleveraged, and cannot **hedge** it.

## What Astraea does

| | |
|---|---|
| **Public ADL ledger** | Every position's ADL rank is computed on chain and shown live. Each market picks its rule: `QUEUE` or risk-aware `PRO_RATA_RISK`. One deterministic formula, shared by the Rust program and the TypeScript simulator (golden vectors keep them bit-identical). |
| **ADL-risk markets on the pm-AMM** | Every perp market has a rolling 24h YES/NO market: *"Will ADL trigger on SOL-PERP before t?"* Traders high in the queue buy YES as insurance. The market resolves from the program's own `adl_count`; no human picks the outcome. |
| **A risk engine that listens** | The TWAP of the implied ADL probability raises maintenance margin and the insurance share of fees, capped and rate-limited, so the venue de-risks *before* the cascade and a price spike cannot move margins. |
| **Crash replay** | Replays a liquidation cascade deterministically and compares what each rule takes from each winner. |

The prediction market is the venue's forward-looking solvency signal **and** its traders' insurance: perps and
prediction markets in one loop.

## Results from the replay

`pnpm replay --all` on the three bundled cascades (USDC taken from profitable traders):

| Cascade | Queue (full close) | Queue | Pro-rata risk | **Astraea** |
|---|---:|---:|---:|---:|
| Gap crash | 82,300.00 | 22,177.00 | 22,177.00 | **0.00** |
| Short squeeze | 36,500.00 | 10,677.50 | 10,677.50 | **877.50** |
| Thin winners | 14,000.00 + 15,838.50 socialised | 13,999.99 + 11,838.50 socialised | 13,999.99 + 11,838.50 socialised | **10,838.50**, nothing socialised |

Astraea raises margin while the market prices a crash, so fewer positions go bankrupt and the shortfall ADL has
to cover shrinks or disappears.

## Live on devnet

- Program: `BscgHPBcPdy1rSqAFxo3z8fv5UBWXGmQRpHqqit94tvh`
- 15 markets: SOL, BTC, ETH, HYPE, XRP, SUI, DOGE, ZEC, TRUMP, JUP, JTO, PYTH, RAY, WIF, PENGU, each with its
  own ADL rule, insurance fund and open 24h risk window.
- Test USDC comes from an on-chain faucet (1,000 per wallet every 12h). It has no value.
- Prices: the keeper publishes free public spot prices (Coinbase, Kraken for JUP), cross-checks the two
  exchanges and refuses to publish when they disagree by more than 5%. The program rejects any price older
  than 30 seconds. Pyth is supported (`--oracle pyth`) when an API key is available.

## Run it

```bash
pnpm install
pnpm web                                   # UI on http://localhost:3000, reads devnet
pnpm replay --all                          # offline crash replay, every rule
pnpm test                                  # TypeScript suite (vitest)
pnpm test:rust                             # program math + litesvm tests
```

Your own deployment (devnet SOL only, everything else is free):

```bash
pnpm bootstrap-devnet --keypair <path>     # deploy, test USDC, 15 markets, risk windows, smoke test
pnpm keeper --keypair <path>               # prices, liquidations, ADL, windows, TWAP
```

Read-only CLIs: `pnpm status`, `positions`, `windows`, `adl-events`, `funding`, `insurance`, `health`,
`adl-sim`, `snapshot`, `preflight`. `pnpm help-cli` lists them all.

## How it is built

```
programs/astraea   Anchor program: markets, isolated margin, liquidation, batched ADL with a cursor,
                   insurance fund, risk windows (CPI into the pm-AMM, program PDA is the market authority)
packages/core      pure, fixed-point TypeScript: ADL allocation, risk engine, funding, replay
apps/keeper        untrusted bot: price feed, liquidations, ADL steps, window rollover, TWAP sampling
apps/web           Next.js static app: trade, markets, ledger, risk, replay, portfolio, stats, tools
tests/             vitest suite; Rust tests live next to the program
```

Invariants the code is built around:

1. **Fixed point only** in every money path (price 1e6, probability 1e6 = 100%). No floats.
2. **ADL conservation**: the amount deleveraged equals the bad debt, never more; anything left is socialised
   explicitly and logged.
3. **One formula, two implementations**: Rust and TypeScript produce identical outputs on shared vectors.
4. **Oracle hygiene**: stale or wide prices are rejected; an ADL event is frozen at the price that opened it.
5. **Bounded signal**: the margin add-on uses a TWAP, is capped and moves at most one step per interval.
6. **Derived resolution**: a risk market resolves YES only if an ADL event was triggered inside its window.
7. **Deterministic ranking**: ties break on position pubkey bytes.
8. **Anyone can crank**: every keeper action is safe when called by anyone.

## Disclaimer

Devnet only, test collateral only. Not financial advice, and not a real-money venue.
