// Keeper pure helpers added for devnet operation: pm-AMM field-name normalisation (the raw IDL
// coder returns snake_case), the mock-oracle feeder's exact decimal parsing and ticker mapping,
// and the Pyth API key file reader. Offline only: no RPC, no keypair, no .env.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pmYesProbability1e6 } from "@astraea/core";
import { camelKeys, decimalTo1e6, spotBase } from "../apps/keeper/src/client.js";
import { KEEPER_DUTIES, parseDuties, parseKeeperArgs } from "../apps/keeper/src/config.js";

describe("camelKeys (pm-AMM Market decode)", () => {
  it("maps the snake_case fields the probability math reads", () => {
    const m = camelKeys({ l_zero: 5n, reserve_yes: 1n, reserve_no: 2n, end_ts: 100n, last_accrual_ts: 10n, winning_side: 0, initial_price: 7n });
    expect(Object.keys(m).sort()).toEqual(["endTs", "initialPrice", "lZero", "lastAccrualTs", "reserveNo", "reserveYes", "winningSide"]);
  });
  it("leaves camelCase keys unchanged and keeps values", () => {
    expect(camelKeys({ lZero: 3n, name: [1, 2] })).toEqual({ lZero: 3n, name: [1, 2] });
  });
  it("feeds pmYesProbability1e6 with bigints (the old snake_case bug threw 'Cannot mix BigInt')", () => {
    const m = camelKeys({ l_zero: 1n << 48n, reserve_yes: 1000n, reserve_no: 1000n, end_ts: 86_400n, last_accrual_ts: 0n }) as Record<string, bigint>;
    const p = pmYesProbability1e6(m.lZero!, m.reserveYes!, m.reserveNo!, m.endTs!, m.lastAccrualTs!);
    expect(p).toBe(500_000n);
  });
});

describe("decimalTo1e6 (mock feeder, no floats)", () => {
  it.each([
    ["74.7", 74_700_000n],
    ["63559.495", 63_559_495_000n],
    ["1", 1_000_000n],
    ["0.1234567", 123_456n],
    ["150.000001", 150_000_001n],
  ])("%s -> %s", (s, want) => expect(decimalTo1e6(s)).toBe(want));
  it.each(["-1", "1e3", "abc", "", "1.2.3"])("rejects %j", (s) => expect(() => decimalTo1e6(s)).toThrow());
});

describe("spotBase", () => {
  it.each([
    ["SOL-PERP", "SOL"],
    ["BTC-PERP", "BTC"],
    ["SOLDEMO-PERP", "SOL"],
    ["ETH-PERP", "ETH"],
    ["JUP-PERP", "JUP"],
  ])("%s -> %s", (sym, want) => expect(spotBase(sym)).toBe(want));
  it("rejects a symbol without a ticker", () => expect(() => spotBase("1-PERP")).toThrow());
});

describe("keeper CLI: --pyth-api-key-file and --mock-feed", () => {
  it("parses the new flags", () => {
    const o = parseKeeperArgs(["--keypair", "/k.json", "--pyth-api-key-file", "/key.txt", "--mock-feed", "coinbase"]);
    expect(o.pythApiKeyFile).toBe("/key.txt");
    expect(o.mockFeed).toBe("coinbase");
  });
  it("defaults: no key file, free spot feeder on", () => {
    const o = parseKeeperArgs(["--keypair", "/k.json"]);
    expect(o.pythApiKeyFile).toBeUndefined();
    expect(o.mockFeed).toBe("coinbase");
  });
  it("--mock-feed off disables the feeder", () => {
    expect(parseKeeperArgs(["--keypair", "/k.json", "--mock-feed", "off"]).mockFeed).toBeUndefined();
  });
  it("rejects an unknown mock feed source", () => {
    expect(() => parseKeeperArgs(["--keypair", "/k.json", "--mock-feed", "binance"])).toThrow(/coinbase/);
  });
  it("key file exists for the loader (first non-empty line is used)", () => {
    const dir = mkdtempSync(join(tmpdir(), "astraea-key-"));
    const f = join(dir, "pyth.key");
    writeFileSync(f, "\n  test-key-123  \n");
    expect(parseKeeperArgs(["--keypair", "/k.json", "--pyth-api-key-file", f]).pythApiKeyFile).toBe(f);
  });
});

