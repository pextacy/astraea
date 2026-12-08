"use client";
// /stats: traction read straight from devnet (no indexer, no backend). Every number is a count or
// a sum over program accounts, so anyone can re-derive it with getProgramAccounts.
import { useMemo } from "react";
import { PublicKey } from "@solana/web3.js";
import { pmAmmPdasForMarket, pmAuthorityPda } from "@/lib/pda";
import { POLL_MS } from "@/lib/config";
import { fmtUsdc, fmtSize } from "@/lib/format";
import { useProgram, usePoll } from "@/lib/hooks";
import { PM_AMM_PROGRAM } from "@/lib/program";
import { big, toMarketView, toPositionView, toRiskWindowView, type MarketView, type RiskWindowView } from "@/lib/accounts";
import { Address, Badge, Button, Card, Empty, Notice, PageHeader, Spinner, Stat, StatGrid } from "@/components/ui";
import { downloadText, stamp, toJson } from "@/lib/csv";
import { StatsHistory, type TractionPoint } from "./StatsHistory";

/** pm-AMM LpPosition: disc 8 | owner 32 | market 32 | ... (145 bytes). */
const PM_LP_POSITION_SIZE = 145;
const PM_LP_OWNER_OFFSET = 8;
const PM_AUTHORITY = pmAuthorityPda();
/** getSignaturesForAddress page size; counts above it are shown as "1000+". */
const SIG_LIMIT = 1_000;

interface WindowStats {
  window: RiskWindowView;
  symbol: string;
  txCount: number;
  lpCount: number;
}

interface Traction {
  markets: MarketView[];
  faucetWallets: number;
  faucetClaimed: bigint;
  positions: number;
  openPositions: number;
  traders: number;
  insuranceFeesIn: bigint;
  /** Insurance fund balance per market address (base58). */
  insuranceByMarket: Map<string, bigint>;
  windows: WindowStats[];
  /** Top owners by realised PnL summed over their position accounts. */
  leaders: Leader[];
  fetchedAt: number;
}

interface Leader {
  owner: string;
  realized: bigint;
  adlTaken: bigint;
  positions: number;
  open: number;
}

const LEADERS = 10;

