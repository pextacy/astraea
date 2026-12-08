// Web RPC transport (apps/web/src/lib/rpcBatch.ts): getAccountInfo merging, shared identical reads,
// quiet 429 retry, writes never merged. Pure, offline: global fetch is replaced by a fake RPC.
import { afterEach, describe, expect, it, vi } from "vitest";
import { rpcFetch } from "../apps/web/src/lib/rpcBatch.js";

const URL_ = "https://rpc.test";
type Call = { method: string; params: unknown[]; id: unknown };

function fakeRpc(handler: (c: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const c = JSON.parse(String(init.body)) as Call;
    calls.push(c);
    const { status = 200, body } = handler(c);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  return calls;
}

const post = (method: string, params: unknown[], id: unknown) =>
  rpcFetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }).then(
    (r) => r.json() as Promise<Record<string, any>>,
  );

afterEach(() => vi.unstubAllGlobals());

describe("rpcFetch", () => {
  it("merges concurrent getAccountInfo calls into one getMultipleAccounts and answers each caller", async () => {
    const calls = fakeRpc((c) => ({
      body: { jsonrpc: "2.0", id: c.id, result: { context: { slot: 7 }, value: (c.params[0] as string[]).map((k) => (k === "missing" ? null : { data: [k, "base64"] })) } },
    }));
    const cfg = { encoding: "base64", commitment: "confirmed" };
    const keys = ["a", "b", "missing", "a", "c"];
    const out = await Promise.all(keys.map((k, i) => post("getAccountInfo", [k, cfg], i + 1)));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("getMultipleAccounts");
    expect(calls[0]!.params).toEqual([["a", "b", "missing", "c"], cfg]);
    out.forEach((r, i) => {
      expect(r.id).toBe(i + 1);
      expect(r.result.context).toEqual({ slot: 7 });
      expect(r.result.value).toEqual(keys[i] === "missing" ? null : { data: [keys[i], "base64"] });
    });
  });

  it("keeps different commitments in separate batches", async () => {
    const calls = fakeRpc((c) => ({ body: { jsonrpc: "2.0", id: c.id, result: { context: { slot: 1 }, value: (c.params[0] as string[]).map(() => null) } } }));
    await Promise.all([post("getAccountInfo", ["a", { commitment: "confirmed" }], 1), post("getAccountInfo", ["b", { commitment: "finalized" }], 2)]);
    expect(calls.map((c) => c.method)).toEqual(["getMultipleAccounts", "getMultipleAccounts"]);
  });

  it("passes an RPC error of the batch to every caller", async () => {
    fakeRpc((c) => ({ body: { jsonrpc: "2.0", id: c.id, error: { code: -32602, message: "bad key" } } }));
    const out = await Promise.all([post("getAccountInfo", ["x", {}], "p"), post("getAccountInfo", ["y", {}], "q")]);
    expect(out.map((r) => [r.id, r.error.message])).toEqual([
      ["p", "bad key"],
      ["q", "bad key"],
    ]);
  });

  it("shares one request between identical concurrent reads, with each caller's own id", async () => {
    const calls = fakeRpc((c) => ({ body: { jsonrpc: "2.0", id: c.id, result: { context: { slot: 3 }, value: 42 } } }));
    const out = await Promise.all([post("getBalance", ["k"], 10), post("getBalance", ["k"], 11), post("getBalance", ["other"], 12)]);
    expect(calls).toHaveLength(2);
    expect(out.map((r) => r.id)).toEqual([10, 11, 12]);
  });

  it("never shares writes", async () => {
    const calls = fakeRpc((c) => ({ body: { jsonrpc: "2.0", id: c.id, result: "sig" } }));
    await Promise.all([post("sendTransaction", ["tx"], 1), post("sendTransaction", ["tx"], 2)]);
    expect(calls).toHaveLength(2);
  });

  it("retries a 429 quietly and returns the eventual success", async () => {
    let n = 0;
    const calls = fakeRpc((c) => (++n < 3 ? { status: 429, body: { error: "slow down" } } : { body: { jsonrpc: "2.0", id: c.id, result: 5 } }));
    const r = await post("getSlot", [], 9);
    expect(calls).toHaveLength(3);
    expect(r).toEqual({ jsonrpc: "2.0", id: 9, result: 5 });
  });
});
