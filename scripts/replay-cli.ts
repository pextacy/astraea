/**
 * Offline crash replay in the terminal: runs @astraea/core `replay` on one fixture (or every
 * fixtures/cascade-*.json with --all) and prints, per rule, total taken from winners, shortfall,
 * overshoot (taken beyond what was needed), socialised loss, positions hit, liquidations and ADL
 * events. Same engine as the /replay page. No RPC, no keypair.
 *
 * Usage: pnpm replay [--fixture fixtures/cascade-gap-crash.json] [--all] [--json]
 * Exit code 0 = ok, 1 = unreadable or invalid fixture.
 */
import { parseArgs } from "node:util";
import { readFileSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { REPLAY_RULES, parseFixture, replay, type ReplayResult } from "@astraea/core";
import { REPO_ROOT } from "./lib/common.js";
import { fmt, runCli, toJson } from "./lib/accounts.js";

const DEFAULT_FIXTURE = resolve(REPO_ROOT, "fixtures/cascade-gap-crash.json");

const RULE_LABEL: Record<string, string> = {
  QUEUE_FULL_CLOSE: "Queue (full close)",
  QUEUE: "Queue",
  PRO_RATA_RISK: "Pro-rata risk",
  ASTRAEA: "Astraea",
};

export function allFixtures(): string[] {
  const dir = resolve(REPO_ROOT, "fixtures");
  return readdirSync(dir)
    .filter((f) => /^cascade-.*\.json$/.test(f))
    .sort()
    .map((f) => resolve(dir, f));
}

export function runFixture(path: string): ReplayResult {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`cannot read ${path}: ${(e as Error).message}`);
  }
  return replay(parseFixture(json));
}

function table(r: ReplayResult, file: string): string {
  const head = ["rule", "taken", "shortfall", "overshoot", "socialised", "hit", "liquidated", "ADL events"];
  const rows = REPLAY_RULES.map((rule) => {
    const x = r.perRule[rule];
    return [RULE_LABEL[rule] ?? rule, fmt(x.totalTaken), fmt(x.shortfall), fmt(x.overshoot), fmt(x.socialized), String(x.positionsHit), String(x.liquidated.length), String(x.adlEvents)];
  });
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(w[i]!) : c.padStart(w[i]!))).join("  ");
  // Loss pushed onto others = taken from winners + socialised; ties keep the later rule (Astraea last).
  const cost = (rule: (typeof REPLAY_RULES)[number]) => r.perRule[rule].totalTaken + r.perRule[rule].socialized;
  const best = REPLAY_RULES.reduce((a, b) => (cost(b) <= cost(a) ? b : a));
  return [
    `\n${r.fixture}  (${basename(file)}; amounts in USDC)`,
    `  ${line(head)}`,
    `  ${w.map((n) => "-".repeat(n)).join("  ")}`,
    ...rows.map((row) => `  ${line(row)}`),
    `  least loss pushed onto others (taken + socialised): ${RULE_LABEL[best] ?? best}`,
  ].join("\n");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: { fixture: { type: "string", multiple: true }, all: { type: "boolean", default: false }, json: { type: "boolean", default: false } },
    allowPositionals: false,
  });
  const files = values.all ? allFixtures() : (values.fixture ?? []).length > 0 ? values.fixture!.map((f) => resolve(f)) : [DEFAULT_FIXTURE];
  const results = files.map((f) => ({ file: f, result: runFixture(f) }));
  if (values.json) {
    console.log(toJson(results.map((x) => ({ file: basename(x.file), ...x.result }))));
    return 0;
  }
  for (const x of results) console.log(table(x.result, x.file));
  return 0;
}

if (process.argv[1] && /replay-cli\.[jt]s$/.test(process.argv[1])) runCli("replay", main);
