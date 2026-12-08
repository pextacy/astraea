"use client";
// /trade: open / modify / close isolated-margin positions with live maintenance margin
// (mm_base_bps + mm_addon_bps driven by the ADL-risk TWAP), health and liquidation price.
// All money math is bigint fixed-point (1e6 price/quote/base, 1e4 bps, 1e6 probability).

import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import {
  MM_ADDON_MAX_BPS,
  P0,
  TWAP_WINDOW,
  fundingAprPpm,
  fundingIndexDelta,
  fundingOwed,
  fundingRatePpmPerHour,
  initialMargin,
  maintenanceMargin,
  targetAddonBps,
  twap,
  unrealizedPnl,
} from "@astraea/core";
import type { Side } from "@astraea/core";
import type { TransactionInstruction } from "@solana/web3.js";
import { MARKET_SYMBOLS } from "@/lib/config";
import { useSelectedMarket } from "@/lib/prefs";
import { positionPda } from "@/lib/pda";
import { AdlRankCard, HealthAlert, PositionHistory, useMarkTitle } from "./extras";
import { LiqDistanceStat, MarginRescue, SinceLastVisitStat } from "./insight";
import { ConfirmTrade, CopySummary, MarkSparkline, PriceAlerts, ScenarioCard, breakEven, type PendingTrade } from "./more";
import { CONFIRM_LEVERAGE_X, SETTINGS } from "@/lib/settings";
import { fmtDuration } from "@/lib/format";
import { Address, Badge, Button, Card, Field, KeyValues, MarketPicker, Notice, PageHeader, ProbabilityBar, Segmented, SideTag, Spinner, Stat, StatGrid } from "@/components/ui";
import styles from "./trade.module.css";
import { useNowSecs, useSendTx, useTradeData, type TradeData, type TxStatus } from "./hooks";
import {
  closePositionIx,
  claimTestUsdcIx,
  depositCollateralIx,
  ensureUserCollateralIx,
  modifyPositionIx,
  openPositionIx,
  withdrawCollateralIx,
  type TradeAccounts,
} from "./ix";
import {
  fmt,
  fmtBps,
  fmtLev,
  oracleStatus,
  parseDecimal,
  positionMetrics,
  previewModify,
  previewOpen,
  type MarketParams,
  type PositionMetrics,
  type Preview,
} from "./math";

/** Program FAUCET_COOLDOWN_SECS (12 h between claims of one wallet). */
const FAUCET_COOLDOWN_SECS = 43_200n;

/** Unrealised PnL as % of margin, two decimals. */
const roeText = (pnl: bigint, margin: bigint) => (margin > 0n ? `${pnl > 0n ? "+" : ""}${fmt((pnl * 1_000_000n) / margin, 2, 10_000n)}%` : "");

/** Funding this position pays per day at the current skew (positive = pays), quote 1e6. */
function dailyFunding(side: Side, notionalQ: bigint, oiLong: bigint, oiShort: bigint): bigint {
  const signed = (fundingRatePpmPerHour(oiLong, oiShort) * notionalQ * 24n) / 1_000_000n;
  return side === "LONG" ? signed : -signed;
}

const tone = (x: bigint): "pos" | "neg" | undefined => (x > 0n ? "pos" : x < 0n ? "neg" : undefined);
const signed = (x: bigint, d = 2) => (x > 0n ? `+${fmt(x, d)}` : fmt(x, d));
const usd = (x: bigint | null | undefined, d = 2) => (x === null || x === undefined ? "" : `$${fmt(x, d)}`);
const plain = (x: bigint, d = 6) => fmt(x, d).replace(/,/g, "");
const healthX = (h: bigint | null) => (h === null ? "" : `${fmt(h, 2, 10_000n)}x`);
/** Hourly funding rate (ppm of price) as "longs pay 0.0050%" / "shorts pay ..." / "0%". */
const fundingText = (ppm: bigint) => (ppm === 0n ? "0%" : `${ppm > 0n ? "longs" : "shorts"} pay ${fmt(ppm > 0n ? ppm : -ppm, 4, 10_000n)}%`);

/** Display decimals for a 1e6 price. */
function priceDecimals(p: bigint): number {
  return p >= 1_000_000_000n ? 2 : p >= 1_000_000n ? 3 : 6;
}

/** Liquidation price text; a long with no reachable liquidation price shows "none". */
function liqText(p: bigint | null, side: Side, d: number): string {
  if (p === null) return "";
  if (p === 0n && side === "LONG") return "none";
  return usd(p, d);
}

const worstBps = (m: MarketParams) => m.mmBaseBps + (m.mmAddonBps > MM_ADDON_MAX_BPS ? m.mmAddonBps : MM_ADDON_MAX_BPS);

// ------------------------------------------------------------------------------------ pieces

function TxLine({ status, onClear }: { status: TxStatus; onClear: () => void }) {
  if (status.kind === "idle") return null;
  const dismiss = (
    <button className={styles.chip} onClick={onClear} style={{ marginLeft: 8 }}>
      dismiss
    </button>
  );
  if (status.kind === "pending") return <Notice>{status.label}: waiting for wallet signature and confirmation...</Notice>;
  if (status.kind === "success")
    return (
      <Notice tone="ok">
        {status.label} confirmed <Address value={status.signature} kind="tx" />
        {dismiss}
      </Notice>
    );
  return (
    <Notice tone="error">
      {status.label} failed: {status.message}
      {dismiss}
    </Notice>
  );
}

