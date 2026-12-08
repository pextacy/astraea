// Free public spot feed for MOCK markets (apps/keeper/src/client.ts fetchSpotPrice1e6): primary
// source, cross-check against the second exchange, refusal on divergence, JUP read from Kraken only.
// Offline: global fetch is replaced by fake Coinbase / Kraken answers.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSpotPrice1e6 } from "../apps/keeper/src/client.js";

type Prices = { coinbase?: Record<string, string | null>; kraken?: Record<string, string | null> };

function fakeExchanges(p: Prices) {
  const hits: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const cb = /api\.coinbase\.com\/v2\/prices\/([A-Z]+)-USD\/spot/.exec(u);
    if (cb) {
      hits.push(`coinbase:${cb[1]}`);
      const v = p.coinbase?.[cb[1]!];
      return v ? json({ data: { amount: v } }) : json({ errors: [{ id: "not_found" }] }, 404);
    }
    const kr = /api\.kraken\.com\/0\/public\/Ticker\?pair=([A-Z]+)USD/.exec(u);
    if (kr) {
      hits.push(`kraken:${kr[1]}`);
      const v = p.kraken?.[kr[1]!];
      return v ? json({ error: [], result: { [`X${kr[1]}ZUSD`]: { c: [v, "1"] } } }) : json({ error: ["EQuery:Unknown asset pair"] });
    }
    throw new Error(`unexpected url ${u}`);
  });
  return hits;
}

afterEach(() => vi.unstubAllGlobals());

describe("fetchSpotPrice1e6", () => {
  it("uses Coinbase when Kraken agrees", async () => {
    fakeExchanges({ coinbase: { SOL: "58.70" }, kraken: { SOL: "58.74" } });
    expect(await fetchSpotPrice1e6("SOL-PERP")).toBe(58_700_000n);
  });

  it("refuses a price when the two exchanges differ by more than 5%", async () => {
    fakeExchanges({ coinbase: { SOL: "58.70" }, kraken: { SOL: "70.00" } });
    await expect(fetchSpotPrice1e6("SOL-PERP")).rejects.toThrow(/differ by more than 5%/);
  });

  it("falls back to the primary alone when the cross-check source has no pair", async () => {
    fakeExchanges({ coinbase: { PENGU: "0.003322" }, kraken: {} });
    expect(await fetchSpotPrice1e6("PENGU-PERP")).toBe(3_322n);
  });

  it("fails when the primary source is down", async () => {
    fakeExchanges({ coinbase: {}, kraken: { SOL: "58.74" } });
    await expect(fetchSpotPrice1e6("SOL-PERP")).rejects.toThrow(/coinbase/);
  });

  it("reads JUP from Kraken only and never from Coinbase's unrelated JUP listing", async () => {
    const hits = fakeExchanges({ coinbase: { JUP: "0.0001302" }, kraken: { JUP: "0.19648" } });
    expect(await fetchSpotPrice1e6("JUP-PERP")).toBe(196_480n);
    expect(hits).toEqual(["kraken:JUP"]);
  });
});
