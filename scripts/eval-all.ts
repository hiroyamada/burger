// Evaluate the approaches on the dev and holdout sets and write the results for the Eval page.
//   node_modules/.bin/tsx scripts/eval-all.ts --estimator naive|minimum_state|questions_decomp|lean_state|questions_lean_state|all [--split dev|holdout|both] [--cap 1.5] [--mock] [--no-cache]
// Output: logs/eval/<timestamp>.json (this run) and logs/eval/latest.json (latest result per estimator, merged across runs).
// Live spend (cache misses) is summed from each run and the script stops before exceeding --cap.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
const flag = (k: string) => process.argv.includes(k);
const SEGMENT = ["lean_state", "questions_lean_state"]; // the segment-engine approaches, run by src/eval-typed.ts
const ALL = ["lean_state", "questions_lean_state", "minimum_state", "questions_decomp", "naive"] as const;
const sel = arg("--estimator") ?? "all";
const which = (sel === "all" ? [...ALL] : sel.split(",")) as (typeof ALL)[number][];
for (const e of which) if (!ALL.includes(e)) { console.error(`unknown estimator ${e}`); process.exit(2); }
const splits = (arg("--split") ?? "both") === "both" ? ["dev", "holdout"] : arg("--split")!.split(","); // e.g. dev,holdout,interim,synth
const cap = Number(arg("--cap") ?? 1.5);
// rough per-split worst-case guesses for the cap check (cache misses only)
const est: Record<string, number> = { lean_state: 0.12, questions_lean_state: 0.12, minimum_state: 0.08, questions_decomp: 0.3, naive: 0.15 };
const guessFor = (e: string, split: string) => (split === "synth" ? 0.05 : SEGMENT.includes(e) && split === "interim" ? 0.01 : est[e]!);
const TSX = "node_modules/.bin/tsx", tmp = mkdtempSync(join(tmpdir(), "eval-all-"));
const common = [...(flag("--mock") ? ["--mock"] : []), ...(flag("--no-cache") ? ["--no-cache"] : [])];
const scriptFor = (e: string, split: string): string[] =>
  SEGMENT.includes(e) ? ["src/eval-typed.ts", "--split", split, "--variant", e, "--seg", "c", "--concurrency", "4", "--cap", String(Math.max(0.01, cap - spent).toFixed(4))]
  : e === "minimum_state" ? ["src/eval-minimum_state.ts", "--split", split, "--concurrency", "4"]
  : ["src/eval.ts", "--split", split, "--estimator", e, "--words", arg("--words") ?? "3", "--concurrency", "4"];

interface Run { split: string; [k: string]: any }
const out: Record<string, Record<string, Run>> = {};
let spent = 0;
for (const e of which) for (const split of splits) {
  const guess = guessFor(e, split) * (flag("--mock") ? 0 : 1);
  if (spent + guess > cap) { console.log(`SKIP ${e}/${split}: estimated $${guess} would exceed the cap $${cap} (spent $${spent.toFixed(4)})`); continue; }
  const f = join(tmp, `${e}-${split}.json`);
  const r = spawnSync(TSX, [...scriptFor(e, split), ...common, "--json", f], { encoding: "utf8", env: process.env, timeout: 900_000 });
  if (r.status !== 0) { console.log(`FAIL ${e}/${split}: ${(r.stderr || r.stdout).slice(-300)}`); continue; }
  const j = JSON.parse(readFileSync(f, "utf8")); (out[e] ??= {})[split] = j; spent += j.live ?? 0;
  console.log(`done ${e}/${split}: ${j.ok}/${j.n} exact=${j.exactPct.toFixed(1)}%  p50=${Math.round(j.latP50)}ms  $/req=${j.costPerReq.toFixed(5)}  live $${(j.live ?? 0).toFixed(4)} (total $${spent.toFixed(4)})`);
}

const dir = "logs/eval"; mkdirSync(dir, { recursive: true });
const at = new Date().toISOString(), stamp = at.replace(/[:.]/g, "-");
writeFileSync(`${dir}/${stamp}.json`, JSON.stringify({ at, cap, mock: flag("--mock"), spentLive: spent, results: out }, null, 1));
if (!flag("--mock")) { // mock runs never overwrite the real latest.json
  const latestFile = `${dir}/latest.json`;
  const latest = existsSync(latestFile) ? JSON.parse(readFileSync(latestFile, "utf8")) : { results: {}, spentLive: 0 };
  for (const [e, byS] of Object.entries(out)) for (const [s, v] of Object.entries(byS)) (latest.results[e] ??= {})[s] = { ...v, at };
  latest.updatedAt = at; latest.spentLive = (latest.spentLive ?? 0) + spent;
  writeFileSync(latestFile, JSON.stringify(latest, null, 1));
}

const fmt = (x: number, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
console.log("\n| approach | dev exact | holdout exact | ghostItems/utt | finalExtra/utt | p50 ms | p90 ms | tokens/req | $/req |\n|---|---|---|---|---|---|---|---|---|");
for (const e of which) {
  const d = out[e]?.dev, h = out[e]?.holdout, both = [d, h].filter(Boolean) as Run[];
  if (!both.length) continue;
  const avg = (k: string) => both.reduce((s, x) => s + x[k] * x.n, 0) / both.reduce((s, x) => s + x.n, 0);
  console.log(`| ${e} | ${d ? `${fmt(d.exactPct, 1)}% (${d.ok}/${d.n})` : "-"} | ${h ? `${fmt(h.exactPct, 1)}% (${h.ok}/${h.n})` : "-"} | ${fmt(avg("ghostItemsPerUtt"), 2)} | ${fmt(avg("finalExtraPerUtt"), 2)} | ${fmt(Math.max(...both.map((x) => x.latP50)))} | ${fmt(Math.max(...both.map((x) => x.latP90)))} | ${fmt(Math.max(...both.map((x) => x.tokensPerReq)))} | $${fmt(Math.max(...both.map((x) => x.costPerReq)), 5)} |`);
}
console.log(`\nLive spend this run (cache misses): $${spent.toFixed(4)}  (cap $${cap})`);
