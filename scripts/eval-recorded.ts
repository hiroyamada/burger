// Per-phrase evaluation on the real recorded sessions (data/recorded/*.json), the main reward signal.
//   node_modules/.bin/tsx scripts/eval-recorded.ts [--estimator totals|changes|totals,changes] [--split tune|holdout|all] [--cap 0.25] [--mock] [--no-cache] [--only <id part>] [--concurrency 3] [--json path]
// Default split is tune. Holdout needs an explicit `--split holdout` (or `all`); the per-case table only ever lists tune cases.
// Replays each session's timed Soniox message stream through the same client pipeline as src/eval-typed.ts (src/replay.ts).
// Checkpoints (data/recorded/checkpoints.json): one per Soniox final segment = the expected cart right after that phrase.
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { CONFIG } from "../src/config.ts";
import { envFromProcess } from "../src/jev.ts";
import { loadDotenv } from "../src/env.ts";
import { loadCases, pct, fmt, type Case } from "../src/eval-common.ts";
import { replay, type ReplayOpts } from "../src/replay.ts";
import { SonioxState } from "../public/soniox.js";

loadDotenv();
const { values: a } = parseArgs({ options: {
  estimator: { type: "string", default: "lean_state" }, split: { type: "string", default: "tune" }, cap: { type: "string", default: "0.25" }, mock: { type: "boolean" }, "no-cache": { type: "boolean" },
  only: { type: "string" }, concurrency: { type: "string", default: "3" }, json: { type: "string" },
} });
const variants = a.estimator === "all" ? ["lean_state", "questions_lean_state"] : a.estimator!.split(",");
for (const v of variants) if (v !== "lean_state" && v !== "questions_lean_state") { console.error(`unknown estimator ${v}`); process.exit(2); }
if (!["tune", "holdout", "all"].includes(a.split!)) { console.error("--split must be tune|holdout|all"); process.exit(2); }

type Cart = Map<string, number>;
interface Checkpoint { text: string; cart: { id: string; qty: number }[]; /** other carts that are also right after this phrase */ accept?: { id: string; qty: number }[][]; ambiguous?: boolean }
type RCase = Case & { accept?: { id: string; qty: number }[][]; ambiguous?: { text: string; why: string }[] };
const split: { holdout: string[]; tune: string[] } = JSON.parse(readFileSync("data/recorded/split.json", "utf8"));
const CPS: Record<string, { draft?: boolean; checkpoints: Checkpoint[] }> = JSON.parse(readFileSync("data/recorded/checkpoints.json", "utf8"));
const wantIds = new Set(a.split === "tune" ? split.tune : a.split === "holdout" ? split.holdout : [...split.tune, ...split.holdout]);
const cases = (loadCases(undefined, "recorded") as RCase[]).filter((c) => wantIds.has(c.id) && (!a.only || c.id.includes(a.only)));
const isTune = (id: string) => split.tune.includes(id);

const toMap = (l: { id: string; qty: number }[]): Cart => { const m: Cart = new Map(); for (const e of l) m.set(e.id, (m.get(e.id) ?? 0) + e.qty); return m; }; // multiset: duplicate ids are summed
const eq = (x: Cart, y: Cart) => x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
/** qty delta per item id from a to b (zero deltas dropped). */
const diff = (a: Cart, b: Cart): Cart => { const d = new Map<string, number>(); for (const k of new Set([...a.keys(), ...b.keys()])) { const x = (b.get(k) ?? 0) - (a.get(k) ?? 0); if (x) d.set(k, x); } return d; };
const show = (m: Cart) => (m.size ? [...m].map(([k, v]) => `${k}:${v}`).join(" ") : "{}");

/** Phrase timing from the recorded message stream: wall time (replay clock = msg.t) of the first word, of the last word's end, and of the final's arrival. */
function phraseTimes(c: RCase) {
  const offs = c.msgs!.map((m) => m.t - m.audioMs).sort((x, y) => x - y), off = offs[Math.floor(offs.length / 2)]; // audio clock -> replay clock
  const st = new SonioxState(), out: { startT: number; endT: number; finalT: number }[] = [];
  let first = Infinity, last = 0;
  for (const m of c.msgs!) {
    for (const t of m.tokens) if (t.is_final && t.end_ms != null && !t.text.startsWith("<")) { first = Math.min(first, t.start_ms ?? t.end_ms); last = Math.max(last, t.end_ms); }
    for (const s of st.feed({ tokens: m.tokens }, m.audioMs).segments) { void s; out.push({ startT: first + off, endT: last + off, finalT: m.t }); first = Infinity; last = 0; }
  }
  return out;
}