describe("keeper CLI: operations flags (--duties, --status-file, --jitter, --alert-cooldown, --tick-warn-ms, --print-config)", () => {
  const base = ["--keypair", "/k.json"];
  it("defaults: every duty, no status file, no jitter, 5 min alert cooldown, no slow-tick warning", () => {
    const o = parseKeeperArgs(base);
    expect(o.duties).toEqual([...KEEPER_DUTIES]);
    expect(o.statusFile).toBeUndefined();
    expect(o.jitterMs).toBe(0);
    expect(o.alertCooldownMs).toBe(300_000);
    expect(o.tickWarnMs).toBe(0);
    expect(o.printConfig).toBe(false);
  });
  it("--duties keeps run order, trims and de-duplicates", () => {
    expect(parseDuties("twap, adl,twap")).toEqual(["adl", "twap"]);
    expect(parseKeeperArgs([...base, "--duties", "windows,liquidator"]).duties).toEqual(["liquidator", "windows"]);
  });
  it("--duties rejects unknown or empty lists", () => {
    expect(() => parseDuties("foo")).toThrow(/unknown duty/);
    expect(() => parseDuties(",")).toThrow(/at least one/);
    expect(() => parseKeeperArgs([...base, "--duties", "liquidator,nope"])).toThrow(/nope/);
  });
  it("parses the numeric flags and resolves the status file path", () => {
    const o = parseKeeperArgs([...base, "--jitter", "750", "--alert-cooldown", "60", "--tick-warn-ms", "4000", "--status-file", "status.json", "--print-config"]);
    expect(o.jitterMs).toBe(750);
    expect(o.alertCooldownMs).toBe(60_000);
    expect(o.tickWarnMs).toBe(4_000);
    expect(o.statusFile?.endsWith("status.json")).toBe(true);
    expect(o.statusFile?.startsWith("/")).toBe(true);
    expect(o.printConfig).toBe(true);
  });
  it("rejects negative or non-numeric values", () => {
    expect(() => parseKeeperArgs([...base, "--jitter=-1"])).toThrow();
    expect(() => parseKeeperArgs([...base, "--alert-cooldown", "soon"])).toThrow();
  });
});

import { mayHaveChangedChain } from "../apps/keeper/src/index.js";

describe("keeper: snapshot reuse across duties (mayHaveChangedChain)", () => {
  it("reuses the snapshot after duties that only looked", () => {
    expect(mayHaveChangedChain([{ status: "skipped" }, { status: "benign" }])).toBe(false);
    expect(mayHaveChangedChain({ liquidated: [], skipped: [], adlOpened: false, scanned: 3 })).toBe(false);
    expect(mayHaveChangedChain({ steps: 0, done: true })).toBe(false);
  });
  it("re-reads after anything that may have written", () => {
    expect(mayHaveChangedChain([{ status: "skipped" }, { status: "sent" }])).toBe(true);
    expect(mayHaveChangedChain({ status: "transient" })).toBe(true);
    expect(mayHaveChangedChain({ liquidated: ["x"], skipped: [] })).toBe(true);
    expect(mayHaveChangedChain({ liquidated: [], adlOpened: true })).toBe(true);
    expect(mayHaveChangedChain({ steps: 2, done: true })).toBe(true);
  });
  it("treats unknown or empty results as changed", () => {
    expect(mayHaveChangedChain(undefined)).toBe(true);
    expect(mayHaveChangedChain({ whatever: 1 })).toBe(true);
  });
});
