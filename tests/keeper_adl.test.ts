// Keeper ADL planning against the program's snapshot rules, and failure counting for /health.
// Offline: hand-built account views with only the fields the code reads.
import { describe, expect, it } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { planStep } from "../apps/keeper/src/adl.js";
import { countFailures } from "../apps/keeper/src/index.js";

const MARKET = Keypair.generate().publicKey;
const ZERO = new PublicKey(new Uint8Array(32));
const U128_MAX = (1n << 128n) - 1n;

function sortedKeys(n: number): PublicKey[] {
  return Array.from({ length: n }, () => Keypair.generate().publicKey).sort((a, b) => Buffer.compare(a.toBuffer(), b.toBuffer()));
}
const shorts = (keys: PublicKey[], size = 5_000_000n) => keys.map((address) => ({ address, market: MARKET, side: "SHORT", size }));
const market = (oiShort: bigint) => ({ openInterestLong: 0n, openInterestShort: oiShort }) as never;
const cursor = (lastKey: PublicKey, lastScore: bigint) =>
  ({ market: MARKET, bankruptSide: "LONG", lastKey, lastScore, rankedUntil: 0n, candidateCount: 0n, shortfallRemaining: 1n, rule: "QUEUE" }) as never;

describe("planStep snapshot (program restarts a snapshot that does not continue after last_key)", () => {
  const keys = sortedKeys(4);
  const pos = shorts(keys) as never;
  it("fresh snapshot sends every candidate-side position in key order", () => {
    expect(planStep(pos, market(20_000_000n), cursor(ZERO, 0n), null)?.keys).toEqual(keys);
  });
  it("a consistent partial snapshot continues after last_key", () => {
    expect(planStep(pos, market(20_000_000n), cursor(keys[1]!, 10_000_000n), null)?.keys).toEqual(keys.slice(2));
  });
  it("a snapshot that skipped a position restarts from the first key", () => {
    // Someone scanned only the highest key: scanned size 5 != our 20 up to that key.
    expect(planStep(pos, market(20_000_000n), cursor(keys[3]!, 5_000_000n), null)?.keys).toEqual(keys);
  });
  it("nothing listed but open interest left: no step", () => {
    expect(planStep([] as never, market(5_000_000n), cursor(ZERO, 0n), null)).toBeNull();
  });
  it("snapshot-complete cursors are not in the snapshot phase", () => {
    expect(planStep(pos, market(20_000_000n), cursor(ZERO, U128_MAX), null)?.phase).not.toBe("snapshot");
  });
});

describe("countFailures sees liquidator and ADL problems", () => {
  it("counts a stuck ADL event, not a budget stop or a dry run", () => {
    expect(countFailures({ done: false, stoppedReason: "adl_step rejected (AdlRankingMismatch)" })).toBe(1);
    expect(countFailures({ done: false, stoppedReason: "maxSteps (64) reached" })).toBe(0);
    expect(countFailures({ done: false, stoppedReason: "dry run (one simulated step)" })).toBe(0);
    expect(countFailures({ done: true })).toBe(0);
  });
  it("counts rejected liquidations but not races or an ADL halt", () => {
    const skipped = [{ reason: "error: InvalidArgument" }, { reason: "race: AccountNotInitialized" }, { reason: "error: x" }];
    expect(countFailures({ skipped, liquidated: [] })).toBe(2);
    expect(countFailures({ skipped: [], halted: "ADL in progress (liquidations resume after the cursor is done)" })).toBe(0);
    expect(countFailures({ skipped: [], halted: "market not found" })).toBe(1);
  });
});
