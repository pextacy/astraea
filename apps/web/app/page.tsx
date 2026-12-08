import Link from "next/link";
import { LiveStrip } from "@/components/LiveStrip";
import { GettingStarted } from "@/components/GettingStarted";

const FEATURES = [
  {
    title: "ADL ledger",
    href: "/ledger",
    cta: "Open the ledger",
    body: "Every open position ranked under its market's ADL rule (Queue or pro-rata by risk), read from chain and refreshed live.",
  },
  {
    title: "ADL-risk markets",
    href: "/risk",
    cta: "View risk markets",
    body: "24-hour YES/NO markets on whether ADL triggers on a perp. Buy YES to insure a winning position. The program settles them from its own ADL counter.",
  },
  {
    title: "Margin that reads the market",
    href: "/trade",
    cta: "Trade",
    body: "The 30-minute average YES price raises maintenance margin and the insurance share of fees, capped at 3% and moving at most 0.25% every 5 minutes.",
  },
  {
    title: "Crash replay",
    href: "/replay",
    cta: "Run a replay",
    body: "Run one liquidation cascade under four ADL rules and compare how much each takes from winners, how far it overshoots and what it leaves uncovered.",
  },
] as const;

/** Illustrative Queue-rule allocation: 9,840 + 8,120 + 4,217 = 22,177 USDC shortfall. */
const QUEUE = [
  { rank: 1, owner: "7xKq…3fA2", pnl: "+9,840", lev: "12.0x", taken: "9,840" },
  { rank: 2, owner: "4mPd…Q81c", pnl: "+8,120", lev: "9.5x", taken: "8,120" },
  { rank: 3, owner: "Hn2e…tT7w", pnl: "+6,905", lev: "8.0x", taken: "4,217" },
  { rank: 4, owner: "9bWr…L0pe", pnl: "+5,310", lev: "6.0x", taken: null },
  { rank: 5, owner: "Ce4u…mN9s", pnl: "+3,775", lev: "4.5x", taken: null },
  { rank: 6, owner: "2fLa…Vy6d", pnl: "+1,960", lev: "3.0x", taken: null },
] as const;
const CUT_AFTER = 3;

function ExampleQueue() {
  return (
    <figure className="queue" aria-labelledby="queue-title" style={{ margin: 0 }}>
      <div className="queue-head">
        <span id="queue-title" className="queue-title">
          Example ADL queue · SOL-PERP short winners
        </span>
        <span className="queue-meta">Queue rule</span>
      </div>
      <table className="queue-table">
        <thead>
          <tr>
            <th scope="col">Rank</th>
            <th scope="col">Owner</th>
            <th scope="col">Unrealised PnL</th>
            <th scope="col">Leverage</th>
            <th scope="col">Taken by ADL</th>
          </tr>
        </thead>
        <tbody>
          {QUEUE.map((r) => (
            <QueueRow key={r.rank} row={r} />
          ))}
        </tbody>
      </table>
      <figcaption className="queue-foot">
        Longs went bankrupt and the insurance fund ran dry. The 22,177 USDC shortfall is taken from winning shorts in rank order; everyone below the line keeps
        their profit. The ledger shows this order live for every market.
      </figcaption>
    </figure>
  );
}

function QueueRow({ row }: { row: (typeof QUEUE)[number] }) {
  return (
    <>
      <tr className={row.taken ? "hit" : "safe"}>
        <td className="num">{row.rank}</td>
        <td className="mono">{row.owner}</td>
        <td className="num">{row.pnl}</td>
        <td className="num">{row.lev}</td>
        <td className={row.taken ? "num taken" : "num"}>{row.taken ?? ""}</td>
      </tr>
      {row.rank === CUT_AFTER && (
        <tr className="queue-cut">
          <td colSpan={5}>
            <div className="queue-cut-line">Shortfall of 22,177 USDC covered here</div>
          </td>
        </tr>
      )}
    </>
  );
}

export default function HomePage() {
  return (
    <div className="landing">
      <section className="hero">
        <div>
          <p className="hero-kicker">Perpetual futures on Solana</p>
          <h1 className="hero-title">Know your place in the deleveraging queue.</h1>
          <p className="hero-lede">
            When an insurance fund can&apos;t cover bad debt, perp venues close profitable positions to make up the difference. That is auto-deleveraging (ADL).
            Astraea publishes the order on chain, prices the chance it happens and lets you hedge it.
          </p>
          <div className="hero-actions">
            <Link href="/trade" className="btn btn-primary">
              Start trading
            </Link>
            <Link href="/ledger" className="btn btn-ghost">
              See the ADL ledger
            </Link>
          </div>
        </div>
        <ExampleQueue />
      </section>

      <GettingStarted />

      <section aria-labelledby="features-title">
        <div className="section-head">
          <h2 id="features-title" className="section-title">
            What you can do here
          </h2>
        </div>
        <div className="features">
          {FEATURES.map((f) => (
            <article key={f.title} className="feature">
              <h3 className="feature-title">{f.title}</h3>
              <p className="feature-body">{f.body}</p>
              <Link href={f.href} className="feature-link">
                {f.cta}
              </Link>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="markets-title">
        <div className="section-head">
          <h2 id="markets-title" className="section-title">
            Markets
          </h2>
          <Link href="/markets">All markets</Link>
        </div>
        <LiveStrip />
      </section>
    </div>
  );
}
