// ESTIMATOR=questions_decomp: with the whole transcript as the state, ask for each item's quantity split into first/fixed/added/swapped/cancel.
import { choice, noul, type Questions } from "@typesafe-ai/sdk";
import { CONFIG } from "./config.ts";
import { MENU, firstMention, type MenuItem } from "./menu.ts";
import { runSystemOne, usageOf, type JevEnv, type JevResult } from "./jev.ts";
import { aliasText, buildState, type EstimateResult, type ItemDetail } from "./naive.ts";

export const NONE = "none"; // fixed: not corrected
const nums = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

export function buildSubQuestions(menu: MenuItem[] = MENU): Questions {
  const qs: Questions = {};
  const N = CONFIG.MAX_QTY;
  for (const m of menu) {
    const nm = `${m.name}${aliasText(m)}`;
    const SMALL = 3;
    const mk = (zero: string, from: number, label: (n: string) => string, max: number = N) => {
      const c: Record<string, string> = {};
      if (from === 0) c["0"] = zero;
      for (const n of nums(Math.max(from, 1), max)) c[n] = label(n);
      return c;
    };
    qs[`men_${m.id}`] = noul(`The customer mentions ${nm} as something to order`);
    qs[`first_${m.id}`] = choice(
      `The quantity of ${nm} the customer first ordered. A name said with "a", "an" or no number is 1. Also count ${m.name} when it is the new side of "change A to B" or "actually B instead".`,
      { "0": `${m.name} not mentioned`, ...mk("", 1, (n) => `${n} x ${m.name}`) },
    );
    qs[`fixed_${m.id}`] = choice(
      `If the customer corrected the quantity of ${nm} with "actually", "no wait", "make that", "I meant" or similar, the corrected quantity. An addition such as "one more" is not a correction. If there was no correction, choose "Not corrected".`,
      { [NONE]: "Not corrected", ...mk("", 1, (n) => `Corrected to ${n}`) },
    );
    qs[`added_${m.id}`] = choice(
      `The quantity of ${m.name} added later, separately from the first order, with "another", "one more" or "also add". Do not include the first order or a corrected quantity. 0 if nothing was added.`,
      mk("Nothing added", 0, (n) => `Added ${n} later`, SMALL),
    );
    qs[`swapped_${m.id}`] = choice(
      `The quantity of ${m.name} on the OLD side of "change A to B", "actually B instead of A" or "make that a large" (the item being replaced). The new side is 0. 0 if nothing was swapped away.`,
      mk("Not swapped", 0, (n) => `${n} swapped for something else`, SMALL),
    );
    qs[`cancel_${m.id}`] = noul(`The customer finally cancelled all ${m.name} so none is ordered ("remove it", "never mind the ${m.name}", "scratch that"); false if only some were removed`);
  }
  return qs;
}

export interface SubAnswers {
  men: number; cancel: number;
  first: { choice: string; p: number }; fixed: { choice: string; p: number };
  added: number; swapped: number;
}
export interface SubThresholds { men: number; cancel: number; q: number }
export const subThresholds = (): SubThresholds => ({
  men: Number(process.env.QUESTIONS_DECOMP_T_MEN ?? CONFIG.QUESTIONS_DECOMP_MEN_MIN),
  cancel: Number(process.env.QUESTIONS_DECOMP_T_CANCEL ?? CONFIG.QUESTIONS_DECOMP_CANCEL_MIN),
  q: Number(process.env.QUESTIONS_DECOMP_T_Q ?? CONFIG.QUESTIONS_DECOMP_Q_MIN),
});

/** Combine one item. qty = (fixed ?? first) + added - swapped (never below 0). Whether it counts as ordered uses the probability of the question that set the base. */
export function combine(x: SubAnswers, t: SubThresholds = subThresholds()): { qty: number; prob: number; positive: boolean; base: number } {
  const hasFixed = x.fixed.choice !== NONE;
  const baseQ = hasFixed ? x.fixed : x.first;
  const base = Number(baseQ.choice) || 0;
  const qty = Math.max(0, base + x.added - x.swapped);
  const out = x.men < t.men || x.cancel >= t.cancel ? 0 : qty;
  return { qty: out, prob: baseQ.p, positive: out > 0 && baseQ.p >= t.q, base };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const pick = (a: JevResult["answers"][string] | undefined) => ({ choice: String(a?.choice ?? "0"), p: a?.probabilities?.[String(a?.choice)] ?? 0 });

export function judgeSubAnswers(transcript: string, res: JevResult, menu: MenuItem[] = MENU): (ItemDetail & { parts: any })[] {
  return menu.map((m) => {
    const g = (k: string) => res.answers[`${k}_${m.id}`];
    const inp: SubAnswers = {
      men: g("men")?.noul ?? 0, cancel: g("cancel")?.noul ?? 0,
      first: pick(g("first")), fixed: g("fixed") ? pick(g("fixed")) : { choice: NONE, p: 1 },
      added: Number(g("added")?.choice ?? 0), swapped: Number(g("swapped")?.choice ?? 0),
    };
    const c = combine(inp);
    return {
      id: m.id, name: m.name, men: r3(inp.men), qty: c.qty, qtyProb: r3(c.prob), p0: 0,
      first: firstMention(transcript, m), positive: c.positive,
      parts: { men: r3(inp.men), cancel: r3(inp.cancel), first: [inp.first.choice, r3(inp.first.p)], fixed: [inp.fixed.choice, r3(inp.fixed.p)],
        added: [String(inp.added), r3(g("added")?.probabilities?.[String(inp.added)] ?? 0)], swapped: [String(inp.swapped), r3(g("swapped")?.probabilities?.[String(inp.swapped)] ?? 0)], qty: c.qty },
    };
  });
}

export async function estimateQuestionsDecomp(transcript: string, env: JevEnv, opts: { cache?: boolean } = {}): Promise<EstimateResult> {
  const res = await runSystemOne(buildState(transcript), buildSubQuestions(), env, opts);
  return {
    items: judgeSubAnswers(transcript, res),
    usage: usageOf(res),
    latencyMs: res.latencyMs, cached: res.cached, model: res.model, mock: env.mock,
  };
}