function PreviewList({ p, side, mmBps, showRealized }: { p: Preview; side: Side; mmBps: bigint; showRealized?: boolean }) {
  const d = priceDecimals(p.newEntry > 0n ? p.newEntry : 1_000_000n);
  const rows: [ReactNode, ReactNode][] = [["Taker fee", `${fmt(p.fee, 4)} USDC`]];
  if (showRealized) rows.push(["Realised PnL", <span key="r" className={tone(p.realized)}>{signed(p.realized)} USDC</span>]);
  rows.push(["Size after", fmt(p.newSize, 4)]);
  if (p.newSize > 0n) rows.push(["Entry after", usd(p.newEntry, d)]);
  rows.push(["Margin after", `${fmt(p.marginAfter)} USDC`]);
  if (p.initialRequired > 0n) rows.push(["Initial margin + fee required", `${fmt(p.initialRequired)} USDC`]);
  if (p.newSize > 0n) {
    rows.push(
      [`Maintenance (${fmtBps(mmBps)})`, `${fmt(p.maintenanceAfter)} USDC`],
      ["Leverage", fmtLev(p.leverage)],
      ["Health", healthX(p.health)],
      ["Liq. price (current add-on)", liqText(p.liqPrice, side, d)],
      ["Liq. price (max add-on)", liqText(p.liqPriceWorst, side, d)],
    );
  }
  return <KeyValues rows={rows} />;
}

function HealthMeter({ m }: { m: PositionMetrics }) {
  // 1.00x maintenance = liquidation; the bar spans 1.00x .. 3.00x.
  const h = m.health ?? 0n;
  const pct = h <= 10_000n ? 0 : h >= 30_000n ? 100 : Number(((h - 10_000n) * 100n) / 20_000n);
  const color = m.level === "safe" ? "var(--pos)" : m.level === "warn" ? "var(--warn)" : "var(--neg)";
  return (
    <div>
      <div className={styles.meterHead}>
        <span>Health (equity / maintenance)</span>
        <span className="num">
          {healthX(m.health)} · {m.level}
        </span>
      </div>
      <div className={styles.track} role="meter" aria-label="Position health" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div className={styles.fill} style={{ width: `${Math.max(pct, 2)}%`, background: color }} />
      </div>
      <div className={styles.legend}>
        <span>1.00x = liquidation</span>
        <span>3.00x+ = full bar</span>
      </div>
    </div>
  );
}

