// JSON-RPC fetch layer for every web3.js Connection in the app (passed as `config.fetch`).
//
// With many markets on screen each card polls several accounts, and the public devnet RPC answers
// 429 ("Too many requests for a specific RPC call") long before the page has what it needs. This
// layer keeps the hooks unchanged and cuts the request count at the transport:
//   1. getAccountInfo calls issued within the same few milliseconds (same URL and same
//      commitment / encoding / dataSlice) are merged into one getMultipleAccounts (<= 100 keys),
//      and each caller gets back a normal getAccountInfo response;
//   2. identical read requests already in flight share one HTTP request;
//   3. 429 responses are retried quietly with exponential backoff and jitter.
// Writes (sendTransaction, ...) are never merged or shared; they only get the 429 retry.

type RpcBody = { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown };

/** First argument of fetch (string | URL | Request), without depending on the DOM lib. */
type FetchInput = Parameters<typeof fetch>[0];

const MERGE_WINDOW_MS = 8;
const MAX_KEYS = 100;
const MAX_RETRIES = 5;
const BASE_DELAY_MS = 300;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(input: FetchInput, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(input, init);
    if (res.status !== 429 || attempt >= MAX_RETRIES) return res;
    const retryAfter = Number(res.headers.get("retry-after"));
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : BASE_DELAY_MS * 2 ** attempt;
    await sleep(wait + Math.random() * BASE_DELAY_MS);
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function parseBody(init?: RequestInit): RpcBody | null {
  if (typeof init?.body !== "string") return null;
  try {
    const b = JSON.parse(init.body) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) && typeof (b as RpcBody).method === "string" ? (b as RpcBody) : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ 1. getAccountInfo merging

interface Waiter {
  id: unknown;
  key: string;
  resolve: (r: Response) => void;
  reject: (e: unknown) => void;
}
interface Group {
  url: FetchInput;
  init: RequestInit;
  config: unknown;
  waiters: Waiter[];
  timer: ReturnType<typeof setTimeout> | null;
}
const groups = new Map<string, Group>();
let batchSeq = 0;

async function flush(groupKey: string): Promise<void> {
  const g = groups.get(groupKey);
  if (!g) return;
  groups.delete(groupKey);
  if (g.timer) clearTimeout(g.timer);
  const keys = [...new Set(g.waiters.map((w) => w.key))];
  const body = { jsonrpc: "2.0", id: `astraea-batch-${++batchSeq}`, method: "getMultipleAccounts", params: g.config === undefined ? [keys] : [keys, g.config] };
  try {
    const res = await fetchWithRetry(g.url, { ...g.init, body: JSON.stringify(body) });
    const json = (await res.json()) as { error?: unknown; result?: { context: unknown; value: unknown[] } };
    if (!res.ok || json.error || !json.result || !Array.isArray(json.result.value)) {
      const error = json.error ?? { code: res.status, message: `getMultipleAccounts failed (HTTP ${res.status})` };
      for (const w of g.waiters) w.resolve(jsonResponse({ jsonrpc: "2.0", id: w.id, error }));
      return;
    }
    const byKey = new Map(keys.map((k, i) => [k, json.result!.value[i] ?? null]));
    for (const w of g.waiters) {
      w.resolve(jsonResponse({ jsonrpc: "2.0", id: w.id, result: { context: json.result.context, value: byKey.get(w.key) ?? null } }));
    }
  } catch (e) {
    for (const w of g.waiters) w.reject(e);
  }
}

function queueAccountInfo(input: FetchInput, init: RequestInit, body: RpcBody): Promise<Response> {
  const params = body.params as unknown[];
  const config = params[1];
  const groupKey = `${String(input)}|${JSON.stringify(config ?? null)}`;
  return new Promise<Response>((resolve, reject) => {
    let g = groups.get(groupKey);
    if (!g) {
      g = { url: input, init, config, waiters: [], timer: null };
      groups.set(groupKey, g);
      g.timer = setTimeout(() => void flush(groupKey), MERGE_WINDOW_MS);
    }
    g.waiters.push({ id: body.id, key: String(params[0]), resolve, reject });
    if (new Set(g.waiters.map((w) => w.key)).size >= MAX_KEYS) void flush(groupKey);
  });
}

// ------------------------------------------------------------------ 2. shared identical reads

const inflight = new Map<string, Promise<{ status: number; text: string }>>();

async function sharedRead(input: FetchInput, init: RequestInit, body: RpcBody): Promise<Response> {
  const key = `${String(input)}|${String(body.method)}|${JSON.stringify(body.params ?? null)}`;
  let p = inflight.get(key);
  if (!p) {
    p = fetchWithRetry(input, init)
      .then(async (r) => ({ status: r.status, text: await r.text() }))
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  const { status, text } = await p;
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return jsonResponse({ ...json, id: body.id }, status);
  } catch {
    return new Response(text, { status });
  }
}

// ------------------------------------------------------------------ entry point

/** Drop-in `fetch` for `new Connection(url, { fetch: rpcFetch })`. */
export async function rpcFetch(input: FetchInput, init?: RequestInit): Promise<Response> {
  const body = parseBody(init);
  if (!body || !init) return fetchWithRetry(input, init);
  const method = String(body.method);
  if (method === "getAccountInfo" && Array.isArray(body.params) && typeof body.params[0] === "string") {
    return queueAccountInfo(input, init, body);
  }
  if (method.startsWith("get")) return sharedRead(input, init, body);
  return fetchWithRetry(input, init);
}

/** Connection config used across the app: confirmed reads through the batching fetch. */
export const CONNECTION_CONFIG = {
  commitment: "confirmed" as const,
  fetch: rpcFetch as unknown as typeof fetch,
  // rpcFetch already retries 429 quietly; web3.js' own retry would log every attempt as an error.
  disableRetryOnRateLimit: true,
};