export function StatsView() {
  const { program, connection } = useProgram();
  const q = usePoll<Traction>(
    "traction",
    async () => {
      const [mkts, poss, claims, wins, funds] = await Promise.all([
        program.account.market.all(),
        program.account.position.all(),
        program.account.faucetClaim.all().catch(() => []),
        program.account.riskWindow.all(),
        program.account.insuranceFund.all(),
      ]);
      const markets = mkts.map((m) => toMarketView(m.publicKey, m.account));
      const symbolOf = new Map<string, string>(markets.map((m) => [m.address.toBase58(), m.symbol]));
      const positions = poss.map((p) => toPositionView(p.publicKey, p.account));
      const traders = new Set(positions.map((p) => p.owner.toBase58()));
      // One scan for every user LP position (owner + market only), grouped by pm-AMM market,
      // instead of one getProgramAccounts per window. The protocol's seed liquidity (owned by
      // the pm_authority PDA) is not a user LP.
      const lpsByMarket = new Map<string, number>();
      const lpAccounts = await connection
        .getProgramAccounts(PM_AMM_PROGRAM, {
          commitment: "confirmed",
          dataSlice: { offset: PM_LP_OWNER_OFFSET, length: 64 },
          filters: [{ dataSize: PM_LP_POSITION_SIZE }],
        })
        .catch(() => []);
      for (const { account } of lpAccounts) {
        if (new PublicKey(account.data.subarray(0, 32)).equals(PM_AUTHORITY)) continue;
        const pm = new PublicKey(account.data.subarray(32, 64)).toBase58();
        lpsByMarket.set(pm, (lpsByMarket.get(pm) ?? 0) + 1);
      }
      const windows = await Promise.all(
        wins
          .map((w) => toRiskWindowView(w.publicKey, w.account))
          .sort((a, b) => (a.endTs < b.endTs ? 1 : -1))
          .map(async (window): Promise<WindowStats> => {
            // User activity only. The keeper's sample_twap and resolve_risk_window reference the
            // pm-AMM market but never the YES mint; every trader action (swap, mint/redeem pair,
            // claim, LP deposit/withdraw) does. The one protocol tx on the mint is open_risk_window.
            const sigs = await connection
              .getSignaturesForAddress(pmAmmPdasForMarket(window.pmMarket).yesMint, { limit: SIG_LIMIT }, "confirmed")
              .catch(() => []);
            return {
              window,
              symbol: symbolOf.get(window.market.toBase58()) ?? "?",
              txCount: Math.max(0, sigs.filter((s) => s.err === null).length - 1),
              lpCount: lpsByMarket.get(window.pmMarket.toBase58()) ?? 0,
            };
          }),
      );
      return {
        markets,
        faucetWallets: claims.length,
        faucetClaimed: claims.reduce((s, c) => s + big((c.account as { totalClaimed: unknown }).totalClaimed as bigint), 0n),
        positions: positions.length,
        openPositions: positions.filter((p) => p.size > 0n).length,
        traders: traders.size,
        insuranceFeesIn: funds.reduce((s, f) => s + big((f.account as { totalFeesIn: unknown }).totalFeesIn as bigint), 0n),
        insuranceByMarket: new Map(
          funds.map((f) => {
            const a = f.account as { market: PublicKey; balance: unknown };
            return [a.market.toBase58(), big(a.balance as bigint)] as const;
          }),
        ),
        windows,
        leaders: (() => {
          const by = new Map<string, Leader>();
          for (const p of positions) {
            const k = p.owner.toBase58();
            const l = by.get(k) ?? { owner: k, realized: 0n, adlTaken: 0n, positions: 0, open: 0 };
            l.realized += p.realizedPnl;
            l.adlTaken += p.adlTakenTotal;
            l.positions += 1;
            if (p.size > 0n) l.open += 1;
            by.set(k, l);
          }
          return [...by.values()].sort((a, b) => (a.realized === b.realized ? a.owner.localeCompare(b.owner) : a.realized > b.realized ? -1 : 1)).slice(0, LEADERS);
        })(),
        fetchedAt: Date.now(),
      };
    },
    POLL_MS * 6,
  );

  const t = q.data;
  const point: TractionPoint | null = useMemo(
    () =>
      t
        ? {
            t: t.fetchedAt,
            oiNotional: t.markets.reduce((a, m) => a + (Number(m.openInterestLong + m.openInterestShort) / 1e6) * (Number(m.lastPrice) / 1e6), 0),
            insurance: [...t.insuranceByMarket.values()].reduce((a, b) => a + Number(b) / 1e6, 0),
            openPositions: t.openPositions,
            traders: t.traders,
          }
        : null,
    [t],
  );
  const riskTxs = t ? t.windows.reduce((s, w) => s + w.txCount, 0) : 0;
  const riskLps = t ? t.windows.reduce((s, w) => s + w.lpCount, 0) : 0;
  const resolved = t ? t.windows.filter((w) => w.window.resolved).length : 0;
  const resolvedYes = t ? t.windows.filter((w) => w.window.resolved && w.window.outcomeYes).length : 0;

  return (
    <div>
      <PageHeader title="Stats">
        Account and transaction counts for Astraea and the pm-AMM, read directly from chain.
      </PageHeader>
      <div className="stack">
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <Button variant="ghost" disabled={q.loading} onClick={() => void q.refresh()}>
            {q.loading ? "Reading..." : "Refresh"}
          </Button>
          <Button
            variant="ghost"
            disabled={!t}
            onClick={() => t && downloadText(`astraea-traction-${stamp()}.json`, toJson({ ...t, insuranceByMarket: Object.fromEntries(t.insuranceByMarket) }), "application/json")}
          >
            Export JSON
          </Button>
          {t && <span className="muted" style={{ fontSize: 13 }}>Updated {new Date(t.fetchedAt).toLocaleTimeString()}</span>}
        </div>
        {q.error && <Notice tone="error">Failed to load: {q.error}</Notice>}
        {!t && !q.error && <Spinner label="Reading chain" />}
        {t && (
          <>
            <StatsHistory point={point} />
            <Card title="Traders">
              <StatGrid>
                <Stat label="Wallets via faucet" value={t.faucetWallets.toString()} hint={`${fmtUsdc(t.faucetClaimed, 0)} claimed`} tone="gold" />
                <Stat label="Perp traders" value={t.traders.toString()} hint={`${t.positions} position accounts`} />
                <Stat label="Open positions" value={t.openPositions.toString()} />
                <Stat label="Fees to insurance" value={fmtUsdc(t.insuranceFeesIn, 2)} />
              </StatGrid>
            </Card>
            <Card title="ADL-risk markets (pm-AMM)">
              <StatGrid>
                <Stat label="Windows opened" value={t.windows.length.toString()} />
                <Stat label="Resolved" value={resolved.toString()} hint={`${resolvedYes} YES · ${resolved - resolvedYes} NO`} />
                <Stat label="User txs on risk markets" value={riskTxs.toString()} hint="swaps, mints, redeems, claims, LP; keeper and seed txs excluded" tone="gold" />
                <Stat label="User LP positions" value={riskLps.toString()} hint="protocol seed liquidity excluded" />
              </StatGrid>
              {t.windows.length === 0 ? (
                <Empty>No risk window has been opened on this cluster yet.</Empty>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Market</th>
                        <th>Window</th>
                        <th>pm-AMM market</th>
                        <th>Status</th>
                        <th className="num">Txs</th>
                        <th className="num">LPs</th>
                      </tr>
                    </thead>
                    <tbody>
                      {t.windows.map((w) => (
                        <tr key={w.window.address.toBase58()}>
                          <td>{w.symbol}</td>
                          <td>#{w.window.windowId.toString()}</td>
                          <td>
                            <Address value={w.window.pmMarket} />
                          </td>
                          <td>
                            {w.window.resolved ? (
                              <Badge tone={w.window.outcomeYes ? "neg" : "pos"}>{w.window.outcomeYes ? "YES (ADL)" : "NO"}</Badge>
                            ) : (
                              <Badge tone="gold">open</Badge>
                            )}
                          </td>
                          <td className="num">{w.txCount >= SIG_LIMIT ? `${SIG_LIMIT}+` : w.txCount}</td>
                          <td className="num">{w.lpCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
            <Card title="Leaderboard: realised PnL">
              {t.leaders.length === 0 ? (
                <Empty>No positions yet.</Empty>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Trader</th>
                        <th className="num">Realised PnL</th>
                        <th className="num">Taken by ADL</th>
                        <th className="num">Positions (open)</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {t.leaders.map((l, i) => (
                        <tr key={l.owner}>
                          <td className="num">{i + 1}</td>
                          <td>
                            <Address value={l.owner} />
                          </td>
                          <td className={`num ${l.realized > 0n ? "pos" : l.realized < 0n ? "neg" : ""}`}>{fmtUsdc(l.realized)}</td>
                          <td className="num">{l.adlTaken > 0n ? fmtUsdc(l.adlTaken) : ""}</td>
                          <td className="num">
                            {l.positions} ({l.open})
                          </td>
                          <td>
                            <a href={`/portfolio/?owner=${l.owner}`}>Portfolio</a>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="muted" style={{ fontSize: 12, marginTop: 8 }}>Test funds. Realised PnL is what closes, reductions and ADL booked on each position account.</p>
            </Card>
            <Card title="Perp markets">
              {t.markets.length === 0 ? (
                <Empty>No market initialised yet.</Empty>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Market</th>
                        <th>ADL rule</th>
                        <th className="num">Positions</th>
                        <th className="num">OI long</th>
                        <th className="num">OI short</th>
                        <th className="num">ADL events</th>
                        <th className="num">Insurance</th>
                        <th className="num">Taken by ADL</th>
                        <th className="num">Socialised</th>
                      </tr>
                    </thead>
                    <tbody>
                      {t.markets.map((m) => (
                        <tr key={m.address.toBase58()}>
                          <td>{m.symbol}</td>
                          <td>{m.adlRule === "QUEUE" ? "Queue" : "Pro-rata (risk)"}</td>
                          <td className="num">{m.positionCount.toString()}</td>
                          <td className="num">{fmtSize(m.openInterestLong)}</td>
                          <td className="num">{fmtSize(m.openInterestShort)}</td>
                          <td className="num">{m.adlCount.toString()}</td>
                          <td className="num">{t.insuranceByMarket.has(m.address.toBase58()) ? fmtUsdc(t.insuranceByMarket.get(m.address.toBase58())!, 0) : ""}</td>
                          <td className="num">{fmtUsdc(m.totalAdlTaken, 0)}</td>
                          <td className="num">{fmtUsdc(m.totalSocializedLoss, 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </>
        )}
      </div>
    </div>
  );
}
