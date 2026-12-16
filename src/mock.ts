// MOCK: a fake Jev for wiring checks only (alias matching + naive number words). Not usable for accuracy numbers.
import type { Questions } from "@typesafe-ai/sdk";
import { MENU } from "./menu.ts";

const WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, couple: 2 };
const clean = (s: string) => ` ${s.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;

interface Mention { id: string; start: number; end: number }
function mentions(text: string): { t: string; ms: Mention[] } {
  const t = clean(text), cands: { id: string; key: string }[] = [];
  for (const m of MENU) for (const a of [m.name, ...m.aliases]) { const k = clean(a); if (k.trim()) cands.push({ id: m.id, key: k }); }
  cands.sort((a, b) => b.key.length - a.key.length);
  const used = new Array<boolean>(t.length).fill(false), ms: Mention[] = [];
  for (const c of cands) {
    for (const key of [c.key, c.key.replace(/ $/, "s ")]) {
      let from = 0;
      for (;;) {
        const i = t.indexOf(key, from); if (i < 0) break; from = i + 1;
        const e = i + key.length;
        if (used.slice(i, e).some(Boolean)) continue;
        for (let k = i; k < e; k++) used[k] = true;
        ms.push({ id: c.id, start: i, end: e });
      }
    }
  }
  return { t, ms: ms.sort((a, b) => a.start - b.start) };
}
const numBefore = (t: string, pos: number): number | null => {
  const w = t.slice(0, pos).trim().split(" ").slice(-3).reverse();
  for (const x of w) { if (/^\d+$/.test(x)) return Number(x); if (x in WORDS) return WORDS[x]!; }
  return null;
};
const CANCEL = /\b(remove|cancel|scratch that|never mind|nevermind|forget|drop)\b/;
const CORRECT = /\b(actually|no wait|wait no|i meant|make that|make it|sorry)\b/;

/** Final quantities per item (naive / questions_decomp mock). */
export function mockEstimate(text: string): Map<string, { qty: number; men: number }> {
  const { t, ms } = mentions(text), out = new Map<string, { qty: number; men: number }>();
  for (const m of ms) {
    const n = numBefore(t, m.start) ?? 1, cur = out.get(m.id)?.qty ?? 0;
    const before = t.slice(Math.max(0, m.start - 25), m.start);
    if (CANCEL.test(before)) out.set(m.id, { qty: 0, men: 0.9 });
    else out.set(m.id, { qty: /\b(another|one more|also)\b/.test(before) ? cur + n : CORRECT.test(before) ? n : Math.max(cur, 0) + (cur ? 0 : n), men: 0.95 });
  }
  return out;
}

const mk = (crit: Record<string, string>, pick: string) => {
  const keys = Object.keys(crit), probs: Record<string, number> = {};
  for (const k of keys) probs[k] = k === pick ? 0.9 : 0.1 / Math.max(1, keys.length - 1);
  return { type: "choice", choice: keys.includes(pick) ? pick : keys[0], confidence: 0.9, probabilities: probs };
};

function mockMinimumState(text: string, questions: Questions) {
  const { t, ms } = mentions(text), ids = ms.map((m) => m.id);
  const cancel = CANCEL.test(t), swap = /\b(change|instead|switch)\b/.test(t) && ids.length >= 2;
  let op = "other", complete = 0.1;
  if (ids.length) { op = swap ? ("replace" in ((questions.op as any).criteria ?? {}) ? "replace" : "fix") : cancel ? "cancel" : "add"; complete = /(\bplease|s|\d|[a-z]{3,})\s*$/.test(t) && !/\b(and|a|an|the|with|plus)\s*$/.test(t) ? 0.92 : 0.4; }
  const item = swap ? ids[ids.length - 1] : ids[0], n = ms.length ? numBefore(t, ms[0]!.start) : null;
  const out: Record<string, any> = {
    complete: { type: "noul", noul: complete },
    op: mk((questions.op as any).criteria, op), item: mk((questions.item as any).criteria, item ?? "none"),
    qty: mk((questions.qty as any).criteria, n != null ? String(n) : "none"),
  };
  if (questions.from_item) out.from_item = mk((questions.from_item as any).criteria, swap ? ids[0]! : "none");
  return out;
}

const tok = (state: string, questions: Questions) => Math.round(JSON.stringify(questions).length / 3.2 + state.length / 3);

export async function mockSystemOne(state: string, questions: Questions) {
  await new Promise((r) => setTimeout(r, 30 + Math.random() * 30)); // fake latency
  const usage = { input_tokens: tok(state, questions) };
  const text = state.match(/"([\s\S]*)"/)?.[1] ?? state;
  if ("complete" in questions && "op" in questions) return { answers: mockMinimumState(text, questions), usage };
  const est = mockEstimate(text), answers: Record<string, any> = {};
  for (const [id, q] of Object.entries(questions)) {
    const [kind, ...rest] = id.split("_"), item = rest.join("_"), e = est.get(item), c = (q as any).criteria;
    if ((q as any).type === "noul") answers[id] = { type: "noul", noul: kind === "cancel" ? (e && e.qty === 0 ? 0.9 : 0.02) : e ? e.men : 0.02 };
    else if (kind === "qty" || kind === "first") answers[id] = mk(c, String(Math.min(12, e?.qty ?? 0)));
    else if (kind === "fixed") answers[id] = mk(c, "none");
    else answers[id] = mk(c, "0");
  }
  return { answers, usage };
}
