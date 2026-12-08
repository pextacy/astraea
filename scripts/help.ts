/**
 * Lists every `pnpm <script>` of the root package.json, grouped, with a one-line description.
 * Offline; reads package.json only. Scripts without a description here are listed under "other",
 * so a new script never disappears from the list.
 *
 * Usage: pnpm help-cli [--json]   (`pnpm help` is pnpm's own command)
 */
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_ROOT } from "./lib/common.js";
import { runCli } from "./lib/accounts.js";

type Group = "setup" | "read-only" | "keeper" | "dev";

const GROUP_TITLE: Record<Group | "other", string> = {
  setup: "Setup and devnet actions (need --keypair)",
  "read-only": "Read-only (no keypair, sends nothing)",
  keeper: "Keeper",
  dev: "Build, test and development",
  other: "Other",
};

export const DESCRIPTIONS: Record<string, [Group, string]> = {
  "bootstrap-devnet": ["setup", "deploy + test USDC mint + markets + windows + smoke test, in one go"],
  "create-usdc": ["setup", "create the devnet test USDC mint and write it to config/devnet.json"],
  faucet: ["setup", "claim or mint test USDC to a wallet"],
  "init-markets": ["setup", "initialise the perp markets, vaults and insurance funds"],
  "open-window": ["setup", "open (or roll) an ADL-risk window on pm-AMM for a market"],
  "demo-cascade": ["setup", "scripted liquidation cascade + ADL on a local validator (demo shot)"],
  "smoke-devnet": ["setup", "end-to-end smoke test against the deployed program"],
  status: ["read-only", "every market: price and age, OI, funding, margin, insurance, ADL, window"],
  positions: ["read-only", "positions of one market: health, liquidatable flag, ADL rank (--csv)"],
  windows: ["read-only", "ADL-risk windows per market: status, TWAP, seed liquidity"],
  "adl-events": ["read-only", "ADL events with takes per position and a conservation check"],
  wallet: ["read-only", "a wallet's SOL, test USDC, faucet record and positions"],
  snapshot: ["read-only", "every program account decoded to JSON"],
  funding: ["read-only", "skew, funding rate/h and APR, live index, drift; --owner for funding owed"],
  insurance: ["read-only", "insurance balance, lifetime flows, fee share, coverage of open notional"],
  "adl-sim": ["read-only", "what-if ADL of a shortfall on live positions, Queue vs pro-rata"],
  health: ["read-only", "one wallet's positions: health, liquidation price, distance (--watch)"],
  replay: ["read-only", "offline crash replay of a fixture, every rule side by side (--all)"],
  preflight: ["read-only", "environment checklist before a deploy or demo"],
  "help-cli": ["read-only", "this list"],
  keeper: ["keeper", "run the keeper (liquidations, ADL, windows, TWAP, add-on, funding)"],
  build: ["dev", "build every package and app"],
  "build:core": ["dev", "build packages/core (needed before CLIs that import it)"],
  test: ["dev", "vitest suite (tests/)"],
  "test:rust": ["dev", "cargo test of the program crate"],
  typecheck: ["dev", "typecheck every package and the scripts"],
  web: ["dev", "Next.js dev server for the web app"],
  golden: ["dev", "regenerate golden vectors (fixtures/golden)"],
  "golden:check": ["dev", "check the golden vectors are up to date"],
  script: ["dev", "run any TypeScript file with tsx"],
};

export function groupScripts(names: string[]): Record<Group | "other", { name: string; description: string }[]> {
  const out: Record<Group | "other", { name: string; description: string }[]> = { setup: [], "read-only": [], keeper: [], dev: [], other: [] };
  for (const name of names) {
    // pre/post hooks of another script are not commands of their own.
    if (/^(pre|post)/.test(name) && names.includes(name.replace(/^(pre|post)/, ""))) continue;
    const d = DESCRIPTIONS[name];
    if (d) out[d[0]].push({ name, description: d[1] });
    else out.other.push({ name, description: "" });
  }
  return out;
}

async function main(): Promise<number> {
  const { values } = parseArgs({ args: process.argv.slice(2).filter((a) => a !== "--"), options: { json: { type: "boolean", default: false } }, allowPositionals: false });
  const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const groups = groupScripts(Object.keys(pkg.scripts ?? {}).sort());
  if (values.json) {
    console.log(JSON.stringify(groups, null, 2));
    return 0;
  }
  const width = Math.max(...Object.values(groups).flat().map((s) => s.name.length));
  for (const g of ["setup", "read-only", "keeper", "dev", "other"] as const) {
    if (groups[g].length === 0) continue;
    console.log(`\n${GROUP_TITLE[g]}`);
    for (const s of groups[g]) console.log(`  pnpm ${s.name.padEnd(width)}  ${s.description}`);
  }
  console.log("\nRead-only commands take --config <path> and --rpc <url>; most take --json.");
  return 0;
}

if (process.argv[1] && /help\.[jt]s$/.test(process.argv[1])) runCli("help-cli", main);
