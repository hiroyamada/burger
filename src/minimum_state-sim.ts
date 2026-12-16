// Simulator for minimum_state: feed words at speaking speed and drive the shared engine (public/minimum_state.js) on a virtual clock.
import { CONFIG } from "./config.ts";
import { costUSD } from "./naive.ts";
import { estimateOp, estimateOpB } from "./minimum_state.ts";
import type { JevEnv } from "./jev.ts";
import { lastMentionEnd, type Case } from "./eval-common.ts";
import { MinimumStateEngine, MinimumStateEngineB, MinimumStateEngineC } from "../public/minimum_state.js";
import { segmentWords } from "../public/words.js";

export type Variant = "A" | "B" | "C";
export interface SimOpts {
  variant: Variant; replace: boolean; env: JevEnv; cache: boolean;
  msPerChar: number; pauseMs: number; tau: number; tauSilence: number; maxN: number;
  thr?: number; thrSil?: number; drop?: { lo: number; delta: number } | null;
}

/** Speech units, one per word (including the punctuation/space right after it). A pause is inserted after punctuation, spaces and ellipses. */
export function makeUnits(u: string, msPerChar: number, pauseMs: number) {
  const units: { t: number; text: string; end: number }[] = [];
  let t = 600, len = 0, cur = "";
  const flush = () => {
    if (!cur) return;
    len += cur.length; t += cur.length * msPerChar;
    units.push({ t, text: cur, end: len });
    if (/[,.;!?\u2026]\s*$/.test(cur)) t += pauseMs;
    cur = "";
  };
  for (const s of segmentWords(u)) { if (s.wordLike) flush(); cur += s.text; }
  flush();
  return units;
}

export interface ReqLog { id: number; start: number; end: number; text: string; kind: string; sentAt: number; arrivedAt: number | null; complete: number | null; res: any; cached: boolean; consumed: boolean; applied: boolean }
export interface SimRes {
  c: Case; ok: boolean; final: Map<string, number>; wrong: string[]; requests: number; ops: number; cost: number; liveCost: number; tokens: number;
  latencies: number[]; ghosts: { id: string; qty: number; t: number; text: string }[]; lags: number[]; unshown: string[]; trace: string[]; reqLog: ReqLog[];
}