async function evalCase(c: RCase, ro: ReplayOpts) {
  const cps = CPS[c.id]?.checkpoints; if (!cps) throw new Error("no checkpoints for " + c.id);
  const R = await replay(c, ro), pt = phraseTimes(c);
  if (pt.length !== cps.length) throw new Error(`${c.id}: ${pt.length} phrases in the stream but ${cps.length} checkpoints`);
  const evs = R.eng.events;
  const phraseOf = (finalAt: number) => { const k = pt.findIndex((p) => finalAt <= p.finalT); return k < 0 ? pt.length - 1 : k; };
  const evPhrase = evs.map((e) => phraseOf(e.finalAt));
  const phrases = cps.map((cp, k) => {
    let got: Cart = new Map(); evs.forEach((e, i) => { if (evPhrase[i] <= k) got = e.cart; }); // committed cart once phrase k's commit (and everything before it) has settled
    const want = toMap(cp.cart);
    // TODO(flag UI): when the app can raise an ambiguity flag, credit `cp.ambiguous` phrases where a flag was raised for this phrase (and the cart is unchanged).
    return { k, text: cp.text, ambiguous: !!cp.ambiguous, ok: eq(got, want) || (cp.accept ?? []).some((x) => eq(got, toMap(x))), got, want };
  });
  // stepAcc (cascade-free): phrase k is a correct step when the estimator's change diff(P[k-1] -> P[k]) equals the expected change diff(E[k-1] -> E[k]),
  // with P = committed cart after the phrase and E[-1] = P[-1] = empty. Also correct when P[k] is an accepted cart for the phrase (E[k]; at the last phrase also the case's `accept` alternatives, as finalExact).
  const accAlt = (c.accept ?? []).map(toMap);
  const steps = phrases.map((p, k) => {
    const pPrev = k ? phrases[k - 1].got : new Map<string, number>(), ePrev = k ? phrases[k - 1].want : new Map<string, number>();
    const stepOk = eq(diff(pPrev, p.got), diff(ePrev, p.want)) || p.ok || (k === phrases.length - 1 && accAlt.some((e) => eq(e, p.got)));
    return { ...p, stepOk };
  });
  const final: Cart = new Map(R.eng.cart), exps = [c.expected, ...(c.accept ?? [])].map(toMap);
  const finalExact = exps.some((e) => eq(e, final));
  // ghosts: items shown (provisional or committed) in phrase window k that are in no checkpoint cart from phrase k-1 onwards and in no accepted final
  const allowedFrom = cps.map((_, k) => { const s = new Set<string>(); for (const e of exps) for (const id of e.keys()) s.add(id); for (let j = Math.max(0, k - 1); j < cps.length; j++) for (const e of cps[j].cart) s.add(e.id); return s; });
  const ghosts = new Map<string, { id: string; phrase: number }>();
  for (const sn of R.snaps) {
    let k = 0; for (let i = 0; i < pt.length; i++) if (sn.t >= pt[i].startT) k = i;
    for (const id of sn.cart.keys()) if (!allowedFrom[k].has(id) && !ghosts.has(id)) ghosts.set(id, { id, phrase: k + 1 });
  }
  // latency: end of the phrase's last word -> first moment the cart equals the checkpoint (only phrases that change the cart and end up correct)
  const latC: number[] = [], latS: number[] = [];
  phrases.forEach((p, k) => {
    const prev = k ? phrases[k - 1].want : new Map<string, number>();
    if (!p.ok || eq(prev, p.want)) return;
    const f = (key: "committed" | "cart") => { const sn = R.snaps.find((s) => s.t >= pt[k].startT && eq(s[key], p.want)); return sn ? Math.max(0, sn.t - pt[k].endT) : undefined; };
    const lc = f("committed"), ls = f("cart"); if (lc != null) latC.push(lc); if (ls != null) latS.push(ls);
  });
  return { id: c.id, phrases: steps, finalExact, final, expected: c.expected, ghosts: [...ghosts.values()], latC, latS, requests: R.requests, cost: R.cost, live: R.live };
}

const t0 = new Date(), spend: { live: number; cap?: number; calls?: number } = { live: 0, cap: Number(a.cap), calls: 0 };
const env = envFromProcess({ ...(a.mock ? { mock: true } : {}) });
const results: Record<string, Awaited<ReturnType<typeof evalCase>>[]> = {};
let capHit = false;
for (const v of variants) {
  const ro: ReplayOpts = { env, C: { ...CONFIG }, cache: !a["no-cache"], changes: v === "questions_lean_state", segment: (u) => [u], msPerChar: 70, pauseMs: 700, spend };
  const res: Awaited<ReturnType<typeof evalCase>>[] = new Array(cases.length); let nx = 0;
  await Promise.all(Array.from({ length: Number(a.concurrency) }, async () => {
    while (nx < cases.length && !capHit) { const i = nx++; try { res[i] = await evalCase(cases[i], ro); } catch (e: any) { if (/spend cap/.test(e.message)) capHit = true; else throw e; } }
  }));
  results[v] = res.filter(Boolean);
  if (capHit) { console.log(`STOPPED: spend cap $${a.cap} reached during ${v} (live $${spend.live.toFixed(4)}); results for ${v} are partial (${results[v].length}/${cases.length} cases)`); break; }
}

