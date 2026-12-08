/**
 * Shared types mirroring programs/astraea (state.rs, math/*.rs).
 * Every money / size / price / probability value is a `bigint`; never `number`.
 * Scales: price & quote 1e6, base size 1e6, probability 1e6 = 100%, bps 1e4 = 100%.
 * Keys are 32-byte public keys as lowercase hex (64 chars, no 0x). Tie-break = hex string
 * ascending, which equals byte-wise ascending.
 */

/** Position direction (Rust `Side`). */
export type Side = "LONG" | "SHORT";

/** Per-market ADL rule (Rust `AdlRule`). */
export type AdlRule = "QUEUE" | "PRO_RATA_RISK";

/** Oracle source (Rust `OracleMode`). */
export type OracleMode = "PYTH" | "MOCK";

/** Hex-encoded 32-byte public key (64 lowercase hex chars). */
export type KeyHex = string;

/** Position snapshot (Rust `Position`, money fields only). */
export interface PositionState {
  key: KeyHex;
  side: Side;
  /** Base size, 1e6. 0n = flat. */
  size: bigint;
  /** Average entry price, 1e6. */
  entryPrice: bigint;
  /** Isolated margin, quote 1e6. */
  margin: bigint;
  /** Market funding index at last settlement (FUNDING_SCALE). Defaults to 0n. */
  lastFundingIndex: bigint;
}

/** ADL candidate (Rust `math::adl::Candidate`). All quote 1e6. */
export interface Candidate {
  key: KeyHex;
  /** Unrealised PnL at mark, > 0n. */
  pnl: bigint;
  margin: bigint;
  /** margin + pnl - funding, clamped >= 0n. */
  equity: bigint;
  /** floor(size * mark / 1e6). */
  notional: bigint;
}

/** Amount taken from one candidate (quote 1e6). */
export interface Allocation {
  key: KeyHex;
  take: bigint;
}

/** Allocation result; `allocations` has one entry per input candidate in INPUT order. */
export interface AdlResult {
  allocations: Allocation[];
  totalTaken: bigint;
  /** shortfall - totalTaken; > 0n only when sum(pnl) < shortfall. */
  socialized: bigint;
}

/** Risk-engine parameters (defaults = DOCS section 5, see `DEFAULT_RISK_PARAMS`). */
export interface RiskParams {
  /** Probability below which no surcharge, 1e6 scale. */
  p0: bigint;
  mmBaseBps: bigint;
  mmAddonMaxBps: bigint;
  maxAddonStepBps: bigint;
  addonStepSecs: bigint;
  twapWindowSecs: bigint;
  feeInsBaseBps: bigint;
  feeInsMaxBps: bigint;
}

/** One TWAP sample (Rust `TwapSample`). */
export interface TwapSample {
  ts: bigint;
  /** Probability, 1e6. */
  prob: bigint;
}

/**
 * Replay rules:
 * - QUEUE_FULL_CLOSE: industry baseline; each ranked winner (QUEUE order) is closed IN FULL
 *   until the shortfall is covered: a take is the whole pnl deleveraged, but only the needed part
 *   is charged against the shortfall, so totalTaken may exceed the shortfall (= overshoot).
 * - QUEUE: Astraea's QUEUE rule (partial, conservative: take = min(pnl, remaining)).
 * - PRO_RATA_RISK: risk-aware pro-rata water-filling.
 * - ASTRAEA: PRO_RATA_RISK plus the risk-engine surcharge driven by `probPath`
 *   (higher maintenance earlier -> earlier, smaller liquidations).
 */
export type ReplayRule = "QUEUE_FULL_CLOSE" | "QUEUE" | "PRO_RATA_RISK" | "ASTRAEA";

/** One step of a replay price path. */
export interface ReplayStep {
  /** Seconds since fixture start (monotonic, no wall clock). */
  t: bigint;
  /** Mark price, 1e6. */
  price: bigint;
  /** Optional implied ADL probability at this step (1e6), used by ASTRAEA. */
  prob?: bigint;
}

/** Deterministic replay fixture (JSON on disk under fixtures/, bigints as decimal strings). */
export interface ReplayFixture {
  name: string;
  description: string;
  symbol: string;
  /** Initial insurance fund balance, quote 1e6. */
  insuranceBalance: bigint;
  /** Base maintenance margin bps (default 500n). Replay uses THIS as the base for every rule;
   *  `riskParams.mmBaseBps` is ignored. */
  mmBaseBps: bigint;
  positions: PositionState[];
  steps: ReplayStep[];
  /** Overrides for DEFAULT_RISK_PARAMS (ASTRAEA rule). */
  riskParams?: Partial<RiskParams>;
}

/** Per-rule replay outcome. */
export interface ReplayRuleResult {
  rule: ReplayRule;
  /** PnL taken from each position by ADL, in fixture position order (0n if untouched). */
  takenByPosition: Allocation[];
  totalTaken: bigint;
  /** Sum of shortfalls (bad debt beyond insurance) that ADL had to cover. */
  shortfall: bigint;
  /**
   * SUM over ADL events of max(taken_e - shortfall_e, 0n) (not max(totalTaken - shortfall, 0n)).
   * Identity: totalTaken == shortfall - socialized + overshoot. 0n for every rule except
   * QUEUE_FULL_CLOSE.
   */
  overshoot: bigint;
  socialized: bigint;
  /** Number of distinct positions ADL touched. */
  positionsHit: number;
  /** Keys of liquidated positions in order of liquidation. */
  liquidated: KeyHex[];
  /** Number of ADL events (each liquidation leaving shortfall > 0). */
  adlEvents: number;
}

export interface ReplayResult {
  fixture: string;
  perRule: Record<ReplayRule, ReplayRuleResult>;
}

/** Golden vector file shapes (fixtures/golden/*.json; bigints as decimal strings on disk). */
export interface AdlGoldenCase {
  name: string;
  rule: AdlRule;
  shortfall: bigint;
  candidates: Candidate[];
  expected: AdlResult;
}