export async function simulate(c: Case, o: SimOpts): Promise<SimRes> {
  const units = makeUnits(c.utterance, o.msPerChar, o.pauseMs);
  const outbox: any[] = [];
  const send = (r: any) => outbox.push(r);
  const cfg = { ...CONFIG, ...(o.thr != null ? { MINIMUM_STATE_COMPLETE_MIN: o.thr } : {}), ...(o.thrSil != null ? { MINIMUM_STATE_COMPLETE_MIN_SILENCE: o.thrSil } : {}) };
  const eng = o.variant === "C" ? new MinimumStateEngineC(cfg, send, o.maxN, o.drop ?? null)
    : o.variant === "B" ? new MinimumStateEngineB(cfg, send, { tau: o.tau, tauSilence: o.tauSilence })
    : new MinimumStateEngine(cfg, send);
  const arrivals: { t: number; id: number; res?: any; err?: { status?: number; retryAfterMs?: number }; est?: any }[] = [];
  const arrivedAt = new Map<number, number>(), estOf = new Map<number, any>();
  let now = 0, k = 0, text = "", requests = 0, cost = 0, liveCost = 0, tokens = 0;
  const latencies: number[] = [];
  const drain = async () => {
    while (outbox.length) {
      const r = outbox.shift();
      requests++;
      try {
        const est: any = o.variant === "B"
          ? await estimateOpB(r.text, o.env, { replace: o.replace, cache: o.cache })
          : await estimateOp(r.text, o.env, { replace: o.replace, cache: o.cache });
        const cst = costUSD(est.usage);
        cost += cst; if (!est.cached) liveCost += cst; tokens += est.usage.input_tokens; latencies.push(est.latencyMs);
        const res = o.variant === "B"
          ? { mkind: est.mkind, marker: est.marker, mp: est.mp, op: est.op, item: est.item, qty: est.qty, from: est.from }
          : { complete: est.complete, op: est.op, item: est.item, qty: est.qty, from: est.from };
        arrivals.push({ t: now + est.latencyMs, id: r.id, res, est });
      } catch (e: any) {
        arrivals.push({ t: now + 500, id: r.id, err: { status: e?.status, retryAfterMs: e?.retryAfterMs } });
      }
    }
  };
  for (let guard = 0; guard < 8000; guard++) {
    const nextUnit = k < units.length ? units[k].t : Infinity;
    const nextArr = arrivals.length ? Math.min(...arrivals.map((x) => x.t)) : Infinity;
    const wake = eng.nextWake() ?? Infinity;
    const t = Math.max(now, Math.min(nextUnit, nextArr, wake));
    if (t === Infinity) break;
    now = t;
    if (nextUnit <= now) { text += units[k++].text; eng.setText(text, now); }
    for (const x of arrivals.filter((x) => x.t <= now).sort((p, q) => p.t - q.t)) {
      arrivals.splice(arrivals.indexOf(x), 1);
      arrivedAt.set(x.id, x.t); if (x.est) estOf.set(x.id, x.est);
      if (x.res) eng.onResponse(x.id, x.res, now); else eng.onError(x.id, x.err!, now);
    }
    eng.tick(now);
    await drain();
  }
  const exp = new Map(c.expected.map((e) => [e.id, e.qty]));
  const final = new Map<string, number>(eng.cart);
  const wrong: string[] = [];
  for (const [id, q] of exp) if (final.get(id) !== q) wrong.push(`${id}: expected ${q} got ${final.get(id) ?? "none"}`);
  for (const [id, q] of final) if (!exp.has(id)) wrong.push(`${id}: extra (x${q})`);
  const ghosts: SimRes["ghosts"] = [], seen = new Set<string>();
  for (const ev of eng.events) for (const [id, q] of ev.cart) {
    if (exp.get(id) !== q && !seen.has(id)) { seen.add(id); ghosts.push({ id, qty: q, t: ev.t, text: ev.req.text }); }
  }
  const lags: number[] = [], unshown: string[] = [];
  for (const [id, q] of exp) {
    let lastBad = -1;
    eng.events.forEach((ev, i) => { if (ev.cart.get(id) !== q) lastBad = i; });
    const ev = eng.events[lastBad + 1];
    if (final.get(id) !== q || !ev) { unshown.push(id); continue; }
    const end = lastMentionEnd(c.utterance, id);
    if (end < 0) continue;
    const u = units.find((u) => u.end >= end)!;
    lags.push(Math.max(0, ev.t - u.t));
  }
  const trace = eng.events.map((ev) => {
    const r = ev.result, cut = text.slice(ev.req.start, ev.commitTo);
    const sc = r.complete != null ? `complete=${r.complete.toFixed(2)}` : `${r.mkind}${r.marker || ""} p=${(r.mp ?? 0).toFixed(2)}`;
    return `  t=${Math.round(ev.t)} [${ev.req.kind}] cut "${cut}" -> ${ev.discarded ? "dropped" : `${r.op} item=${r.item} qty=${r.qty}${r.from ? ` from=${r.from}` : ""} (${sc})`}  cart=${JSON.stringify(Object.fromEntries(ev.cart))}`;
  });
  const appliedReqs = new Set(eng.events.map((e) => e.req.id));
  const reqLog: ReqLog[] = eng.reqs.map((r: any) => ({ id: r.id, start: r.start, end: r.end, text: r.text, kind: r.kind, sentAt: r.sentAt, arrivedAt: arrivedAt.get(r.id) ?? null,
    complete: r.result?.complete ?? null, res: r.result, cached: !!estOf.get(r.id)?.cached, consumed: r.consumed, applied: appliedReqs.has(r.id) }));
  return { c, ok: wrong.length === 0, final, wrong, requests, ops: eng.events.filter((e: any) => e.applied).length, cost, liveCost, tokens, latencies, ghosts, lags, unshown, trace, reqLog };
}