// ---- report ----
const short = (id: string) => id.replace(/^rec_2026-12-11T/, "").replace(/Z$/, "");
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const summary: Record<string, any> = {};
for (const v of variants) {
  const rs = results[v] ?? [], ph = rs.flatMap((r) => r.phrases);
  summary[v] = {
    split: a.split, cases: rs.length, phrases: ph.length, phraseHits: ph.filter((p) => p.ok).length, phraseAcc: ph.filter((p) => p.ok).length / Math.max(1, ph.length),
    stepHits: ph.filter((p) => p.stepOk).length, stepAcc: ph.filter((p) => p.stepOk).length / Math.max(1, ph.length),
    finalExact: rs.filter((r) => r.finalExact).length, ghosts: rs.reduce((s, r) => s + r.ghosts.length, 0),
    latencyCommitP50: pct(rs.flatMap((r) => r.latC), 50), latencyShownP50: pct(rs.flatMap((r) => r.latS), 50), latencyN: rs.flatMap((r) => r.latC).length,
    requests: rs.reduce((s, r) => s + r.requests, 0), costAtListPrice: rs.reduce((s, r) => s + r.cost, 0),
  };
  console.log(`\n=== ${v}  split=${a.split}${a.mock ? " (MOCK)" : ""} ===`);
  const tune = rs.filter((r) => isTune(r.id));
  if (tune.length) {
    console.log("case          phrases  steps   final  ghosts  lat(commit p50)");
    for (const r of tune) {
      const hits = r.phrases.filter((p) => p.ok).length;
      console.log(`${short(r.id).padEnd(13)} ${(hits + "/" + r.phrases.length).padEnd(8)} ${(r.phrases.filter((p) => p.stepOk).length + "/" + r.phrases.length).padEnd(7)} ${(r.finalExact ? "ok" : "NO").padEnd(6)} ${String(r.ghosts.length).padEnd(7)} ${Number.isFinite(pct(r.latC, 50)) ? fmt(pct(r.latC, 50)) + "ms" : "-"}`);
      for (const p of r.phrases) if (!p.ok) console.log(`    #${p.k + 1} "${clip(p.text, 34)}"${p.ambiguous ? " [amb]" : ""}  got ${show(p.got)}  want ${show(p.want)}`);
      if (!r.finalExact) console.log(`    FINAL got ${show(r.final)}  want ${show(toMap(r.expected))}`);
      if (r.ghosts.length) console.log(`    ghosts: ${r.ghosts.map((g) => `${g.id}@#${g.phrase}`).join(" ")}`);
    }
  }
  const s = summary[v];
  console.log(`SUMMARY ${v} [${a.split}]: phraseAcc ${(s.phraseAcc * 100).toFixed(1)}% (${s.phraseHits}/${s.phrases})  stepAcc ${(s.stepAcc * 100).toFixed(1)}% (${s.stepHits}/${s.phrases})  finalExact ${s.finalExact}/${s.cases}  ghosts ${s.ghosts} (${(s.ghosts / Math.max(1, s.cases)).toFixed(2)}/case)  latency p50 commit ${fmt(s.latencyCommitP50)}ms shown ${fmt(s.latencyShownP50)}ms (n=${s.latencyN})  sim requests ${s.requests}`);
}
console.log(`\nLive spend this run (cache misses): $${spend.live.toFixed(4)} in ${spend.calls} calls (cap $${a.cap})`);

if (!a.mock || a.json) {
  const file = a.json ?? `logs/eval/recorded-${t0.toISOString().replace(/[:.]/g, "-")}.json`;
  mkdirSync("logs/eval", { recursive: true });
  const ser = (m: Cart) => [...m].map(([id, qty]) => ({ id, qty }));
  writeFileSync(file, JSON.stringify({ at: t0.toISOString(), split: a.split, mock: !!a.mock, draftCheckpoints: true, spentLive: spend.live, liveCalls: spend.calls, capHit, summary,
    cases: Object.fromEntries(variants.map((v) => [v, (results[v] ?? []).map((r) => ({ id: r.id, tune: isTune(r.id), finalExact: r.finalExact, final: ser(r.final), ghosts: r.ghosts, latencyCommit: r.latC, latencyShown: r.latS,
      phrases: r.phrases.map((p) => ({ k: p.k + 1, text: p.text, ambiguous: p.ambiguous, ok: p.ok, stepOk: p.stepOk, got: ser(p.got), want: ser(p.want) })) }))])) }, null, 1));
  console.log(`saved ${file}`);
}
