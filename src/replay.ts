// Shared replay of one case through the client-side engine (LeanStateEngine + a Jev estimator) on a virtual clock.
// Used by src/eval-typed.ts and scripts/eval-recorded.ts so there is only one simulator.
import { CONFIG } from "./config.ts";
import { costUSD } from "./naive.ts";
import { estimateLeanState } from "./lean_state.ts";
import { estimateQuestionsLeanState } from "./questions_lean_state.ts";
import { LeanStateEngine } from "../public/lean_state.js";
import type { JevEnv } from "./jev.ts";
import type { Case } from "./eval-common.ts";
import { makeUnits } from "./minimum_state-sim.ts";
import { SonioxState } from "../public/soniox.js";

/** One commit made by an engine. `ans` is the estimator's answer; its shape differs per estimator. */
export interface EngineEvent { t: number; text: string; cart: Map<string, number>; finalAt: number; viaSpec: boolean; ans: any; info?: any; early?: boolean; rollback?: boolean; unfinished?: boolean }
/** What the replay needs from the engine. */
export interface SegmentEngine {
  readonly cart: Map<string, number>; provisional: Map<string, number> | null; events: EngineEvent[];
  speculate?: boolean; whole?: boolean;
  addSegment(text: string, now: number): void; onInterim(text: string, now: number): void;
  onResponse(id: number, ans: any, now: number): void; onError(id: number, now: number): void;
  tick(now: number): void; nextWake(): number | null;
}

export interface ReplayOpts {
  env: JevEnv; C: Record<string, any>; cache: boolean;
  /** ask for changes and do the sums in code (src/questions_lean_state.ts) instead of asking for per-item totals (src/lean_state.ts) */
  changes?: boolean;
  /** segmentation for text-only cases: a | b | c (see eval-typed) */
  segment: (u: string, id: string) => string[];
  msPerChar: number; pauseMs: number; finalDelay?: number;
  noSpec?: boolean; noProv?: boolean;
  /** shared spend counter: live = USD of cache misses so far; the replay throws when it passes cap */
  spend: { live: number; cap?: number; calls?: number };
}
export interface Snap { t: number; cart: Map<string, number>; committed: Map<string, number> }

export async function replay(c: Case, o: ReplayOpts) {
  const { C } = o;
  const segs = c.msgs ? [] : c.events ? c.events.filter((e) => e.kind === "final").map((e) => e.text) : o.segment(c.utterance, c.id);
  const units = makeUnits(c.utterance, o.msPerChar, o.pauseMs);
  // static events: interim (per word) and final (segment end + ASR finalisation delay)
  type Ev = { t: number; kind: "interim" | "final" | "msg"; text: string; msg?: NonNullable<Case["msgs"]>[number] };
  const evs: Ev[] = []; let off = 0;
  if (c.events) evs.push(...c.events); // explicit interim/final sequence (data/interim_cases.json)
  if (c.msgs) for (const m of c.msgs) evs.push({ t: m.t, kind: "msg", text: "", msg: m }); // timed Soniox message stream
  const sstate = new SonioxState();
  for (const s of c.events || c.msgs ? [] : segs) {
    const start = off; off += s.length;
    for (const u of units) // one interim update per recognised word (English ASR grows word by word)
      if (u.end > start && u.end <= off) evs.push({ t: u.t + C.ASR_INTERIM_DELAY_MS, kind: "interim", text: c.utterance.slice(start, u.end) });
    const u = units.find((u) => u.end >= off) ?? units[units.length - 1];
    evs.push({ t: u.t + (o.finalDelay ?? CONFIG.ASR_FINAL_DELAY_MS), kind: "final", text: s });
  }
  evs.sort((x, y) => x.t - y.t || (x.kind === "interim" ? -1 : 1));
  const sent: any[] = [];
  const eng = new LeanStateEngine(C, (r: any) => sent.push(r)) as unknown as SegmentEngine;
  if (process.env.LEAN_STATE_WHOLE === "1") { eng.whole = true; o = { ...o, noSpec: true }; }
  eng.speculate = !o.noSpec;
  let now = 0, k = 0, requests = 0, specReqs = 0, cost = 0, tokens = 0, live = 0;
  const candSet = new Set<string>(); const lats: number[] = []; const arrs: { t: number; id: number; ans: any }[] = [];
  const snaps: Snap[] = [];
  const showProv = !o.noProv;
  const drain = async () => {
    while (sent.length) {
      const r = sent.shift(); requests++; if (r.spec) specReqs++;
      const est = o.changes ? await estimateQuestionsLeanState(r.cart, r.text, o.env, { cache: o.cache, earlier: process.env.QUESTIONS_LEAN_STATE_HISTORY === "1" ? r.history : "" }) : await estimateLeanState(r.cart, r.text, o.env, { cache: o.cache, before: r.processed });
      if (!est.cached) o.spend.calls = (o.spend.calls ?? 0) + 1;
      for (const id of est.candidates) candSet.add(id);
      cost += costUSD(est.usage); if (!est.cached) { live += costUSD(est.usage); o.spend.live += costUSD(est.usage); } tokens += est.usage.input_tokens; lats.push(est.latencyMs);
      if (o.spend.cap != null && o.spend.live > o.spend.cap) throw new Error(`spend cap $${o.spend.cap} reached`);
      arrs.push({ t: now + est.latencyMs, id: r.id, ans: est.ans });
    }
  };
  const snap = () => snaps.push({ t: now, cart: new Map((showProv ? eng.provisional : null) ?? eng.cart), committed: new Map(eng.cart) });
  for (let g = 0; g < 40000 && (k < evs.length || arrs.length || eng.nextWake() != null); g++) {
    const nf = k < evs.length ? evs[k].t : Infinity;
    const wk = eng.nextWake() ?? Infinity;
    let ai = -1; for (let i = 0; i < arrs.length; i++) if (ai < 0 || arrs[i].t < arrs[ai].t) ai = i;
    const na = ai >= 0 ? arrs[ai].t : Infinity;
    now = Math.max(now, Math.min(nf, na, wk));
    if (wk <= nf && wk <= na) eng.tick(now);
    else if (na <= nf) { const x = arrs.splice(ai, 1)[0]; eng.onResponse(x.id, x.ans, now); }
    else {
      const e = evs[k++];
      if (e.kind === "msg") { // same handling as the browser's onSonioxMessage
        const m = e.msg!, r = sstate.feed({ tokens: m.tokens }, m.audioMs);
        for (const seg of r.segments) eng.addSegment(seg.text, now);
        if (sstate.segmentText) eng.onInterim(sstate.segmentText, now);
      } else if (e.kind === "interim") eng.onInterim(e.text, now); else eng.addSegment(e.text, now);
    }
    eng.tick(now); snap(); await drain();
  }
  return { segs, units, eng, snaps, requests, specReqs, cost, tokens, live, lats, candSet };
}
