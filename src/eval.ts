// Eval: grow each utterance a few words at a time through the same pipeline as production (send control -> estimate -> display stabiliser).
// Time is a virtual clock. Speaking speed is MS_PER_CHAR; request latency is the measured value (the first measurement when cached).
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { CONFIG } from "./config.ts";
import { MENU } from "./menu.ts";
import { costUSD, estimate as estimateNaive } from "./naive.ts";
import { estimateQuestionsDecomp } from "./questions_decomp.ts";
import { envFromProcess } from "./jev.ts";
import { loadDotenv } from "./env.ts";
import { loadCases, lastMentionEnd, pct, fmt, type Case } from "./eval-common.ts";
import { RequestScheduler, Stabilizer } from "../public/pipeline.js";

loadDotenv();
const { values: a } = parseArgs({
  options: {
    mock: { type: "boolean" }, openrouter: { type: "boolean" }, direct: { type: "boolean" },
    model: { type: "string" }, "base-url": { type: "string" },
    words: { type: "string", default: "2" }, "ms-per-char": { type: "string", default: "70" },
    "no-cache": { type: "boolean" }, only: { type: "string" }, concurrency: { type: "string", default: "3" },
    verbose: { type: "boolean", short: "v" }, split: { type: "string", default: "all" }, estimator: { type: "string", default: "naive" }, json: { type: "string" },
  },
});
const estimate = a.estimator === "questions_decomp" ? estimateQuestionsDecomp : estimateNaive;
const env = envFromProcess({
  ...(a.mock ? { mock: true } : {}),
  ...(a.openrouter ? { baseURL: "https://openrouter.ai/api" } : {}),
  ...(a.direct ? { baseURL: undefined } : {}),
  ...(a["base-url"] ? { baseURL: a["base-url"] } : {}),
  ...(a.model ? { model: a.model } : {}),
});
const MS_PER_CHAR = Number(a["ms-per-char"]);
const WORDS = Number(a.words);

/** The utterance growing a few words at a time, with virtual timestamps */
function makeSteps(u: string) {
  const words = u.match(/\S+\s*/g) ?? [];
  const steps: { t: number; text: string; len: number }[] = [];
  let text = "", t = 600; // short wait before speech starts
  for (let i = 0; i < words.length; i += WORDS) {
    const chunk = words.slice(i, i + WORDS).join("");
    text += chunk; t += chunk.length * MS_PER_CHAR;
    steps.push({ t, text, len: text.length });
  }
  return steps;
}

interface CaseResult {
  c: Case; finalList: Map<string, number>; ok: boolean; ghosts: string[]; ghostEvents: { id: string; t: number; text: string }[];
  lags: { id: string; ms: number; words: number }[]; unshown: string[]; latencies: number[]; tokens: number; cost: number; requests: number;
  wrong: string[];
}

