// One read of everything the /markets table and the /embed card show for a market: display mark
// price, insurance balance and the current ADL-risk window's implied probability. Read-only.
import { fundingRatePpmPerHour } from "@astraea/core";
import { decodePmMarket, toInsuranceFundView, toMarketView, toRiskWindowView, type MarketView, type RiskWindowView } from "@/lib/accounts";
import { fetchMarkPrice, type MarkPrice, type ProgramContext } from "@/lib/hooks";
import { pmYesProbability } from "@/lib/metrics";
import { insurancePda } from "@/lib/pda";

export interface MarketSummary {
  market: MarketView;
  mark: MarkPrice | null;
  insurance: bigint | null;
  window: RiskWindowView | null;
  /** Implied YES probability (ADL triggers in the current window), 1e6. */
  probability1e6: bigint | null;
  /** Hourly funding rate, ppm of price (positive = longs pay). */
  fundingPpmPerHour: bigint;
  /** Annualised funding at the current skew, ppm (rate * 8760). */
  fundingPpmPerYear: bigint;
  /** Long share of open interest, 1e6 (null when there is none). */
  longShare1e6: bigint | null;
  /** Open interest notional (long + short) at the mark, quote 1e6. */
  oiNotional: bigint;
}

type Ctx = Pick<ProgramContext, "program" | "connection">;

export async function loadMarketSummary({ program, connection }: Ctx, market: MarketView): Promise<MarketSummary> {
  const [mark, insRaw, winRaw] = await Promise.all([
    fetchMarkPrice(program, connection, market),
    program.account.insuranceFund.fetchNullable(insurancePda(market.address)).catch(() => null),
    market.currentRiskWindow ? program.account.riskWindow.fetchNullable(market.currentRiskWindow).catch(() => null) : Promise.resolve(null),
  ]);
  const window = winRaw && market.currentRiskWindow ? toRiskWindowView(market.currentRiskWindow, winRaw) : null;
  let probability1e6: bigint | null = null;
  if (window) {
    try {
      const info = await connection.getAccountInfo(window.pmMarket, "confirmed");
      if (info) probability1e6 = pmYesProbability(decodePmMarket(window.pmMarket, info.data));
    } catch {
      probability1e6 = null;
    }
  }
  const oiL = market.openInterestLong;
  const oiS = market.openInterestShort;
  const ppmH = fundingRatePpmPerHour(oiL, oiS);
  const price = mark?.price ?? market.lastPrice;
  return {
    market,
    mark,
    insurance: insRaw ? toInsuranceFundView(insurancePda(market.address), insRaw).balance : null,
    window,
    probability1e6,
    fundingPpmPerHour: ppmH,
    fundingPpmPerYear: ppmH * 8_760n,
    longShare1e6: oiL + oiS === 0n ? null : (oiL * 1_000_000n) / (oiL + oiS),
    oiNotional: ((oiL + oiS) * price) / 1_000_000n,
  };
}

/** Every market on chain, summarised, sorted by symbol. */
export async function loadAllSummaries(ctx: Ctx): Promise<MarketSummary[]> {
  const all = await ctx.program.account.market.all();
  const markets = all.map((a) => toMarketView(a.publicKey, a.account)).sort((a, b) => a.symbol.localeCompare(b.symbol));
  return Promise.all(markets.map((m) => loadMarketSummary(ctx, m)));
}

/** Signed ppm as a percentage with 4 decimals, e.g. 125 -> "0.0125%". */
export function ppmPct(ppm: bigint, decimals = 4): string {
  const neg = ppm < 0n;
  const a = neg ? -ppm : ppm;
  const whole = a / 10_000n;
  const frac = (a % 10_000n).toString().padStart(4, "0").slice(0, decimals);
  return `${neg ? "-" : ""}${whole}${decimals > 0 ? `.${frac}` : ""}%`;
}