function MaintenanceMeter({ m, params }: { m: PositionMetrics; params: MarketParams }) {
  const eq = m.equity > 0n ? m.equity : 0n;
  const total = eq > m.maintenanceWorst ? eq : m.maintenanceWorst;
  const pct = (x: bigint) => (total === 0n ? 0 : Number((x * 10_000n) / total) / 100);
  return (
    <div>
      <div className={styles.meterHead}>
        <span>Maintenance margin vs equity</span>
        <span className="num">
          {fmt(m.maintenance)} / {fmt(m.equity)} USDC
        </span>
      </div>
      <div className={styles.track} aria-label="Maintenance margin composition">
        <div className={styles.segBase} style={{ width: `${pct(m.maintenanceBase)}%` }} />
        <div className={styles.segAddon} style={{ width: `${pct(m.addonMargin)}%` }} />
      </div>
      <div className={styles.legend}>
        <span>
          <span className={styles.dot} style={{ background: "var(--fg-2)" }} />
          base {fmtBps(params.mmBaseBps)}: {fmt(m.maintenanceBase)}
        </span>
        <span>
          <span className={styles.dot} style={{ background: "var(--signal)" }} />
          ADL-risk add-on {fmtBps(params.mmAddonBps)}: {fmt(m.addonMargin)}
        </span>
        <span>
          <span className={styles.dot} style={{ background: "var(--border)" }} />
          rest of equity (bar = max(equity, maintenance at {fmtBps(worstBps(params))}))
        </span>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------ forms

function OpenForm({
  params,
  mark,
  flatMargin,
  walletUsdc,
  disabled,
  onSubmit,
}: {
  params: MarketParams;
  mark: bigint;
  flatMargin: bigint;
  walletUsdc: bigint | null;
  disabled: string | null;
  onSubmit: (side: Side, size: bigint, deposit: bigint) => void;
}) {
  const [side, setSide] = useState<Side>("LONG");
  const [sizeStr, setSizeStr] = useState("");
  const [depStr, setDepStr] = useState("");
  /** Size entered in base units or as USDC notional (converted at mark, rounded down). */
  const [unit, setUnit] = useState<"base" | "usdc">("base");
  const sizeInput = parseDecimal(sizeStr);
  const size = unit === "base" || sizeInput === null ? sizeInput : mark > 0n ? (sizeInput * 1_000_000n) / mark : null;
  const deposit = depStr.trim() === "" ? 0n : parseDecimal(depStr);
  const preview = size !== null && size > 0n && deposit !== null && mark > 0n ? previewOpen(side, size, deposit, flatMargin, params, mark) : null;
  const overWallet = deposit !== null && deposit > 0n && (walletUsdc === null || deposit > walletUsdc);
  const mmBps = params.mmBaseBps + params.mmAddonBps;

  /** Deposit for ~lev leverage: (flat + deposit - fee) >= ceil(notional / lev), rounded up to cents. */
  const fillLeverage = (lev: bigint) => {
    if (size === null || size <= 0n || mark <= 0n) return;
    const n = (size * mark) / 1_000_000n;
    const fee = (size * mark * params.takerFeeBps + 10_000_000_000n - 1n) / 10_000_000_000n;
    const target = (n + lev - 1n) / lev + fee;
    const need = target > flatMargin ? target - flatMargin : 0n;
    setDepStr(plain(((need + 9_999n) / 10_000n) * 10_000n, 2));
  };

  /** Largest size whose initial margin + fee fits in wallet + flat margin (1% kept back for price moves). */
  const fillMax = () => {
    if (mark <= 0n) return;
    const avail = flatMargin + (walletUsdc ?? 0n);
    const perUnitBps = params.imBps + params.takerFeeBps;
    if (avail <= 0n || perUnitBps <= 0n) return;
    const max = (avail * 1_000_000n * 10_000n * 99n) / (mark * perUnitBps * 100n);
    setSizeStr(unit === "base" ? plain(max, 4) : plain((max * mark) / 1_000_000n, 2));
    setDepStr(plain(walletUsdc ?? 0n, 2));
  };

  const sizeHint =
    size === null && sizeStr.trim() !== "" ? (
      <span className={styles.error}>Invalid size (max 6 decimals).</span>
    ) : size !== null && size > 0n && mark > 0n ? (
      unit === "base" ? `Notional about ${usd((size * mark) / 1_000_000n)}` : `Size ${fmt(size, 4)} at mark`
    ) : unit === "base" ? (
      "Base units, up to 6 decimals"
    ) : (
      "USDC notional, converted to size at the mark price"
    );
  const depHint =
    deposit === null ? (
      <span className={styles.error}>Invalid amount.</span>
    ) : overWallet ? (
      <span className={styles.error}>Exceeds your test-USDC balance ({walletUsdc === null ? "no token account" : fmt(walletUsdc)}).</span>
    ) : flatMargin > 0n ? (
      `Already in position margin: ${fmt(flatMargin)} USDC`
    ) : (
      `Wallet: ${walletUsdc === null ? "no test-USDC account" : `${fmt(walletUsdc)} USDC`}`
    );

  return (
    <div className={styles.form}>
      <Segmented<Side>
        value={side}
        onChange={setSide}
        options={[
          { value: "LONG", label: "Long", tone: "pos" },
          { value: "SHORT", label: "Short", tone: "neg" },
        ]}
      />
      <Field
        label={
          <span className="row" style={{ justifyContent: "space-between", width: "100%" }}>
            <span>{unit === "base" ? "Size" : "Size in USDC"}</span>
            <button
              type="button"
              className="chip-btn"
              onClick={() => {
                setUnit(unit === "base" ? "usdc" : "base");
                setSizeStr("");
              }}
              title="Enter size in base units or as USDC notional"
            >
              {unit === "base" ? "use USDC" : "use base"}
            </button>
          </span>
        }
        inputMode="decimal"
        placeholder="0.0"
        value={sizeStr}
        onChange={(e) => setSizeStr(e.target.value)}
        hint={sizeHint}
        suffix={unit === "usdc" ? "USDC" : undefined}
      />
      <Field
        label="Add margin from wallet"
        suffix="USDC"
        inputMode="decimal"
        placeholder="0.00"
        value={depStr}
        onChange={(e) => setDepStr(e.target.value)}
        hint={depHint}
      />
      <div className={styles.chips}>
        <button className={styles.chip} onClick={fillMax} title="Largest size your wallet and position margin can open at initial margin">
          max
        </button>
        {[2n, 3n, 5n, 9n].map((l) => (
          <button key={l.toString()} className={styles.chip} onClick={() => fillLeverage(l)} title={`Margin for about ${l}x leverage`}>
            {l.toString()}x
          </button>
        ))}
      </div>
      {preview && <PreviewList p={preview} side={side} mmBps={mmBps} />}
      {preview?.error && <span className={styles.error}>{preview.error}</span>}
      <Button
        variant={side === "LONG" ? "long" : "short"}
        className={styles.full}
        disabled={!!disabled || !preview || !preview.ok || overWallet || deposit === null}
        onClick={() => preview && deposit !== null && size !== null && onSubmit(side, size, deposit)}
      >
        {disabled ?? `Open ${side === "LONG" ? "long" : "short"}`}
      </Button>
    </div>
  );
}

function ModifyForm({
  data,
  params,
  mark,
  metrics,
  disabled,
  onModify,
  onClose,
}: {
  data: TradeData;
  params: MarketParams;
  mark: bigint;
  metrics: PositionMetrics;
  disabled: string | null;
  onModify: (delta: bigint) => void;
  onClose: () => void;
}) {
  const pos = data.position!;
  const [dir, setDir] = useState<"increase" | "reduce">("increase");
  const [amtStr, setAmtStr] = useState("");
  const amt = parseDecimal(amtStr);
  const delta = amt === null ? null : dir === "increase" ? amt : -amt;
  const preview = delta !== null && delta !== 0n && mark > 0n ? previewModify(pos, delta, params, mark) : null;
  const mmBps = params.mmBaseBps + params.mmAddonBps;

  return (
    <div className={styles.form}>
      <Segmented<"increase" | "reduce">
        value={dir}
        onChange={(v) => {
          setDir(v);
          setAmtStr("");
        }}
        options={[
          { value: "increase", label: "Increase" },
          { value: "reduce", label: "Reduce" },
        ]}
      />
      <Field
        label={dir === "increase" ? "Add size" : "Reduce by"}
        inputMode="decimal"
        placeholder="0.0"
        value={amtStr}
        onChange={(e) => setAmtStr(e.target.value)}
        hint={
          amt === null && amtStr.trim() !== "" ? (
            <span className={styles.error}>Invalid size (max 6 decimals).</span>
          ) : dir === "increase" ? (
            "Fee comes out of margin; equity must stay above initial margin. Deposit margin first if needed."
          ) : (
            `Current size ${fmt(pos.size, 4)}; realised PnL goes into margin.`
          )
        }
      />
      {dir === "reduce" && (
        <div className={styles.chips}>
          {(
            [
              [1n, 4n, "25%"],
              [1n, 2n, "50%"],
              [3n, 4n, "75%"],
            ] as const
          ).map(([n, d, l]) => (
            <button key={l} className={styles.chip} onClick={() => setAmtStr(plain((pos.size * n) / d))}>
              {l}
            </button>
          ))}
        </div>
      )}
      {preview && <PreviewList p={preview} side={pos.side} mmBps={mmBps} showRealized={dir === "reduce"} />}
      {preview?.error && <span className={styles.error}>{preview.error}</span>}
      <Button className={styles.full} disabled={!!disabled || !preview || !preview.ok} onClick={() => delta !== null && onModify(delta)}>
        {disabled ?? (dir === "increase" ? "Increase position" : "Reduce position")}
      </Button>

      <hr className={styles.divider} />
      <KeyValues
        rows={[
          ["Close now: realised PnL", <span key="p" className={tone(metrics.pnl)}>{signed(metrics.pnl)} USDC</span>],
          ["Close now: fee", `${fmt(metrics.closeFee, 4)} USDC`],
          ["Close now: returned to wallet", `${fmt(metrics.closePayout)} USDC`],
        ]}
      />
      {metrics.bankrupt && <span className={styles.error}>Equity is negative: the owner cannot close this position; it goes through liquidation.</span>}
      <Button variant="ghost" className={styles.full} disabled={!!disabled || metrics.bankrupt} onClick={onClose}>
        {disabled ?? "Close position"}
      </Button>
    </div>
  );
}

function MarginForm({
  data,
  params,
  mark,
  disabled,
  onDeposit,
  onWithdraw,
}: {
  data: TradeData;
  params: MarketParams;
  mark: bigint;
  disabled: string | null;
  onDeposit: (amount: bigint) => void;
  onWithdraw: (amount: bigint) => void;
}) {
  const [mode, setMode] = useState<"deposit" | "withdraw">("deposit");
  const [amtStr, setAmtStr] = useState("");
  const amt = parseDecimal(amtStr);
  const pos = data.position;
  const isOpen = !!pos && pos.size > 0n;

  // Same conservative rule as withdraw_collateral: unrealised gains excluded, losses and owed
  // funding counted; what stays must be >= max(initial, maintenance incl. add-on) at the oracle price.
  const maxWithdraw = useMemo(() => {
    if (!pos) return 0n;
    if (!isOpen) return pos.margin;
    if (mark <= 0n) return 0n;
    const pnl = unrealizedPnl(pos.side, pos.size, pos.entryPrice, mark);
    const funding = fundingOwed(pos.side, pos.size, pos.lastFundingIndex, params.fundingIndex);
    const im = initialMargin(pos.size, mark, params.imBps);
    const mm = maintenanceMargin(pos.size, mark, params.mmBaseBps + params.mmAddonBps);
    const req = im > mm ? im : mm;
    const free = pos.margin + (pnl < 0n ? pnl : 0n) - funding - req;
    return free > 0n ? (free < pos.margin ? free : pos.margin) : 0n;
  }, [pos, isOpen, mark, params.fundingIndex, params.imBps, params.mmBaseBps, params.mmAddonBps]);

  const wallet = data.walletUsdc;
  let err: string | null = null;
  if (amt === null && amtStr.trim() !== "") err = "Invalid amount.";
  else if (amt !== null && amt > 0n && mode === "deposit" && (wallet === null || amt > wallet)) err = "Exceeds your test-USDC balance.";
  else if (amt !== null && amt > 0n && mode === "withdraw" && amt > maxWithdraw) err = "Exceeds free margin.";
  const can = amt !== null && amt > 0n && err === null && (mode === "deposit" || !!pos);

  return (
    <div className={styles.form}>
      <Segmented<"deposit" | "withdraw">
        value={mode}
        onChange={(v) => {
          setMode(v);
          setAmtStr("");
        }}
        options={[
          { value: "deposit", label: "Deposit" },
          { value: "withdraw", label: "Withdraw" },
        ]}
      />
      <Field
        label="Amount"
        suffix="USDC"
        inputMode="decimal"
        placeholder="0.00"
        value={amtStr}
        onChange={(e) => setAmtStr(e.target.value)}
        hint={
          err ? (
            <span className={styles.error}>{err}</span>
          ) : mode === "deposit" ? (
            `Wallet: ${wallet === null ? "no test-USDC account" : `${fmt(wallet)} USDC`}`
          ) : (
            `Free margin: ${fmt(maxWithdraw)} USDC${isOpen ? " (gains excluded, maintenance incl. add-on)" : ""}`
          )
        }
      />
      <div className={styles.chips}>
        <button className={styles.chip} onClick={() => setAmtStr(plain(mode === "deposit" ? wallet ?? 0n : maxWithdraw))}>
          max
        </button>
      </div>
      <Button variant="ghost" className={styles.full} disabled={!!disabled || !can} onClick={() => amt !== null && (mode === "deposit" ? onDeposit(amt) : onWithdraw(amt))}>
        {disabled ?? (mode === "deposit" ? "Deposit margin" : "Withdraw margin")}
      </Button>
    </div>
  );
}

// ------------------------------------------------------------------------------------ page

export default function TradePage() {
  const [symbol, setSymbol] = useSelectedMarket();
  const data = useTradeData(symbol);
  const now = useNowSecs();
  const { publicKey, connected } = useWallet();
  const { status, send, reset, busy } = useSendTx(data.refresh);
  const { market, oracle, position, riskWindow } = data;

  const oracleOk = !!oracle && oracle.price > 0n;
  const mark = oracleOk ? oracle.price : market?.lastPrice ?? 0n;
  const ost = oracleOk ? oracleStatus(oracle.price, oracle.conf, oracle.publishTs, now) : null;
  const oracleBlocked = !!ost && (ost.stale || ost.confTooWide || !oracle!.fullyVerified);
  const pd = priceDecimals(mark);
  useMarkTitle(symbol, mark > 0n ? usd(mark, pd) : null);

  const params: MarketParams | null = useMemo(
    () =>
      market
        ? {
            imBps: market.imBps,
            mmBaseBps: market.mmBaseBps,
            mmAddonBps: market.mmAddonBps,
            mmAddonTargetBps: market.mmAddonTargetBps,
            takerFeeBps: market.takerFeeBps,
            // The program accrues funding at the next trade; include what has built up since.
            fundingIndex:
              market.fundingIndex + (mark > 0n ? fundingIndexDelta(mark, market.openInterestLong, market.openInterestShort, now - market.lastFundingTs) : 0n),
          }
        : null,
    [market, mark, now],
  );

  const isOpen = !!position && position.size > 0n;
  const metrics = useMemo(() => {
    if (!position || !params || !isOpen || mark <= 0n) return null;
    try {
      return positionMetrics(position, params, mark);
    } catch {
      return null;
    }
  }, [position, params, isOpen, mark]);

  // Risk signal: client TWAP over the window's samples (same algorithm as the program),
  // falling back to the on-chain last_twap.
  const liveTwap = riskWindow ? twap(riskWindow.samples, now, TWAP_WINDOW) : null;
  const shownTwap = liveTwap ?? (riskWindow && riskWindow.lastTwap > 0n ? riskWindow.lastTwap : null);
  const impliedTarget = shownTwap !== null ? targetAddonBps(shownTwap, P0, MM_ADDON_MAX_BPS) : null;

  const accounts: TradeAccounts | null = useMemo(
    () => (market && publicKey ? { owner: publicKey, marketAddress: data.marketAddress, market } : null),
    [market, publicKey, data.marketAddress],
  );

  const tradeDisabled: string | null = !connected
    ? "Connect a wallet"
    : !market
      ? "Market not available"
      : busy
        ? "Sending..."
        : market.adlInProgress
          ? "ADL in progress"
          : oracleBlocked
            ? "Oracle price not tradable"
            : position && position.size > 0n && oracle && oracle.publishTs <= position.lastUpdateTs
              ? "Waiting for a price newer than your last trade"
              : null;
  // Withdrawals are rejected during ADL; deposits into an open position too (flat ones are fine).
  const marginDisabled: string | null = !connected
    ? "Connect a wallet"
    : !market
      ? "Market not available"
      : busy
        ? "Sending..."
        : market.adlInProgress && !!position && position.size > 0n
          ? "ADL in progress"
          : null;

  const run = useCallback(
    (label: string, build: (a: TradeAccounts) => TransactionInstruction[]) => {
      if (accounts) void send(label, build(accounts));
    },
    [accounts, send],
  );

  // Trades at CONFIRM_LEVERAGE_X or more (or every trade, per Settings) go through a confirmation dialog.
  const [pending, setPending] = useState<PendingTrade | null>(null);
  const guarded = useCallback(
    (label: string, build: (a: TradeAccounts) => TransactionInstruction[], p: Preview | null, extraRows: [string, string][] = []) => {
      const lev = p ? p.leverage : 0n;
      const high = lev >= CONFIRM_LEVERAGE_X * 1_000_000n;
      if (!SETTINGS.confirmTrades && !high) return run(label, build);
      const rows: [string, string][] = [...extraRows];
      if (p) {
        rows.push(["Fee", `${fmt(p.fee)} USDC`], ["Leverage after", fmtLev(p.leverage)], ["Liquidation price after", liqText(p.liqPrice, position?.side ?? "LONG", pd)]);
      }
      setPending({
        title: label,
        rows,
        warn: high ? `Leverage of ${fmtLev(lev)}: a ${(100 / Number(lev / 1_000_000n || 1n)).toFixed(0)}% adverse move is roughly your whole margin.` : null,
        go: () => run(label, build),
      });
    },
    [run, position, pd],
  );

  const faucetWait = data.lastFaucetClaimTs != null && data.lastFaucetClaimTs + FAUCET_COOLDOWN_SECS > now ? data.lastFaucetClaimTs + FAUCET_COOLDOWN_SECS - now : 0n;

  return (
    <div>
      <PageHeader title="Trade">
        Isolated-margin perpetuals. Maintenance margin is the base rate plus a surcharge that rises with the market&apos;s implied probability of ADL.
      </PageHeader>

      <div className={styles.toolbar}>
        <MarketPicker value={symbol} onChange={setSymbol} />
        {connected && publicKey ? (
          <span className="muted" style={{ fontSize: 13 }}>
            <Address value={publicKey} /> · {data.walletUsdc === null ? "no test-USDC account" : `${fmt(data.walletUsdc)} test USDC`}{" "}
            <button className={styles.chip} disabled={!market || busy || faucetWait > 0n} onClick={() => run("Claim 1,000 test USDC", (a) => [claimTestUsdcIx(a)])}>
              {faucetWait > 0n ? `Faucet again in ${fmtDuration(faucetWait)}` : "Get 1,000 test USDC"}
            </button>
          </span>
        ) : (
          <span className="muted" style={{ fontSize: 13 }}>
            Connect a wallet (top right) to trade.
          </span>
        )}
      </div>

      <div className="stack">
        {data.error && <Notice tone="error">Failed to load market: {data.error}</Notice>}
        {data.marketMissing && (
          <Notice tone="warn">
            {symbol} is not initialised on this cluster yet (market <Address value={data.marketAddress} /> not found). Run pnpm bootstrap-devnet to create it.
          </Notice>
        )}
        {market?.adlInProgress && (
          <Notice tone="error">
            An ADL event is in progress on {market.symbol}. Opening, modifying, closing and withdrawing are paused until the ADL cursor completes.
          </Notice>
        )}
        {market && oracleBlocked && ost && (
          <Notice tone="warn">
            Oracle price is{" "}
            {ost.stale
              ? `stale (${ost.ageSecs.toString()} s old, max 30 s)`
              : ost.confTooWide
                ? `too uncertain (confidence ${fmtBps(ost.confBps)}, max 0.50%)`
                : "only partially verified"}
            . The program rejects trades until {market.oracleMode === "PYTH" ? "the keeper posts a fresh Pyth update" : "the keeper publishes a fresh spot price"}.
          </Notice>
        )}
        <TxLine status={status} onClear={reset} />

        <div className={styles.layout}>
          <div className="stack">
            {/* ---------------- market */}
            <Card
              title={market?.symbol ?? symbol}
              aside={
                market ? (
                  market.oracleMode === "MOCK" ? (
                    <Badge title="Price published on chain by the keeper from free public spot prices (Coinbase, Kraken for JUP), cross-checked between the two exchanges.">Spot feed</Badge>
                  ) : (
                    <Badge>Pyth</Badge>
                  )
                ) : null
              }
            >
              {data.loading && !market && !data.marketMissing && <Spinner label="Loading market" />}
              {market && params && (
                <>
                  <div className={`${styles.markPrice} num`}>{mark > 0n ? usd(mark, pd) : ""}</div>
                  <div className={styles.markSub}>
                    {!oracleOk
                      ? `oracle unavailable${data.oracleError ? ` (${data.oracleError})` : ""}; showing last accepted price`
                      : `±${fmt(oracle.conf, pd)} · ${ost!.ageSecs.toString()} s old${data.oracleError ? ` · ${data.oracleError}` : ""}`}
                  </div>
                  <StatGrid>
                    <Stat
                      label="Maintenance (live)"
                      value={fmtBps(market.mmBaseBps + market.mmAddonBps)}
                      hint={`base ${fmtBps(market.mmBaseBps)} + add-on ${fmtBps(market.mmAddonBps)}`}
                      tone={market.mmAddonBps > 0n ? "gold" : undefined}
                    />
                    <Stat label="Add-on target" value={fmtBps(market.mmAddonTargetBps)} hint={`cap ${fmtBps(MM_ADDON_MAX_BPS)}, ≤ 0.25% per 5 min`} />
                    <Stat label="Initial margin" value={fmtBps(market.imBps)} hint={`max ${fmt(market.imBps > 0n ? 100_000_000n / market.imBps : 0n, 1, 10_000n)}x`} />
                    <Stat label="Taker fee" value={fmtBps(market.takerFeeBps)} hint={`${fmtBps(market.feeInsBps)} of fees to insurance`} />
                    <Stat label="ADL rule" value={market.adlRule === "QUEUE" ? "Queue" : "Pro-rata"} hint={`${market.adlCount.toString()} ADL events so far`} />
                    <Stat label="Open interest" value={`${fmt(market.openInterestLong, 2)} / ${fmt(market.openInterestShort, 2)}`} hint="long / short" />
                    <Stat
                      label="Funding / hour"
                      value={fundingText(fundingRatePpmPerHour(market.openInterestLong, market.openInterestShort))}
                      hint={`heavier side pays the lighter side · APR ${fmt(fundingAprPpm(market.openInterestLong, market.openInterestShort), 2, 10_000n)}%`}
                    />
                  </StatGrid>
                  <div style={{ marginTop: 16 }}>
                    <ProbabilityBar
                      p1e6={shownTwap}
                      threshold1e6={P0}
                      maxScale1e6={100_000n}
                      label={
                        riskWindow
                          ? `ADL-risk TWAP, 30 min · window #${riskWindow.windowId.toString()} · 0-10% scale, marker = free threshold`
                          : "ADL-risk TWAP (no risk window open)"
                      }
                    />
                    <p className={styles.note} style={{ marginTop: 6 }}>
                      {impliedTarget !== null
                        ? `This TWAP implies a target add-on of ${fmtBps(impliedTarget)}; the applied add-on (${fmtBps(market.mmAddonBps)}) moves toward it in capped steps.`
                        : "No TWAP samples yet: the add-on stays where it is."}
                    </p>
                  </div>
                </>
              )}
            </Card>

            {/* ---------------- position */}
            <Card
              title="Your position"
              aside={
                <span className="row" style={{ gap: 6 }}>
                  {isOpen && position && metrics && (
                    <CopySummary
                      text={`${symbol} ${position.side} ${fmt(position.size, 4)} @ ${usd(position.entryPrice, pd)} · mark ${usd(mark, pd)} · uPnL ${signed(metrics.pnl)} USDC · leverage ${fmtLev(metrics.leverage)} · health ${healthX(metrics.health)} · liq ${liqText(metrics.liqPrice, position.side, pd)} (Astraea)`}
                    />
                  )}
                  {isOpen && position && <SideTag side={position.side} />}
                  {metrics && metrics.level !== "safe" && (
                    <Badge tone={metrics.level === "warn" ? "warn" : "neg"}>
                      {metrics.level === "liquidatable" ? "LIQUIDATABLE" : metrics.level === "danger" ? "near liquidation" : "watch margin"}
                    </Badge>
                  )}
                </span>
              }
            >
              {!connected && <p className={styles.note}>Connect a wallet to see your position.</p>}
              {connected && market && !position && <p className={styles.note}>No position account yet. Deposit margin or open a position to create one.</p>}
              {connected && position && !isOpen && (
                <p className={styles.note}>
                  Flat. Margin held in the position: {fmt(position.margin)} USDC · realised PnL {signed(position.realizedPnl)} USDC
                  {position.adlTakenTotal > 0n ? ` · taken by ADL ${fmt(position.adlTakenTotal)} USDC` : ""}.
                </p>
              )}
              {isOpen && position && !metrics && <Spinner label="Waiting for a valid mark price" />}
              {isOpen && position && metrics && params && (
                <>
                  <StatGrid>
                    <Stat label="Size" value={fmt(position.size, 4)} hint={`notional ${usd(metrics.notional)}`} />
                    <Stat label="Entry" value={usd(position.entryPrice, pd)} hint={`mark ${usd(mark, pd)}`} />
                    <Stat label="Unrealised PnL" value={signed(metrics.pnl)} hint="USDC" tone={tone(metrics.pnl)} />
                    <Stat label="Equity" value={fmt(metrics.equity)} hint={`margin ${fmt(position.margin)} · funding owed ${fmt(metrics.funding, 4)}`} tone={metrics.equity < metrics.maintenance ? "neg" : undefined} />
                    <Stat label="Maintenance (live)" value={fmt(metrics.maintenance)} hint={`${fmtBps(metrics.mmBps)}, add-on part ${fmt(metrics.addonMargin)}`} tone={metrics.addonMargin > 0n ? "gold" : undefined} />
                    <Stat label="Leverage" value={fmtLev(metrics.leverage)} hint={`health ${healthX(metrics.health)}`} />
                    <Stat label="Liquidation price" value={liqText(metrics.liqPrice, position.side, pd)} hint={`without add-on ${liqText(metrics.liqPriceBase, position.side, pd)}`} tone="gold" />
                    <Stat label="Liq. price at max add-on" value={liqText(metrics.liqPriceWorst, position.side, pd)} hint={`maintenance ${fmtBps(worstBps(params))}`} />
                    <Stat label="Realised PnL" value={signed(position.realizedPnl)} hint={position.adlTakenTotal > 0n ? `taken by ADL ${fmt(position.adlTakenTotal)}` : "USDC"} tone={tone(position.realizedPnl)} />
                    <Stat label="Return on margin" value={roeText(metrics.pnl, position.margin)} hint="unrealised PnL / margin" tone={tone(metrics.pnl)} />
                    <Stat
                      label="Break-even price"
                      value={(() => {
                        const be = breakEven({ side: position.side, size: position.size, entryPrice: position.entryPrice, margin: position.margin, funding: metrics.funding, mmBps: metrics.mmBps, takerFeeBps: params.takerFeeBps, mark });
                        return be === null ? "none" : usd(be, pd);
                      })()}
                      hint="exit price covering funding owed and the closing fee"
                    />
                    <Stat
                      label="Funding / day (est.)"
                      value={signed(-dailyFunding(position.side, metrics.notional, market!.openInterestLong, market!.openInterestShort), 4)}
                      hint="at current open interest; negative = you pay"
                    />
                    <LiqDistanceStat side={position.side} mark={mark} liqPrice={metrics.liqPrice} />
                    {publicKey && <SinceLastVisitStat positionKey={positionPda(data.marketAddress, publicKey).toBase58()} pnl={metrics.pnl} />}
                  </StatGrid>
                  <HealthMeter m={metrics} />
                  <HealthAlert health={metrics.health} symbol={symbol} />
                  <MarginRescue
                    metrics={metrics}
                    walletUsdc={data.walletUsdc}
                    disabled={marginDisabled}
                    onDeposit={(amt) => run("Deposit margin", (a) => [ensureUserCollateralIx(a), depositCollateralIx(a, amt)])}
                  />
                  <MaintenanceMeter m={metrics} params={params} />
                  <p className={styles.note} style={{ marginTop: 14 }}>
                    The add-on rises with the implied probability that ADL triggers on this market (pm-AMM risk-window TWAP) and moves at most 0.25%
                    every 5 minutes, so a rising probability raises your maintenance gradually instead of surprising you. Liquidation prices are rounded
                    toward earlier liquidation and ignore funding that has not accrued yet.
                  </p>
                </>
              )}
            </Card>
          </div>

          <div className="stack">
            <AdlRankCard symbol={symbol} owner={connected ? publicKey ?? null : null} />
            {mark > 0n && <MarkSparkline symbol={symbol} mark={mark} decimals={pd} />}
            {isOpen && position && metrics && params && (
              <ScenarioCard
                input={{ side: position.side, size: position.size, entryPrice: position.entryPrice, margin: position.margin, funding: metrics.funding, mmBps: metrics.mmBps, takerFeeBps: params.takerFeeBps, mark }}
                decimals={pd}
              />
            )}
            {mark > 0n && <PriceAlerts symbol={symbol} mark={mark} decimals={pd} />}
            <PositionHistory position={connected && publicKey && position ? positionPda(data.marketAddress, publicKey) : null} />
            {/* ---------------- order */}
            <Card title={isOpen ? "Modify or close" : "Open position"} aside={oracleBlocked ? <Badge tone="warn">oracle not tradable</Badge> : null}>
              {params && market ? (
                isOpen && metrics ? (
                  <ModifyForm
                    key={`${symbol}-modify`}
                    data={data}
                    params={params}
                    mark={mark}
                    metrics={metrics}
                    disabled={tradeDisabled}
                    onModify={(delta) =>
                      guarded(delta > 0n ? "Increase position" : "Reduce position", (a) => [modifyPositionIx(a, delta)], position ? previewModify(position, delta, params, mark) : null, [
                        ["Size change", `${delta > 0n ? "+" : ""}${fmt(delta, 4)}`],
                      ])
                    }
                    onClose={() =>
                      SETTINGS.confirmTrades
                        ? setPending({
                            title: "Close position",
                            rows: [
                              ["Size", fmt(position!.size, 4)],
                              ["Closing fee", `${fmt(metrics.closeFee)} USDC`],
                              ["Returned to wallet", `${fmt(metrics.closePayout)} USDC`],
                            ],
                            warn: null,
                            go: () => run("Close position", (a) => [ensureUserCollateralIx(a), closePositionIx(a)]),
                          })
                        : run("Close position", (a) => [ensureUserCollateralIx(a), closePositionIx(a)])
                    }
                  />
                ) : isOpen ? (
                  <Spinner label="Waiting for a valid mark price" />
                ) : (
                  <OpenForm
                    key={`${symbol}-open`}
                    params={params}
                    mark={mark}
                    flatMargin={position ? position.margin : 0n}
                    walletUsdc={data.walletUsdc}
                    disabled={tradeDisabled}
                    onSubmit={(side, size, deposit) =>
                      guarded(
                        `Open ${side.toLowerCase()}`,
                        (a) => [ensureUserCollateralIx(a), openPositionIx(a, side, size, deposit)],
                        previewOpen(side, size, deposit, position ? position.margin : 0n, params, mark),
                        [
                          ["Side", side],
                          ["Size", fmt(size, 4)],
                          ["Margin added", `${fmt(deposit)} USDC`],
                        ],
                      )
                    }
                  />
                )
              ) : (
                <p className={styles.note}>{data.marketMissing ? "Market not initialised." : "Loading..."}</p>
              )}
            </Card>

            {/* ---------------- margin */}
            <Card title="Isolated margin" aside={position ? `${fmt(position.margin)} USDC in position` : null}>
              {params && market ? (
                <MarginForm
                  key={`${symbol}-margin`}
                  data={data}
                  params={params}
                  mark={mark}
                  disabled={marginDisabled}
                  onDeposit={(amt) => run("Deposit margin", (a) => [ensureUserCollateralIx(a), depositCollateralIx(a, amt)])}
                  onWithdraw={(amt) => run("Withdraw margin", (a) => [ensureUserCollateralIx(a), withdrawCollateralIx(a, amt)])}
                />
              ) : (
                <p className={styles.note}>{data.marketMissing ? "Market not initialised." : "Loading..."}</p>
              )}
              <p className={styles.note} style={{ marginTop: 14 }}>
                Margin is isolated per market. Test USDC comes from the onchain faucet (1,000 per wallet every 12 h) and has no value.
              </p>
            </Card>
          </div>
        </div>
      </div>
      <ConfirmTrade pending={pending} onClose={() => setPending(null)} />
    </div>
  );
}