async function runCase(c: Case): Promise<CaseResult> {
  const steps = makeSteps(c.utterance);
  const sched = new RequestScheduler(CONFIG), stab = new Stabilizer(CONFIG);
  const arrivals: { t: number; seq: number; res: Awaited<ReturnType<typeof estimate>>; text: string }[] = [];
  const snaps: { t: number; list: Map<string, number>; text: string }[] = [];
  const latencies: number[] = [];
  let tokens = 0, cost = 0, requests = 0, k = 0, now = 0, settle = 0;
  const lastT = steps[steps.length - 1].t;

  const pollAt = async (t: number) => {
    for (;;) {
      const r = sched.poll(t);
      if (!r) return;
      const res = await estimate(r.text, env, { cache: !a["no-cache"] });
      requests++; tokens += res.usage.input_tokens; cost += costUSD(res.usage); if (!res.cached) liveCost += costUSD(res.usage); latencies.push(res.latencyMs);
      arrivals.push({ t: t + res.latencyMs, seq: r.seq, res, text: r.text });
    }
  };
  for (;;) {
    const nextStep = k < steps.length ? steps[k].t : Infinity;
    const nextArr = arrivals.length ? Math.min(...arrivals.map((x) => x.t)) : Infinity;
    const wake = sched.nextWake() ?? Infinity;
    let t = Math.min(nextStep, nextArr, wake);
    if (t === Infinity) {
      // completely still. If something is waiting to be confirmed, resend the same state (the production settle)
      if (stab.hasPending && settle < 3) { settle++; t = Math.max(now, lastT + CONFIG.SETTLE_MS * settle); now = t; sched.offerForce(steps[steps.length - 1].text); await pollAt(now); continue; }
      break;
    }
    now = t;
    while (k < steps.length && steps[k].t <= now) { sched.offer(steps[k].text); k++; }
    for (const arr of arrivals.filter((x) => x.t <= now).sort((x, y) => x.t - y.t)) {
      arrivals.splice(arrivals.indexOf(arr), 1);
      if (!sched.complete(arr.seq)) continue; // drop stale responses
      stab.apply(arr.res.items);
      snaps.push({ t: arr.t, list: new Map(stab.list().map((d) => [d.id, d.qty])), text: arr.text });
    }
    await pollAt(now);
  }

  const finalList = snaps.length ? snaps[snaps.length - 1].list : new Map<string, number>();
  const exp = new Map(c.expected.map((e) => [e.id, e.qty]));
  const wrong: string[] = [];
  for (const [id, q] of exp) if (finalList.get(id) !== q) wrong.push(`${id}: expected ${q} got ${finalList.get(id) ?? "none"}`);
  for (const [id, q] of finalList) if (!exp.has(id)) wrong.push(`${id}: extra (x${q})`);
  const ghostEvents: CaseResult["ghostEvents"] = [], ghostSet = new Set<string>();
  for (const s of snaps) for (const id of s.list.keys()) if (!exp.has(id) && !ghostSet.has(id)) { ghostSet.add(id); ghostEvents.push({ id, t: s.t, text: s.text }); }
  const lags: CaseResult["lags"] = [], unshown: string[] = [];
  for (const [id] of exp) {
    const end = lastMentionEnd(c.utterance, id);
    const shownSnap = snaps.find((s) => s.list.has(id) && exp.get(id) === s.list.get(id));
    if (!shownSnap) { unshown.push(id); continue; }
    if (end < 0) continue; // not in the aliases (ASR variation), so the lag cannot be measured
    const si = steps.findIndex((s) => s.len >= end);
    const tm = steps[si].t;
    const shownStep = steps.findIndex((s) => s.t >= shownSnap.t);
    lags.push({ id, ms: Math.max(0, shownSnap.t - tm), words: Math.max(0, (shownStep < 0 ? steps.length : shownStep) - si) * WORDS });
  }
  return { c, finalList, ok: wrong.length === 0, ghosts: [...ghostSet], ghostEvents, lags, unshown, latencies, tokens, cost, requests, wrong };
}


const cases = loadCases(a.only, a.split as any);
console.log(env.mock ? "*** MOCK mode: wiring check with a fake Jev. The numbers say nothing about accuracy ***" : `model=${env.model} base=${env.baseURL ?? "https://api.typesafe.ai"}`);
console.log(`cases=${cases.length} items=${MENU.length} step=${WORDS} words speed=${MS_PER_CHAR}ms/char cache=${a["no-cache"] ? "off" : "on"}\n`);

let liveCost = 0;
const results: CaseResult[] = new Array(cases.length);
let next = 0;
await Promise.all(Array.from({ length: Number(a.concurrency) }, async () => {
  while (next < cases.length) { const i = next++; results[i] = await runCase(cases[i]); if (a.verbose) console.log(`${results[i].ok ? "OK  " : "FAIL"} ${cases[i].id}`); }
}));

