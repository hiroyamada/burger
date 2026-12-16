// minimum_state eval CLI. Variants: MINIMUM_STATE_VARIANT=A (default: whole tail) | B (marker choice) | C (prefix fan-out); MINIMUM_STATE_REPLACE=1 enables the replace op.
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { CONFIG } from "./config.ts";
import { MENU } from "./menu.ts";
import { estimateOp, estimateOpB } from "./minimum_state.ts";
import { envFromProcess } from "./jev.ts";
import { loadDotenv } from "./env.ts";
import { loadCases, lastMentionEnd, pct, fmt, type Split } from "./eval-common.ts";
import { simulate, type SimOpts, type Variant } from "./minimum_state-sim.ts";

loadDotenv();
const { values: a } = parseArgs({
  options: {
    mock: { type: "boolean" }, model: { type: "string" }, "no-cache": { type: "boolean" }, only: { type: "string" },
    concurrency: { type: "string", default: "3" }, "ms-per-char": { type: "string", default: "70" },
    "pause-ms": { type: "string", default: "700" }, trace: { type: "string" }, raw: { type: "string" },
    split: { type: "string", default: "dev" }, variant: { type: "string" }, tau: { type: "string", default: "0.5" },
    "tau-silence": { type: "string", default: "0.5" }, "max-n": { type: "string", default: "12" }, dump: { type: "string" }, json: { type: "string" }, list: { type: "boolean" }, thr: { type: "string" }, "thr-sil": { type: "string" }, drop: { type: "string" },
  },
});
const env = envFromProcess({ ...(a.mock ? { mock: true } : {}), ...(a.model ? { model: a.model } : {}) });
const REPLACE = process.env.MINIMUM_STATE_REPLACE !== "0";
const variant = ((a.variant ?? process.env.MINIMUM_STATE_VARIANT ?? "A").toUpperCase()) as Variant;
const opts: SimOpts = { variant, replace: REPLACE, env, cache: !a["no-cache"], msPerChar: Number(a["ms-per-char"]), pauseMs: Number(a["pause-ms"]),
  tau: Number(a.tau), tauSilence: Number(a["tau-silence"]), maxN: Number(a["max-n"]),
  ...(a.thr ? { thr: Number(a.thr) } : {}), ...(a["thr-sil"] ? { thrSil: Number(a["thr-sil"]) } : {}),
  drop: a.drop ? { lo: Number(a.drop.split(",")[0]), delta: Number(a.drop.split(",")[1] ?? 0.25) } : null };
const label = `minimum_state ${variant}, MINIMUM_STATE_REPLACE=${REPLACE ? 1 : 0}${variant === "B" ? `, tau=${opts.tau}/${opts.tauSilence}` : ""}${variant === "C" ? `, N=${opts.maxN}` : ""}${opts.thr ? `, thr=${opts.thr}` : ""}${opts.drop ? `, drop=${a.drop}` : ""}`;

if (a.raw) { // show the raw response for a given fragment
  const r: any = variant === "B" ? await estimateOpB(a.raw, env, { replace: REPLACE, cache: false }) : await estimateOp(a.raw, env, { replace: REPLACE, cache: false });
  console.log(label, "tail:", a.raw);
  console.log(JSON.stringify({ ...r, usage: undefined, raw: undefined }, null, 1));
  process.exit(0);
}

const cases = loadCases(a.only, a.split as Split);
console.log(env.mock ? "*** MOCK mode: fake Jev. The numbers say nothing about accuracy ***" : `model=${env.model} base=${env.baseURL ?? "https://api.typesafe.ai"}`);
console.log(`[${label}] split=${a.split} cases=${cases.length} items=${MENU.length} speed=${opts.msPerChar}ms/char pause=${opts.pauseMs}ms silence=${CONFIG.MINIMUM_STATE_SILENCE_MS}ms\n`);

const results: Awaited<ReturnType<typeof simulate>>[] = new Array(cases.length);
let next = 0;
await Promise.all(Array.from({ length: Number(a.concurrency) }, async () => {
  while (next < cases.length) { const i = next++; results[i] = await simulate(cases[i], opts); }
}));

