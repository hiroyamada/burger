// Typed-utterance eval for the segment engine (totals / changes): one send per finalised ASR segment. Segmentation: --seg a (split on punctuation) | b (the whole utterance as one) | c (hand-written; utterances without one use a)
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { CONFIG } from "./config.ts";
import { replay, type ReplayOpts } from "./replay.ts";
import { envFromProcess } from "./jev.ts";
import { loadDotenv } from "./env.ts";
import { loadCases, lastMentionEnd, pct, fmt, type Case, type Split } from "./eval-common.ts";

loadDotenv();
const { values: a } = parseArgs({ options: {
  mock: { type: "boolean" }, "no-cache": { type: "boolean" }, only: { type: "string" }, split: { type: "string", default: "dev" },
  variant: { type: "string", default: "lean_state" }, cap: { type: "string" }, seg: { type: "string", default: "a" }, json: { type: "string" }, trace: { type: "string" }, concurrency: { type: "string", default: "3" }, "skip-new": { type: "boolean" }, "no-prov": { type: "boolean" }, "final-delay": { type: "string" }, ids: { type: "string" }, "no-spec": { type: "boolean" }, "ms-per-char": { type: "string", default: "70" }, "pause-ms": { type: "string", default: "700" },
} });
if (a.variant !== "lean_state" && a.variant !== "questions_lean_state") throw new Error("unknown --variant " + a.variant);
const env = envFromProcess({ ...(a.mock ? { mock: true } : {}) });
const hand: Record<string, string[]> = JSON.parse(readFileSync("data/segments.json", "utf8"));
const C = { ...CONFIG };

export function segment(u: string, mode: string, id: string): string[] {
  if (mode === "b") return [u];
  if (mode === "c" && hand[id]) { if (hand[id].join("") !== u) throw new Error("hand segments mismatch " + id); return hand[id]; }
  return u.match(/[^,.;!?\u2026]*(?:[,.;!?\u2026]+\s*|$)/g)!.filter((s) => s.length);
}

async function run(c: Case) {
  const { segs, units, eng, snaps, requests, specReqs, cost, tokens, lats, candSet } = await replay(c, RO);
  const trace: string[] = [];
  const exp = new Map(c.expected.map((e) => [e.id, e.qty]));
  const final = new Map<string, number>(eng.cart), wrong: string[] = [];
  for (const [id, q] of exp) if (final.get(id) !== q) wrong.push(`${id}: expected ${q} got ${final.get(id) ?? "none"}`);
  for (const [id, q] of final) if (!exp.has(id)) wrong.push(`${id}: extra (x${q})`);
  const ghosts: { id: string; q: number; text: string }[] = [], seen = new Set<string>();
  const ghostItems: { id: string; q: number; text: string }[] = [], gSeen = new Set<string>();
  for (const ev of eng.events) {
    if (!ev.ans) { trace.push(`  t=${Math.round(ev.t)} ROLLBACK "${ev.text}" => ${JSON.stringify(Object.fromEntries(ev.cart))}`); continue; }
    trace.push(`  t=${Math.round(ev.t)} "${ev.text}"${ev.unfinished ? " (open)" : ""} => ${JSON.stringify(Object.fromEntries(ev.cart))}`);
    for (const [id, q] of ev.cart) if (exp.get(id) !== q && !seen.has(id)) { seen.add(id); ghosts.push({ id, q, text: ev.text }); } // midMismatch: an intermediate state differs from the final expected quantity (includes legitimate intermediate states)
    for (const [id, q] of ev.cart) if (!exp.has(id) && lastMentionEnd(c.utterance, id) < 0 && !gSeen.has(id)) { gSeen.add(id); ghostItems.push({ id, q, text: ev.text }); } // items never mentioned in the utterance
  }
  const lags: number[] = [], dlags: number[] = [];
  for (const [id, q] of exp) {
    const end = lastMentionEnd(c.utterance, id); if (final.get(id) !== q) continue;
    const t0 = c.itemEnds?.[id] ?? (end >= 0 ? units.find((u) => u.end >= end)?.t : undefined); if (t0 == null) continue; // timed sets: the real audio end of the last word of the item
    let bad = -1; eng.events.forEach((ev, i) => { if (ev.cart.get(id) !== q) bad = i; });
    const ev = eng.events[bad + 1]; if (ev) lags.push(Math.max(0, ev.t - t0));
    let sb = -1; snaps.forEach((sn, i) => { if (sn.cart.get(id) !== q) sb = i; });
    const sn = snaps[sb + 1]; if (sn) dlags.push(Math.max(0, sn.t - t0));
  }
  const f2c = eng.events.filter((ev) => ev.ans).map((ev) => ev.t - ev.finalAt);
  const finalExtra = [...final.keys()].filter((id) => !exp.has(id));
  const candMiss = [...exp.keys()].filter((id) => !candSet.has(id));
  return { c, final, candMiss, ok: !wrong.length, wrong, ghosts, ghostItems, finalExtra, requests, specReqs, cost, tokens, lats, lags, dlags, f2c, trace, segs };
}