const okN = results.filter((r) => r.ok).length;
const ghostAvg = results.reduce((s, r) => s + r.ghosts.length, 0) / results.length;
const allLags = results.flatMap((r) => r.lags);
const allLat = results.flatMap((r) => r.latencies);
const costAvg = results.reduce((s, r) => s + r.cost, 0) / results.length;
const tokAvg = results.reduce((s, r) => s + r.tokens, 0) / results.length;
const mark = (ok: boolean) => (ok ? "PASS" : "MISS");

console.log("== accuracy by category ==");
for (const cat of [...new Set(cases.map((c) => c.category))]) {
  const rs = results.filter((r) => r.c.category === cat);
  console.log(`  ${cat.padEnd(12)} ${rs.filter((r) => r.ok).length}/${rs.length}`);
}
console.log("\n== metrics ==");
console.log(`final exact         ${fmt((okN / results.length) * 100, 1)}% (${okN}/${results.length})  target>=90%  ${mark(okN / results.length >= 0.9)}`);
console.log(`ghost orders/utt    ${fmt(ghostAvg, 2)}  target<=0.2  ${mark(ghostAvg <= 0.2)}`);
console.log(`display lag median  ${fmt(pct(allLags.map((l) => l.ms), 50))}ms / ${fmt(pct(allLags.map((l) => l.words), 50))} words  target<=500ms  ${mark(pct(allLags.map((l) => l.ms), 50) <= 500)}  (n=${allLags.length})`);
console.log(`request latency p50/p95  ${fmt(pct(allLat, 50))}ms / ${fmt(pct(allLat, 95))}ms  targetp50<=300ms  ${mark(pct(allLat, 50) <= 300)}  (n=${allLat.length}${env.mock ? ", mock latency" : ""})`);
console.log(`per order           ${fmt(tokAvg)} input tokens, $${costAvg.toFixed(5)} (avg requests ${fmt(results.reduce((s, r) => s + r.requests, 0) / results.length, 1)})`);

const fails = results.filter((r) => !r.ok);
if (fails.length) {
  console.log("\n== failures ==");
  for (const r of fails) {
    console.log(`- [${r.c.id}] ${r.c.utterance}`);
    for (const w of r.wrong) console.log(`    ${w}`);
  }
}
const ghosty = results.filter((r) => r.ghostEvents.length);
if (ghosty.length) {
  console.log("\n== ghosts (items shown on the way that are not expected) ==");
  for (const r of ghosty) for (const g of r.ghostEvents) console.log(`- [${r.c.id}] ${g.id} shown at t=${Math.round(g.t)}ms (mid-utterance: "${g.text}")`);
}
const unsh = results.filter((r) => r.unshown.length);
if (unsh.length) {
  console.log("\n== expected items never shown (with the right quantity) ==");
  for (const r of unsh) console.log(`- [${r.c.id}] ${r.unshown.join(", ")}`);
}

if (a.json) {
  const sum = (f: (r: CaseResult) => number) => results.reduce((x, r) => x + f(r), 0);
  const reqs = sum((r) => r.requests), lat = results.flatMap((r) => r.latencies);
  writeFileSync(a.json, JSON.stringify({
    estimator: a.estimator, split: a.split, n: results.length, ok: okN, exactPct: (okN / results.length) * 100,
    ghostItemsPerUtt: sum((r) => r.ghostEvents.filter((g) => lastMentionEnd(r.c.utterance, g.id) < 0).length) / results.length,
    finalExtraPerUtt: sum((r) => [...r.finalList.keys()].filter((id) => !r.c.expected.some((e) => e.id === id)).length) / results.length,
    midMismatchPerUtt: ghostAvg, requests: reqs, tokensPerReq: sum((r) => r.tokens) / Math.max(1, reqs), latP50: pct(lat, 50), latP90: pct(lat, 90),
    costPerReq: sum((r) => r.cost) / Math.max(1, reqs), cost: sum((r) => r.cost), live: liveCost,
    cases: results.map((r) => ({ id: r.c.id, category: r.c.category, utterance: r.c.utterance, ok: r.ok, expected: r.c.expected, got: [...r.finalList].map(([id, qty]) => ({ id, qty })), wrong: r.wrong })),
  }));
}
