// The "questions_lean_state" estimator. Same state and same engine as lean_state (public/lean_state.js), but the model never produces a sum:
// per candidate item it says what the new utterance does to that item (add N / set to N / remove / replaced / takes over),
// where N is the number the customer said. Code turns those answers into the new quantities.
//
// Reading order: 1. the shared state text  2. the questions  3. the arithmetic, in code  4. the call.
import { choice, type Questions } from "@typesafe-ai/sdk";
import { orderText, type MenuItem } from "./menu.ts";
import { runSystemOne, usageOf, type JevEnv } from "./jev.ts";
import { candidates, ENDING_QUESTION, endingNote, longerNamed, stem, type LeanStateEstimate } from "./lean_state.ts";
import { CONFIG } from "./config.ts";
import type { LeanStateAnswers } from "../public/lean_state.js";

/**
 * The two parts of the prompt beyond the bare core. Each is on because leaving it out measurably lowered the score on the
 * recorded sessions; QUESTIONS_LEAN_STATE_OFF=excl,notes switches them off to repeat that measurement. A third candidate,
 * showing the previously committed utterance as lean_state does, made no measurable difference and was left out.
 */
export interface ChangesParts { exclusions: boolean; endingNotes: boolean }
const partsFromEnv = (): ChangesParts => { const off = (process.env.QUESTIONS_LEAN_STATE_OFF ?? "").split(","); return { exclusions: !off.includes("excl"), endingNotes: !off.includes("notes") }; };

// ---------- 1. the state: the text every question sees ----------

/** The ordering policies. Nothing here describes arithmetic: that is done in code. */
const RULES = [
  "Sizes are separate menu items. An item named without a size is the Medium one.",
  "Repeating or confirming something that is already in the order does not change it.",
  "Only items on the menu count. Something that is not on the menu changes nothing; do not pick the nearest item.",
  "The words come from speech recognition, so punctuation can be wrong: a full stop may fall in the middle of an item name.",
  "If the utterance stops partway through an item name, or right after a number or a size, that unfinished part changes nothing yet.",
].map((r) => `- ${r}`).join("\n");

/** `earlier` is an experiment only (QUESTIONS_LEAN_STATE_HISTORY=1): everything said before the open utterance, already reflected in `cart`. */
export function buildChangesState(cart: [string, number][], text: string, parts: ChangesParts, earlier = ""): string {
  return `A customer is ordering at a drive-thru.\nRules:\n${RULES}\n${earlier.trim() ? `Said earlier (already applied to the current order): "${earlier.trim()}"\n` : ""}Current order (oldest first): ${orderText(cart)}\nNew utterance: "${text.trim()}"${parts.endingNotes ? endingNote(text) : ""}`;
}

// ---------- 2. the questions ----------

const flat = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
/** The item's name with up to four other names it goes by, those heard in the utterance first. */
function said(m: MenuItem, text: string): string {
  const t = flat(text), heard = (a: string) => (t.includes(flat(a)) ? 0 : 1);
  const names = [...m.aliases].sort((a, b) => heard(a) - heard(b)).slice(0, 4);
  return names.length ? `${m.name} (also said as: ${names.join(", ")})` : m.name;
}

const numbered = (key: string, label: (n: number) => string) => Object.fromEntries(Array.from({ length: CONFIG.MAX_QTY }, (_, i) => [`${key}_${i + 1}`, label(i + 1)]));

function changeQuestion(m: MenuItem, have: number, text: string, parts: ChangesParts) {
  const takes = "The customer changes another item in the order into this one: a swap (\"make the cola a lemonade\") or a change of size (\"make the fries large\")";
  const criteria: Record<string, string> = have
    ? {
      keep: "The new utterance does not involve this item",
      ...numbered("add", (n) => `The customer asks for ${n} more of this item`),
      ...numbered("set", (n) => `The customer states a new quantity for this item: ${n}`),
      remove: "The customer removes this item from the order",
      replaced: "The customer changes this item into a different item or a different size",
      takes,
    }
    : {
      none: "The new utterance does not order this item",
      ...numbered("add", (n) => `The customer orders ${n} of this item`),
      takes,
    };
  const others = parts.exclusions ? longerNamed(m).map((o) => o.name) : [];
  const notThese = others.length ? ` Mentions of ${others.join(", ")} are different items and do not count here.` : "";
  return choice(`What does the new utterance do to ${said(m, text)}? The current order has ${have}.${notThese}`, criteria);
}

