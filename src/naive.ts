import { choice, noul, type Questions } from "@typesafe-ai/sdk";
import { CONFIG } from "./config.ts";
import { MENU, firstMention, PACK_SIZE_RULE, type MenuItem } from "./menu.ts";
import { runSystemOne, usageOf, type JevEnv, type JevResult } from "./jev.ts";
import type { ItemJudgment } from "../public/pipeline.js";

/** Full estimator: every request re-estimates the whole order from the whole utterance (state, not a diff). */
export function buildState(transcript: string): string {
  return `Customer said: "${transcript}"`;
}

export const aliasText = (m: MenuItem) => (m.aliases.length ? ` (also called: ${m.aliases.slice(0, 6).join(", ")})` : "");

/** Interpretation rules for restatements, corrections, additions and swaps (attached to every quantity question). */
export const QTY_RULES =
  "Rules: " +
  "(1) If the customer restates or corrects the quantity of an item (\"two... no, three\", \"actually make it three\"), use only the last quantity; never add them together. " +
  "(2) Only an explicit addition (\"another one\", \"one more\", \"also add one\") adds to the earlier quantity. " +
  "(3) \"Change A to B\" / \"actually B instead\" removes one A and adds one B. " +
  "(4) A number belongs to the item it is next to; a number said after a correction cue (\"sorry\", \"no wait\") belongs to the item named after it. " +
  "(5) \"remove X\", \"no X\", \"scratch that\", \"never mind the X\" means 0. " +
  "(6) Sizes are separate items: Small / Medium / Large. An item named without a size is Medium; \"make that a large\" swaps the previous item to its Large version. " +
  "(7) \"a\" / \"an\" = 1, \"a couple\" = 2. " +
  PACK_SIZE_RULE;

export function buildQuestions(menu: MenuItem[] = MENU): Questions {
  const qs: Questions = {};
  for (const m of menu) {
    const criteria: Record<string, string> = {
      "0": `Not ordered, or cancelled (${m.name})`,
    };
    for (let n = 1; n <= CONFIG.MAX_QTY; n++) {
      criteria[String(n)] = `${n} x ${m.name}. Also called: ${m.aliases.slice(0, 6).join(", ")}`;
    }
    qs[`qty_${m.id}`] = choice(
      `Taking the whole utterance into account, how many ${m.name} does the customer finally want? ${QTY_RULES}`,
      criteria,
    );
    qs[`men_${m.id}`] = noul(`The customer mentions ${m.name}${aliasText(m)} as something to order`);
  }
  return qs;
}

export interface ItemDetail extends ItemJudgment {
  /** Probability per quantity choice (for debugging: only 0 and the chosen value) */
  p0: number;
}
export interface EstimateResult {
  items: ItemDetail[];
  usage: { input_tokens: number; cost?: number };
  latencyMs: number;
  cached: boolean;
  model: string;
  mock: boolean;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function judgeAnswers(transcript: string, res: JevResult, menu: MenuItem[] = MENU): ItemDetail[] {
  return menu.map((m) => {
    const q = res.answers[`qty_${m.id}`];
    const n = res.answers[`men_${m.id}`];
    const men = n?.noul ?? 0;
    // take the most probable non-zero quantity (by design, if the choice is 0 the item is not ordered, even when the best non-zero value is above the threshold)
    const sel = Number(q?.choice ?? 0);
    const qtyProb = q?.probabilities?.[String(sel)] ?? 0;
    const positive = men >= CONFIG.MEN_MIN && sel !== 0 && qtyProb >= CONFIG.QTY_MIN_PROB;
    return {
      id: m.id, name: m.name, men: r3(men), qty: sel, qtyProb: r3(qtyProb),
      p0: r3(q?.probabilities?.["0"] ?? 0),
      first: firstMention(transcript, m), positive,
    };
  });
}

export async function estimate(
  transcript: string,
  env: JevEnv,
  opts: { cache?: boolean } = {},
): Promise<EstimateResult> {
  const res = await runSystemOne(buildState(transcript), buildQuestions(), env, opts);
  return {
    items: judgeAnswers(transcript, res),
    usage: usageOf(res),
    latencyMs: res.latencyMs,
    cached: res.cached,
    model: res.model,
    mock: env.mock,
  };
}

/** USD. OpenRouter's usage.cost if present, otherwise input tokens x unit price. */
export function costUSD(u: { input_tokens: number; cost?: number }): number {
  return u.cost ?? (u.input_tokens * CONFIG.PRICE_PER_M_INPUT_USD) / 1e6;
}
