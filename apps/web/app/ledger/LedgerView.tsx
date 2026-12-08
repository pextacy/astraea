"use client";

// /ledger: the public ADL ledger. Every open position ranked live under its market's rule,
// the connected wallet's rank highlighted, and the recent AdlExecuted / SocializedLoss feed.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Connection, PublicKey } from "@solana/web3.js";
import { CONNECTION_CONFIG } from "@/lib/rpcBatch";
import { describeError } from "@/lib/program";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { Side } from "@astraea/core";
import { MARKET_SYMBOLS, POLL_MS, RPC_URL, explorerUrl } from "@/lib/config";
import { loadRecentEvents, loadSnapshot, type EventCache, type LedgerEventRow, type LedgerSnapshot } from "./data";
import type { AdlCursorAccount, MarketAccount } from "./decode";
import { buildMarketBook, type MarketBook, type RankedRow, type SideBook } from "./ranking";
import { RULE_LABEL, fmt6, fmtBpsPct, fmtLeverage, fmtSigned6, fmtTs, parseQuote, shortKey } from "./format";
import s from "./ledger.module.css";
import { downloadText, stamp, toCsv, toJson } from "@/lib/csv";
import { useWatchlist } from "@/lib/watchlist";
import { RankAlert } from "./RankAlert";
import { RankTrail } from "./RankTrail";
import { copyText, readUrlParam, writeUrlParam } from "@/lib/prefs";

/** Events are heavier to fetch than accounts; refresh them every N account polls. */
const EVENT_POLL_EVERY = 3;
const MAX_EVENT_ROWS = 50;

function useLedgerConnection(): Connection {
  const ctx = useConnection() as { connection?: Connection };
  const fallback = useMemo(() => new Connection(RPC_URL, CONNECTION_CONFIG), []);
  return ctx.connection ?? fallback;
}

/** Connected wallet address, read only once connected (avoids provider-less warnings). */
function useWalletAddress(): string | null {
  const w = useWallet();
  if (!w.connected) return null;
  return w.publicKey ? w.publicKey.toBase58() : null;
}

function isValidPubkey(v: string): boolean {
  try {
    new PublicKey(v);
    return v.length >= 32;
  } catch {
    return false;
  }
}

/** Readable error text (rate limits and network failures in plain words, never raw JSON-RPC). */
function errMsg(e: unknown): string {
  return describeError(e);
}