const spend: { live: number; cap?: number } = { live: 0, ...(a.cap ? { cap: Number(a.cap) } : {}) };
const RO: ReplayOpts = { env, C, cache: !a["no-cache"], changes: a.variant === "questions_lean_state", segment: (u, id) => segment(u, a.seg!, id), msPerChar: Number(a["ms-per-char"]), pauseMs: Number(a["pause-ms"]),
  ...(a["final-delay"] ? { finalDelay: Number(a["final-delay"]) } : {}), noSpec: !!a["no-spec"], noProv: !!a["no-prov"], spend };
const cases = loadCases(a.only, a.split as Split).filter((c) => !a.ids || a.ids.split(",").includes(c.id)).filter((c) => !(a["skip-new"] && c.category.startsWith("new_")));
console.log(`[${a.variant} seg=${a.seg}] split=${a.split} cases=${cases.length} model=${env.model}`);
const res: Awaited<ReturnType<typeof run>>[] = new Array(cases.length);
let nx = 0;
await Promise.all(Array.from({ length: Number(a.concurrency) }, async () => { while (nx < cases.length) { const i = nx++; res[i] = await run(cases[i]); } }));
const sum = (f: (r: (typeof res)[number]) => number) => res.reduce((s, r) => s + f(r), 0);
const ok = res.filter((r) => r.ok).length, lags = res.flatMap((r) => r.lags), lats = res.flatMap((r) => r.lats);
console.log(`final exact         ${fmt((ok / res.length) * 100, 1)}% (${ok}/${res.length})`);
console.log(`ghostItems/utt      ${fmt(sum((r) => r.ghostItems.length) / res.length, 2)} (items never mentioned appeared in the order)  finalExtra/utt ${fmt(sum((r) => r.finalExtra.length) / res.length, 2)}  midMismatch/utt ${fmt(sum((r) => r.ghosts.length) / res.length, 2)}`);
console.log(`final->commit median ${fmt(pct(res.flatMap((r) => r.f2c), 50))}ms / end of item->commit ${fmt(pct(lags, 50))}ms / ->shown${a["no-prov"] ? "(committed only)" : "(incl. provisional)"} ${fmt(pct(res.flatMap((r) => r.dlags), 50))}ms  (n=${lags.length})  speculation=${a["no-spec"] ? "OFF" : "ON"} final delay=${a["final-delay"] ?? CONFIG.ASR_FINAL_DELAY_MS}ms`);
console.log(`request latency p50/p95  ${fmt(pct(lats, 50))}ms / ${fmt(pct(lats, 95))}ms`);
console.log(`requests/utt        ${fmt(sum((r) => r.requests) / res.length, 1)} (speculative ${fmt(sum((r) => r.specReqs) / res.length, 1)})   per order ${fmt(sum((r) => r.tokens) / res.length)} tokens, $${(sum((r) => r.cost) / res.length).toFixed(5)}  total $${sum((r) => r.cost).toFixed(4)}`);
console.log(`live spend this run (cache misses) $${spend.live.toFixed(4)}`);
console.log(`order01: ${res.filter((r) => r.c.id.startsWith("order01")).map((r) => `${r.c.id}=${r.ok ? "OK" : "NG"}`).join(" ") || "(none)"}`);
for (const r of res.filter((r) => !r.ok)) { console.log(`- [${r.c.id}] ${r.c.utterance}  |${r.segs.join("|")}|`); r.wrong.forEach((w) => console.log(`    ${w}`)); }
if (a.trace) for (const r of res.filter((r) => r.c.id.includes(a.trace!))) { console.log(`\n== trace ${r.c.id}`); r.trace.forEach((l) => console.log(l)); }

if (a.json) {
  writeFileSync(a.json, JSON.stringify({
    estimator: a.variant, split: a.split, lastWordToCommit: { p50: pct(res.flatMap((r) => r.lags), 50), p90: pct(res.flatMap((r) => r.lags), 90), n: res.flatMap((r) => r.lags).length, timed: res.some((r) => !!r.c.msgs) }, exactPct: (ok / res.length) * 100, costPerReq: sum((r) => r.cost) / Math.max(1, sum((r) => r.requests)),
    cases: res.map((r) => ({ id: r.c.id, category: r.c.category, utterance: r.c.utterance, segs: r.segs, ok: r.ok, expected: r.c.expected, got: [...r.final].map(([id, qty]) => ({ id, qty })), wrong: r.wrong })),
    n: res.length, ok, ghostsPerUtt: sum((r) => r.ghosts.length) / res.length, midMismatchPerUtt: sum((r) => r.ghosts.length) / res.length,
    ghostItemsPerUtt: sum((r) => r.ghostItems.length) / res.length, finalExtraPerUtt: sum((r) => r.finalExtra.length) / res.length,
    tokensPerReq: sum((r) => r.tokens) / Math.max(1, sum((r) => r.requests)), latP50: pct(lats, 50), latP90: pct(lats, 90),
    candidateMisses: res.flatMap((r) => r.candMiss.map((item) => ({ id: r.c.id, item }))),
    ghostItemCases: res.flatMap((r) => r.ghostItems.map((g) => ({ id: r.c.id, item: g.id, text: g.text }))), requests: sum((r) => r.requests), cost: sum((r) => r.cost), live: spend.live,
    failures: res.filter((r) => !r.ok).map((r) => ({ id: r.c.id, utterance: r.c.utterance, segs: r.segs, wrong: r.wrong })),
  }));
}