const okN = results.filter((r) => r.ok).length;
const sum = (f: (r: (typeof results)[number]) => number) => results.reduce((s, r) => s + f(r), 0);
const lags = results.flatMap((r) => r.lags), lats = results.flatMap((r) => r.latencies);
console.log("== accuracy by category ==");
for (const cat of [...new Set(cases.map((c) => c.category))]) {
  const rs = results.filter((r) => r.c.category === cat);
  console.log(`  ${cat.padEnd(16)} ${rs.filter((r) => r.ok).length}/${rs.length}`);
}
console.log("\n== metrics ==");
console.log(`final exact         ${fmt((okN / results.length) * 100, 1)}% (${okN}/${results.length})`);
console.log(`ghosts/utt          ${fmt(sum((r) => r.ghosts.length) / results.length, 2)}`);
console.log(`display lag median  ${fmt(pct(lags, 50))}ms (p95 ${fmt(pct(lags, 95))}ms, n=${lags.length})`);
console.log(`request latency p50/p95  ${fmt(pct(lats, 50))}ms / ${fmt(pct(lats, 95))}ms (n=${lats.length})`);
console.log(`requests/utt        ${fmt(sum((r) => r.requests) / results.length, 1)}   applied ops/utt ${fmt(sum((r) => r.ops) / results.length, 1)}`);
console.log(`per order           ${fmt(sum((r) => r.tokens) / results.length)} input tokens, $${(sum((r) => r.cost) / results.length).toFixed(5)}   total $${sum((r) => r.cost).toFixed(4)}   live spend this run (cache misses) $${sum((r) => r.liveCost).toFixed(4)}`);
console.log(`order01: ${results.filter((r) => r.c.id.startsWith("order01")).map((r) => `${r.c.id}=${r.ok ? "OK" : "NG"}`).join(" ") || "(none in this split)"}`);
if (a.list) console.log("IDs OK: " + results.filter((r) => r.ok).map((r) => r.c.id).join(" "));
const fails = results.filter((r) => !r.ok);
if (fails.length) {
  console.log("\n== failures ==");
  for (const r of fails) { console.log(`- [${r.c.id}] ${r.c.utterance}`); r.wrong.forEach((w) => console.log(`    ${w}`)); }
}
const gh = results.filter((r) => r.ghosts.length);
if (gh.length) {
  console.log("\n== ghosts ==");
  for (const r of gh) for (const g of r.ghosts) console.log(`- [${r.c.id}] ${g.id} x${g.qty} at t=${Math.round(g.t)}ms (fragment "${g.text}")`);
}
if (a.trace) for (const r of results.filter((r) => r.c.id.includes(a.trace!))) { console.log(`\n== trace ${r.c.id}: ${r.c.utterance}`); r.trace.forEach((l) => console.log(l)); }
if (a.dump) (await import("node:fs")).writeFileSync(a.dump, JSON.stringify(results.map((r) => ({ id: r.c.id, ok: r.ok, reqLog: r.reqLog })), null, 0));

if (a.json) {
  const reqs = sum((r) => r.requests);
  writeFileSync(a.json, JSON.stringify({
    estimator: "minimum_state", split: a.split, n: results.length, ok: okN, exactPct: (okN / results.length) * 100,
    ghostItemsPerUtt: sum((r) => r.ghosts.filter((g) => lastMentionEnd(r.c.utterance, g.id) < 0).length) / results.length,
    finalExtraPerUtt: sum((r) => [...r.final.keys()].filter((id) => !r.c.expected.some((e) => e.id === id)).length) / results.length,
    midMismatchPerUtt: sum((r) => r.ghosts.length) / results.length, requests: reqs, tokensPerReq: sum((r) => r.tokens) / Math.max(1, reqs), latP50: pct(lats, 50), latP90: pct(lats, 90),
    costPerReq: sum((r) => r.cost) / Math.max(1, reqs), cost: sum((r) => r.cost), live: sum((r) => r.liveCost),
    cases: results.map((r) => ({ id: r.c.id, category: r.c.category, utterance: r.c.utterance, ok: r.ok, expected: r.c.expected, got: [...r.final].map(([id, qty]) => ({ id, qty })), wrong: r.wrong })),
  }));
}