export function buildChangesQuestions(cart: [string, number][], items: MenuItem[], text: string, parts: ChangesParts): Questions {
  const have = new Map(cart);
  const q: Questions = {};
  for (const m of items) q[`c_${m.id}`] = changeQuestion(m, have.get(m.id) ?? 0, text, parts);
  q.ending = ENDING_QUESTION;
  return q;
}

// ---------- 3. the arithmetic, in code ----------

/** One item's answer: the chosen change, its probability, the runner-up choice, and the probability of "takes". */
export type Change = { c: string; p: number; second?: string; takesP?: number };

/**
 * Turn the per-item answers into new quantities. Adding, setting and removing are per item. A replacement moves quantity:
 * every item answered "replaced" gives up all it has, and one item answered "takes" receives the sum. Quantity is never created:
 * a "takes" with nothing replaced is ignored, and so is a "replaced" with nothing to take its place (the order stays as it is,
 * because the customer's wish is unclear). When several items claim the replacement, another size of a replaced item wins
 * and takes only from its own sizes ("make that a large"); otherwise the item most likely to be the new one takes everything replaced.
 */
export function applyChanges(cart: [string, number][], answers: Record<string, Change>): LeanStateAnswers["totals"] {
  const have = new Map(cart), out: LeanStateAnswers["totals"] = {};
  for (const [id, { c, p }] of Object.entries(answers)) {
    const [kind, n] = c.split("_"), q = have.get(id) ?? 0;
    if (kind === "add") out[id] = { n: q + Number(n), p };
    else if (kind === "set") out[id] = { n: Number(n), p };
    else if (kind === "remove") out[id] = { n: 0, p };
  }
  const gaveUp = Object.keys(answers).filter((id) => answers[id]!.c === "replaced" && have.has(id));
  const others = Object.keys(answers).filter((id) => !gaveUp.includes(id));
  // The item questions are answered independently, so the receiving item does not always say "takes" (one that is already in the
  // order tends to answer "keep"). Something replaced must go somewhere: fall back to the items whose runner-up answer was "takes".
  const said = others.filter((id) => answers[id]!.c === "takes"), takers = said.length ? said : others.filter((id) => answers[id]!.second === "takes");
  if (gaveUp.length && takers.length) {
    const resizeOf = (id: string) => gaveUp.filter((r) => stem(r) === stem(id) && stem(id) !== id);
    const to = takers.sort((a, b) => Math.sign(resizeOf(b).length) - Math.sign(resizeOf(a).length) || (answers[b]!.takesP ?? 0) - (answers[a]!.takesP ?? 0))[0]!;
    const from = resizeOf(to).length ? resizeOf(to) : gaveUp; // a change of size only moves that item's other sizes
    for (const id of from) out[id] = { n: 0, p: answers[id]!.p };
    out[to] = { n: (have.get(to) ?? 0) + from.reduce((n, id) => n + have.get(id)!, 0), p: answers[to]!.p };
  }
  return out;
}

// ---------- 4. the call ----------

/** Same contract as estimateLeanState: `cart` is the committed order, `text` the whole open utterance. */
export async function estimateQuestionsLeanState(cart: [string, number][], text: string, env: JevEnv, opts: { cache?: boolean; parts?: ChangesParts; earlier?: string } = {}): Promise<LeanStateEstimate> {
  const parts = opts.parts ?? partsFromEnv(), cm = candidates(cart, text);
  const res = await runSystemOne(buildChangesState(cart, text, parts, opts.earlier), buildChangesQuestions(cart, cm.menu, text, parts), env, { cache: opts.cache });
  const pick = (k: string): Change => {
    const a = res.answers[k], c = String(a?.choice ?? ""), ranked = Object.entries(a?.probabilities ?? {}).sort((x, y) => y[1] - x[1]);
    return { c, p: a?.probabilities?.[c] ?? a?.confidence ?? 0, second: ranked.find(([k2]) => k2 !== c)?.[0], takesP: a?.probabilities?.takes ?? 0 };
  };
  const end = pick("ending");
  return {
    candidates: cm.menu.map((m) => m.id), candMode: cm.mode,
    ans: { totals: applyChanges(cart, Object.fromEntries(cm.menu.map((m) => [m.id, pick(`c_${m.id}`)]))), unfinished: end.c === "unfinished", endP: end.p },
    usage: usageOf(res),
    latencyMs: res.latencyMs, cached: res.cached, model: res.model, mock: env.mock,
  };
}