export function LedgerView() {
  const connection = useLedgerConnection();
  const walletAddr = useWalletAddress();

  const [snap, setSnap] = useState<LedgerSnapshot | null>(null);
  const [events, setEvents] = useState<LedgerEventRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [watchInput, setWatchInput] = useState("");
  const [shortfallInput, setShortfallInput] = useState("");
  const [eventFilter, setEventFilter] = useState<string>("ALL");
  const [paused, setPaused] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [search, setSearch] = useState("");
  const [onlyWatched, setOnlyWatched] = useState(false);
  const watch = useWatchlist();
  const rowFilter = useMemo<RowFilter>(() => {
    const q = search.trim();
    const watched = new Set(watch.list);
    return {
      watched,
      toggle: watch.toggle,
      show: (owner: string, position: string) => (q === "" || owner.includes(q) || position.includes(q)) && (!onlyWatched || watched.has(owner)),
      active: q !== "" || onlyWatched,
    };
  }, [search, onlyWatched, watch.list, watch.toggle]);

  // Deep link: /ledger/?owner=<pubkey> highlights that owner's positions.
  useEffect(() => {
    const o = readUrlParam("owner");
    if (o) setWatchInput(o);
  }, []);

  const cacheRef = useRef<EventCache>(new Map());
  const tickRef = useRef(0);
  const busyRef = useRef(false);
  // After the first good snapshot, a failed refresh keeps it on screen; the next poll retries.
  const hadSnapRef = useRef(false);

  const refresh = useCallback(
    async (withEvents: boolean) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setLoading(true);
      try {
        const next = await loadSnapshot(connection, MARKET_SYMBOLS);
        setSnap(next);
        hadSnapRef.current = true;
        setError(null);
        setUpdatedAt(Date.now());
        if (withEvents && next.markets.length > 0) {
          try {
            // ADL events only exist on markets whose adl_count moved: scanning the others would only
            // read the keeper's price updates and burn the free RPC's rate limit.
            const withAdl = next.markets.filter((m) => m.adlCount > 0n).map((m) => m.address);
            const rows = withAdl.length > 0 ? await loadRecentEvents(connection, withAdl, cacheRef.current) : [];
            setEvents(rows.slice(0, MAX_EVENT_ROWS));
            setEventsError(null);
          } catch (e) {
            setEventsError(errMsg(e));
          }
        } else if (withEvents) {
          setEvents([]);
        }
      } catch (e) {
        if (!hadSnapRef.current) setError(errMsg(e));
      } finally {
        busyRef.current = false;
        setLoading(false);
      }
    },
    [connection],
  );

  useEffect(() => {
    let alive = true;
    tickRef.current = 0;
    void refresh(true);
    const id = setInterval(() => {
      if (!alive || paused || (typeof document !== "undefined" && document.hidden)) return;
      tickRef.current += 1;
      void refresh(tickRef.current % EVENT_POLL_EVERY === 0);
    }, POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [refresh, paused]);

  const watchTrim = watchInput.trim();
  const watchValid = watchTrim === "" || isValidPubkey(watchTrim);
  const highlight = useMemo(() => {
    const set = new Set<string>();
    if (walletAddr) set.add(walletAddr);
    if (watchTrim !== "" && watchValid) set.add(watchTrim);
    return set;
  }, [walletAddr, watchTrim, watchValid]);

  useEffect(() => {
    if (watchTrim === "" || watchValid) writeUrlParam("owner", watchTrim === "" ? null : watchTrim);
  }, [watchTrim, watchValid]);

  const shortfall = parseQuote(shortfallInput);
  const shortfallValid = shortfall !== null;

  const books = useMemo(() => {
    const out = new Map<string, MarketBook | null>();
    if (!snap) return out;
    for (const m of snap.markets) {
      if (m.lastPrice === 0n) {
        out.set(m.address.toBase58(), null);
        continue;
      }
      const positions = snap.positionsByMarket.get(m.address.toBase58()) ?? [];
      try {
        out.set(m.address.toBase58(), buildMarketBook(m, positions, shortfall ?? 0n));
      } catch (e) {
        out.set(m.address.toBase58(), { long: emptySide("LONG"), short: emptySide("SHORT"), errors: [errMsg(e)] });
      }
    }
    return out;
  }, [snap, shortfall]);

  const symbolOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of snap?.markets ?? []) map.set(m.address.toBase58(), m.symbol);
    return map;
  }, [snap]);

  const rankAlertOwners = useMemo(() => [...new Set([...(walletAddr ? [walletAddr] : []), ...watch.list])], [walletAddr, watch.list]);

  const shownEvents = (events ?? []).filter((r) => eventFilter === "ALL" || r.event.market.toBase58() === eventFilter);

  const exportRanks = () => {
    if (!snap) return;
    const rows: (string | bigint | number)[][] = [];
    for (const m of snap.markets) {
      const book = books.get(m.address.toBase58());
      if (!book) continue;
      for (const side of [book.long, book.short]) {
        for (const r of side.rows) {
          rows.push([m.symbol, m.adlRule, side.side, r.rank, r.position.address.toBase58(), r.position.owner.toBase58(), r.position.size, r.position.entryPrice, r.candidate.pnl, r.position.margin, r.leverage1e6, r.score, r.simulatedTake]);
        }
      }
    }
    const header = ["market", "rule", "side", "rank", "position", "owner", "size_1e6", "entry_price_1e6", "pnl_1e6", "margin_1e6", "leverage_1e6", "score", "simulated_take_1e6"];
    downloadText(`astraea-adl-ranks-${stamp()}.csv`, toCsv(header, rows));
  };

  const exportEvents = () => {
    const header = ["signature", "slot", "market", "kind", "event_id", "rank", "position", "owner", "taken_1e6", "size_reduced_1e6", "mark_price_1e6", "shortfall_remaining_1e6", "socialized_1e6", "ts"];
    const rows = shownEvents.map((r) => {
      const e = r.event;
      const sym = symbolOf.get(e.market.toBase58()) ?? e.market.toBase58();
      return e.kind === "AdlExecuted"
        ? [r.signature, r.slot, sym, e.kind, e.eventId, e.rank, e.position.toBase58(), e.owner.toBase58(), e.taken, e.sizeReduced, e.markPrice, e.shortfallRemaining, "", e.ts]
        : [r.signature, r.slot, sym, e.kind, e.eventId, "", "", "", e.covered, "", "", "", e.socialized, e.ts];
    });
    downloadText(`astraea-adl-events-${stamp()}.csv`, toCsv(header, rows));
  };

  const exportJson = () => {
    if (!snap) return;
    const markets = snap.markets.map((m) => {
      const book = books.get(m.address.toBase58());
      const side = (sb: SideBook | undefined) =>
        (sb?.rows ?? []).map((r) => ({
          rank: r.rank,
          position: r.position.address.toBase58(),
          owner: r.position.owner.toBase58(),
          size: r.position.size,
          entryPrice: r.position.entryPrice,
          pnl: r.candidate.pnl,
          margin: r.position.margin,
          leverage1e6: r.leverage1e6,
          score: r.score,
          simulatedTake: r.simulatedTake,
        }));
      return { symbol: m.symbol, address: m.address.toBase58(), rule: m.adlRule, lastPrice: m.lastPrice, adlCount: m.adlCount, long: side(book?.long), short: side(book?.short) };
    });
    downloadText(`astraea-adl-ledger-${stamp()}.json`, toJson({ slot: snap.slot, fetchedAt: new Date().toISOString(), simulatedShortfall: shortfall ?? 0n, markets }), "application/json");
  };

  const copyOwnerLink = async () => {
    const owner = watchTrim !== "" && watchValid ? watchTrim : walletAddr;
    if (!owner) return;
    const url = new URL(window.location.href);
    url.searchParams.set("owner", owner);
    if (await copyText(url.toString())) {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 1_500);
    }
  };

  return (
    <div className={s.page}>
      <header className={s.head}>
        <div>
          <h1 className={s.title}>ADL ledger</h1>
          <p className={s.lede}>
            Every open position, ranked live under its market&apos;s ADL rule. If one side goes bankrupt and the insurance
            fund can&apos;t cover it, profit is taken from the other side&apos;s winners in this order.
          </p>
        </div>
        <div className={s.status} aria-live="polite">
          <span className={loading ? s.dotBusy : error ? s.dotErr : s.dotOk} aria-hidden />
          {error ? "RPC error" : updatedAt ? `Updated ${new Date(updatedAt).toLocaleTimeString()}` : "Loading"}
          {snap ? <span className={s.muted}> · slot {snap.slot.toLocaleString()}</span> : null}
          <button type="button" className={s.btn} onClick={() => void refresh(true)} disabled={loading}>
            Refresh
          </button>
          <button type="button" className={s.btn} onClick={() => setPaused((p) => !p)} aria-pressed={paused}>
            {paused ? "Resume auto-refresh" : "Pause auto-refresh"}
          </button>
          <button type="button" className={s.btn} onClick={exportRanks} disabled={!snap}>
            Export ranks (CSV)
          </button>
          <button type="button" className={s.btn} onClick={exportJson} disabled={!snap}>
            Snapshot (JSON)
          </button>
        </div>
      </header>

      <section className={s.controls} aria-label="Ledger controls">
        <label className={s.field}>
          <span>Highlight owner</span>
          <input
            className={watchValid ? s.input : `${s.input} ${s.inputBad}`}
            placeholder={walletAddr ? `Connected: ${shortKey(walletAddr)}` : "Wallet address (or connect a wallet)"}
            value={watchInput}
            onChange={(e) => setWatchInput(e.target.value)}
            spellCheck={false}
          />
        </label>
        <label className={s.field}>
          <span>Simulate shortfall (USDC)</span>
          <input
            className={shortfallValid ? s.input : `${s.input} ${s.inputBad}`}
            placeholder="e.g. 2500"
            inputMode="decimal"
            value={shortfallInput}
            onChange={(e) => setShortfallInput(e.target.value)}
          />
        </label>
        <label className={s.field}>
          <span>Find position or owner</span>
          <input className={s.input} placeholder="Any part of an address" value={search} onChange={(e) => setSearch(e.target.value)} spellCheck={false} />
        </label>
        <label className={s.hint} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={onlyWatched} onChange={(e) => setOnlyWatched(e.target.checked)} />
          Only watched owners ({watch.list.length}) ★
        </label>
        <RankAlert className={s.hint} books={books} symbolOf={symbolOf} owners={rankAlertOwners} />
        <button type="button" className={s.btn} onClick={() => void copyOwnerLink()} disabled={!walletAddr && !(watchTrim !== "" && watchValid)}>
          {linkCopied ? "Link copied" : "Copy link to this owner"}
        </button>
        <p className={s.hint}>
          The simulation runs the same allocation as the program (via @astraea/core) at the market&apos;s last oracle
          price. A real ADL event freezes the mark price at liquidation.
        </p>
      </section>

      {error ? <div className={s.alert}>Could not load ledger: {error}</div> : null}
      {snap && snap.decodeErrors.length > 0 ? (
        <div className={s.warn}>
          {snap.decodeErrors.length} account(s) could not be decoded (layout mismatch?): {snap.decodeErrors.slice(0, 3).join("; ")}
        </div>
      ) : null}

      {!snap && !error ? <div className={s.empty}>Loading markets and positions...</div> : null}
      {snap && snap.markets.length === 0 ? (
        <div className={s.empty}>No Astraea markets found on this cluster yet. Run pnpm bootstrap-devnet to create them.</div>
      ) : null}

      {snap?.markets.map((m) => (
        <MarketCard
          key={m.address.toBase58()}
          market={m}
          book={books.get(m.address.toBase58()) ?? null}
          cursor={snap.cursors.get(m.address.toBase58()) ?? null}
          highlight={highlight}
          simulating={(shortfall ?? 0n) > 0n}
          filter={rowFilter}
        />
      ))}

      <section className={s.card} aria-labelledby="events-h">
        <div className={s.cardHead}>
          <h2 id="events-h" className={s.h2}>
            Recent ADL events
          </h2>
          <select className={s.select} value={eventFilter} onChange={(e) => setEventFilter(e.target.value)} aria-label="Filter events by market">
            <option value="ALL">All markets</option>
            {(snap?.markets ?? []).map((m) => (
              <option key={m.address.toBase58()} value={m.address.toBase58()}>
                {m.symbol}
              </option>
            ))}
          </select>
          <button type="button" className={s.btn} onClick={exportEvents} disabled={shownEvents.length === 0}>
            Export CSV
          </button>
        </div>
        {eventsError ? <div className={s.warn}>Event feed: {eventsError}</div> : null}
        {events === null ? (
          <div className={s.empty}>Scanning recent transactions...</div>
        ) : shownEvents.length === 0 ? (
          <div className={s.empty}>No ADL has executed in the recent transaction history.</div>
        ) : (
          <div className={s.tableWrap}>
            <table className={s.table}>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Market</th>
                  <th>Event</th>
                  <th>Type</th>
                  <th className={s.num}>Rank</th>
                  <th>Position / owner</th>
                  <th className={s.num}>PnL taken</th>
                  <th className={s.num}>Size cut</th>
                  <th className={s.num}>Mark</th>
                  <th className={s.num}>Shortfall left</th>
                  <th>Tx</th>
                </tr>
              </thead>
              <tbody>
                {shownEvents.map((r) => (
                  <EventRow
                    key={`${r.signature}:${r.index}`}
                    row={r}
                    symbol={symbolOf.get(r.event.market.toBase58()) ?? shortKey(r.event.market.toBase58())}
                    highlight={highlight}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

interface RowFilter {
  watched: Set<string>;
  toggle: (owner: string) => void;
  show: (owner: string, position: string) => boolean;
  active: boolean;
}

function emptySide(side: Side): SideBook {
  return { side, rows: [], notExposed: [], totalPnl: 0n, totalWeight: 0n, simulatedTaken: 0n, simulatedSocialized: 0n };
}

function RuleBadge({ rule }: { rule: MarketAccount["adlRule"] }) {
  return (
    <span className={rule === "QUEUE" ? `${s.badge} ${s.badgeQueue}` : `${s.badge} ${s.badgePro}`} title={RULE_DESC[rule]}>
      {RULE_LABEL[rule]}
    </span>
  );
}

const RULE_DESC: Record<MarketAccount["adlRule"], string> = {
  QUEUE: "Queue: rank by (pnl / margin) x leverage; profit is taken from the top of the queue first.",
  PRO_RATA_RISK: "Risk-aware pro-rata: the shortfall is spread by weight pnl x leverage, capped at each position's pnl.",
};

function MarketCard({
  market,
  book,
  cursor,
  highlight,
  simulating,
  filter,
}: {
  market: MarketAccount;
  book: MarketBook | null;
  cursor: AdlCursorAccount | null;
  highlight: Set<string>;
  simulating: boolean;
  filter: RowFilter;
}) {
  const mine = useMemo(() => {
    if (!book || highlight.size === 0) return [] as { side: Side; row: RankedRow; of: number }[];
    const out: { side: Side; row: RankedRow; of: number }[] = [];
    for (const sb of [book.long, book.short]) {
      for (const row of sb.rows) if (highlight.has(row.position.owner.toBase58())) out.push({ side: sb.side, row, of: sb.rows.length });
    }
    return out;
  }, [book, highlight]);

  const myFlat = useMemo(() => {
    if (!book || highlight.size === 0) return [];
    return [...book.long.notExposed, ...book.short.notExposed].filter((p) => highlight.has(p.owner.toBase58()));
  }, [book, highlight]);

  return (
    <section className={s.card} aria-label={`${market.symbol} ADL ranks`}>
      <div className={s.cardHead}>
        <div className={s.marketTitle}>
          <h2 className={s.h2}>{market.symbol}</h2>
          <RuleBadge rule={market.adlRule} />
          {market.oracleMode === "MOCK" ? (
            <span className={s.badge} title="Price published on chain by the keeper from free public spot prices (Coinbase, Kraken for JUP), cross-checked between the two exchanges.">
              Spot feed
            </span>
          ) : null}
          {market.adlInProgress ? <span className={`${s.badge} ${s.badgeLive}`}>ADL IN PROGRESS</span> : null}
        </div>
        <a className={s.link} href={explorerUrl("address", market.address.toBase58())} target="_blank" rel="noreferrer">
          {shortKey(market.address.toBase58())}
        </a>
      </div>

      <dl className={s.stats}>
        <Stat label="Mark (last oracle)" value={market.lastPrice > 0n ? fmt6(market.lastPrice, 4) : "no price yet"} sub={market.lastPriceTs > 0n ? fmtTs(market.lastPriceTs) : undefined} />
        <Stat label="Open interest L / S" value={`${fmt6(market.openInterestLong, 3)} / ${fmt6(market.openInterestShort, 3)}`} />
        <Stat label="Maint. margin" value={fmtBpsPct(market.mmBaseBps + market.mmAddonBps)} sub={market.mmAddonBps > 0n ? `incl. +${fmtBpsPct(market.mmAddonBps)} risk add-on` : "no risk add-on"} />
        <Stat label="ADL events" value={market.adlCount.toString()} />
        <Stat label="Taken by ADL" value={`${fmt6(market.totalAdlTaken)} USDC`} />
        <Stat label="Socialized loss" value={`${fmt6(market.totalSocializedLoss)} USDC`} />
      </dl>

      {cursor ? <CursorBanner cursor={cursor} /> : null}

      {highlight.size > 0 ? (
        <div className={s.mine} role="status">
          {mine.length === 0 && myFlat.length === 0 ? (
            <span>No open position for the highlighted owner on {market.symbol}.</span>
          ) : null}
          {mine.map(({ side, row, of }) => (
            <span key={row.position.address.toBase58()}>
              Your {side} is <strong>#{row.rank}</strong> of {of} in the {side} ADL {market.adlRule === "QUEUE" ? "queue" : "pro-rata book"}
              {market.adlRule === "PRO_RATA_RISK" ? ` (${fmtBpsPct(row.weightShareBps)} of any shortfall)` : ""}.
              <RankTrail positionKey={row.position.address.toBase58()} rank={row.rank} of={of} />
            </span>
          ))}
          {myFlat.map((p) => (
            <span key={p.address.toBase58()}>
              Your {p.side} is not in profit at mark, so it is not exposed to ADL right now.
            </span>
          ))}
        </div>
      ) : null}

      {book === null ? (
        <div className={s.empty}>This market has no accepted oracle price yet, so PnL and ranks cannot be computed.</div>
      ) : (
        <>
          {book.errors.length > 0 ? <div className={s.warn}>Some positions could not be evaluated: {book.errors.slice(0, 3).join("; ")}</div> : null}
          <div className={s.books}>
            <SideTable market={market} book={book.long} highlight={highlight} simulating={simulating} filter={filter} />
            <SideTable market={market} book={book.short} highlight={highlight} simulating={simulating} filter={filter} />
          </div>
        </>
      )}
    </section>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className={s.stat}>
      <dt>{label}</dt>
      <dd>
        {value}
        {sub ? <span className={s.statSub}>{sub}</span> : null}
      </dd>
    </div>
  );
}

function CursorBanner({ cursor }: { cursor: AdlCursorAccount }) {
  return (
    <div className={s.cursor}>
      ADL event #{cursor.eventId.toString()} ({RULE_LABEL[cursor.rule]}): a {cursor.bankruptSide} went bankrupt at mark{" "}
      {fmt6(cursor.markPrice, 4)}. Shortfall {fmt6(cursor.shortfallTotal)} USDC, {fmt6(cursor.shortfallRemaining)} left; {fmt6(cursor.totalTaken)} taken
      from {cursor.rankedUntil.toString()} of {cursor.candidateCount.toString()} candidates in {cursor.steps.toString()} step(s).
      {cursor.socialized > 0n ? ` ${fmt6(cursor.socialized)} USDC socialized.` : ""}
    </div>
  );
}

function SideTable({
  market,
  book,
  highlight,
  simulating,
  filter,
}: {
  market: MarketAccount;
  book: SideBook;
  highlight: Set<string>;
  simulating: boolean;
  filter: RowFilter;
}) {
  const visible = book.rows.filter((r) => filter.show(r.position.owner.toBase58(), r.position.address.toBase58()));
  const other = book.side === "LONG" ? "SHORT" : "LONG";
  const isQueue = market.adlRule === "QUEUE";
  return (
    <div className={s.book}>
      <h3 className={s.h3}>
        {book.side} winners <span className={s.muted}>· hit when a {other} goes bankrupt</span>
      </h3>
      <p className={s.bookMeta}>
        {book.rows.length} exposed · {fmt6(book.totalPnl)} USDC profit at risk
        {book.notExposed.length > 0 ? ` · ${book.notExposed.length} not in profit` : ""}
        {filter.active ? ` · showing ${visible.length} matching` : ""}
        {simulating ? (
          <>
            {" "}
            · simulated take <strong>{fmt6(book.simulatedTaken)}</strong>
            {book.simulatedSocialized > 0n ? `, ${fmt6(book.simulatedSocialized)} socialized` : ""}
          </>
        ) : null}
      </p>
      {book.rows.length === 0 ? (
        <div className={s.emptySmall}>No {book.side} position is in profit at mark.</div>
      ) : (
        <div className={s.tableWrap}>
          <table className={s.table}>
            <thead>
              <tr>
                <th className={s.num}>#</th>
                <th>Position / owner</th>
                <th className={s.num}>Size</th>
                <th className={s.num}>Entry</th>
                <th className={s.num}>PnL</th>
                <th className={s.num}>Margin</th>
                <th className={s.num}>Lev.</th>
                <th className={s.num} title={isQueue ? "floor((pnl / margin) x leverage)" : "floor(pnl x leverage)"}>
                  {isQueue ? "Score" : "Weight"}
                </th>
                {!isQueue ? <th className={s.num}>Share</th> : null}
                {simulating ? <th className={s.num}>Sim. take</th> : null}
                <th className={s.num}>ADL&apos;d so far</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => {
                const owner = r.position.owner.toBase58();
                const me = highlight.has(owner);
                return (
                  <tr key={r.position.address.toBase58()} className={me ? s.rowMine : undefined} aria-current={me ? "true" : undefined}>
                    <td className={s.num}>{r.rank}</td>
                    <td>
                      <a className={s.link} href={explorerUrl("address", r.position.address.toBase58())} target="_blank" rel="noreferrer">
                        {shortKey(r.position.address.toBase58())}
                      </a>
                      <span className={s.owner}>
                        {me ? "you" : shortKey(owner)}
                      </span>
                      <button
                        type="button"
                        className={filter.watched.has(owner) ? "star-btn on" : "star-btn"}
                        onClick={() => filter.toggle(owner)}
                        aria-label={filter.watched.has(owner) ? "Stop watching this owner" : "Watch this owner"}
                        title={filter.watched.has(owner) ? "Watching (see Portfolio)" : "Watch this owner"}
                      >
                        {filter.watched.has(owner) ? "★" : "☆"}
                      </button>
                    </td>
                    <td className={s.num}>{fmt6(r.position.size, 3)}</td>
                    <td className={s.num}>{fmt6(r.position.entryPrice, 4)}</td>
                    <td className={`${s.num} ${s.pos}`}>{fmtSigned6(r.candidate.pnl)}</td>
                    <td className={s.num}>{fmt6(r.candidate.margin)}</td>
                    <td className={s.num}>{fmtLeverage(r.leverage1e6)}</td>
                    <td className={s.num}>{fmt6(r.score, isQueue ? 3 : 2)}</td>
                    {!isQueue ? <td className={s.num}>{fmtBpsPct(r.weightShareBps)}</td> : null}
                    {simulating ? <td className={`${s.num} ${r.simulatedTake > 0n ? s.neg : s.muted}`}>{r.simulatedTake > 0n ? `-${fmt6(r.simulatedTake)}` : "0"}</td> : null}
                    <td className={s.num}>{fmt6(r.position.adlTakenTotal)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function EventRow({ row, symbol, highlight }: { row: LedgerEventRow; symbol: string; highlight: Set<string> }) {
  const e = row.event;
  const tx = (
    <a className={s.link} href={explorerUrl("tx", row.signature)} target="_blank" rel="noreferrer">
      {shortKey(row.signature)}
    </a>
  );
  if (e.kind === "SocializedLoss") {
    return (
      <tr className={s.rowSocial}>
        <td>{fmtTs(e.ts)}</td>
        <td>{symbol}</td>
        <td>#{e.eventId.toString()}</td>
        <td>
          <span className={`${s.badge} ${s.badgeLive}`}>SOCIALIZED</span>
        </td>
        <td className={s.num}></td>
        <td className={s.muted}>
          covered {fmt6(e.covered)} of {fmt6(e.shortfallTotal)}
        </td>
        <td className={`${s.num} ${s.neg}`}>{fmt6(e.socialized)}</td>
        <td className={s.num}></td>
        <td className={s.num}></td>
        <td className={s.num}>0</td>
        <td>{tx}</td>
      </tr>
    );
  }
  const owner = e.owner.toBase58();
  const me = highlight.has(owner);
  return (
    <tr className={me ? s.rowMine : undefined}>
      <td>{fmtTs(e.ts)}</td>
      <td>{symbol}</td>
      <td>#{e.eventId.toString()}</td>
      <td>
        <RuleBadge rule={e.rule} />
      </td>
      <td className={s.num}>{(e.rank + 1n).toString()}</td>
      <td>
        <a className={s.link} href={explorerUrl("address", e.position.toBase58())} target="_blank" rel="noreferrer">
          {shortKey(e.position.toBase58())}
        </a>
        <span className={s.owner}>{me ? "you" : shortKey(owner)}</span>
      </td>
      <td className={`${s.num} ${s.neg}`}>-{fmt6(e.taken)}</td>
      <td className={s.num}>{fmt6(e.sizeReduced, 3)}</td>
      <td className={s.num}>{fmt6(e.markPrice, 4)}</td>
      <td className={s.num}>{fmt6(e.shortfallRemaining)}</td>
      <td>{tx}</td>
    </tr>
  );
}
