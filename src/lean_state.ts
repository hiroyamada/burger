// The "lean_state" estimator. One systemOne call asks one question per candidate item:
// "once the new utterance is applied, how many of this item does the customer want in total?"
// The answers are a target state, so the app only copies them into the order (public/lean_state.js); there are no add/fix/swap operations.
//
// Reading order: 1. which items to ask about  2. the shared state text  3. the questions  4. one consistency check  5. the call.
import { choice, type Questions } from "@typesafe-ai/sdk";
import { MENU, orderText, type MenuItem } from "./menu.ts";
import { runSystemOne, usageOf, type JevEnv } from "./jev.ts";
import { CONFIG } from "./config.ts";
import { candidateIds } from "./candidates.ts";
import type { LeanStateAnswers } from "../public/lean_state.js";

// ---------- 1. which items to ask about ----------

const words = (s: string) => s.toLowerCase().replace(/['\u2019]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
const namesOf = (m: MenuItem) => [m.name, ...m.aliases].map(words).filter((w) => w.length);
export const stem = (id: string) => id.replace(/_[sml]$/, "");

/**
 * The items to ask about: those the word filter found in the text ("named"), the items in the order, and the other sizes of the
 * items in the order (so a resize has somewhere to go). When no menu word matches, the filter returns the whole menu; that is
 * dropped, because a question per item is only worth asking for items that were named or are in the order.
 */
export function candidates(cart: [string, number][], text: string): { menu: MenuItem[]; named: Set<string>; mode: string } {
  const found = candidateIds(cart, text, MENU);
  const named = new Set(found.mode === "full" ? [] : found.ids.filter((id) => !["cart", "sibling"].includes(found.reason[id]!)));
  const inCart = new Set(cart.map(([id]) => id)), sized = new Set([...inCart].filter((id) => stem(id) !== id).map(stem));
  return { menu: MENU.filter((m) => named.has(m.id) || inCart.has(m.id) || (stem(m.id) !== m.id && sized.has(stem(m.id)))), named, mode: found.mode };
}

// ---------- 2. the state: the text every question sees ----------

/** The ordering policies, stated once in the state so every item question shares them. */
const RULES = [
  "Sizes are separate menu items. An item named without a size is the Medium one.",
  "\"N more X\" adds N to the X already in the order, keeping its size.",
  "Ordering an item never removes what is already in the order, not even another size of the same item. Items are removed or replaced only when the customer asks for that (\"remove\", \"instead\", \"make that\", \"change\").",
  "Replacing or resizing an item moves its whole quantity to the new item, unless a number says how many. Example: the order has Medium Fries x2 and the customer says \"make that a large\": Medium Fries becomes 0 and Large Fries becomes 2.",
  "Repeating or confirming something that is already in the order does not add to it. Only words like \"another\", \"more\" or \"also\" add to an item that is already there.",
  "Corrections apply in the order they are said.",
  "Only items on the menu count. Something that is not on the menu adds nothing; do not pick the nearest item.",
  "The words come from speech recognition, so punctuation can be wrong: a full stop may fall in the middle of an item name.",
  "If the utterance stops partway through an item name, or right after a number or a size, do not count that unfinished part yet.",
].map((r) => `- ${r}`).join("\n");

/**
 * The menu item whose name the text may have stopped in the middle of: the text ends with the first words of a name but not with a
 * whole name ("two bacon" -> Bacon Cheeseburger). Words that begin many items ("large") do not point at one, so they give no result.
 * The model is told about it in the state (endingNote).
 */
export function midNameAtEnd(text: string, menu: MenuItem[] = MENU): MenuItem | undefined {
  const said = words(text);
  const endsWith = (ws: string[]) => ws.length <= said.length && ws.every((w, i) => { const x = said[said.length - ws.length + i]; return x === w || x === w + "s"; });
  const names = menu.flatMap((m) => [m.name, ...m.aliases].map((n) => ({ m, ws: words(n) })));
  if (names.some((n) => endsWith(n.ws))) return undefined;
  const begun = new Set(names.filter((n) => n.ws.slice(0, -1).some((_, k) => endsWith(n.ws.slice(0, k + 1)))).map((n) => n.m));
  return begun.size >= 1 && begun.size <= 2 ? [...begun][0] : undefined;
}

const NUMBER = /^(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/;
/** What the code can tell about the end of the utterance that the model cannot: it knows the menu and that more speech may follow. */
export function endingNote(text: string): string {
  const last = words(text).pop() ?? "", mid = midNameAtEnd(text);
  if (NUMBER.test(last)) return "\nNote: the utterance ends with a number that has no item after it yet. Do not add it to any item unless the customer is plainly changing a quantity.";
  if (mid) return `\nNote: the utterance ends with only the beginning of the menu item name "${mid.name}". If that is a new order, it is not finished: do not count it yet.`;
  return "";
}

/** `before` is the utterance committed last; it is context only, already reflected in `cart`. */
export function buildLeanState(cart: [string, number][], text: string, before = ""): string {
  return `A customer is ordering at a drive-thru.\nRules:\n${RULES}\n${before.trim() ? `Said just before (already applied to the current order): "${before.trim()}"\n` : ""}Current order (oldest first): ${orderText(cart)}\nNew utterance: "${text.trim()}"${endingNote(text)}`;
}

// ---------- 3. the questions ----------

const said = (m: MenuItem) => (m.aliases.length ? `${m.name} (also said as: ${m.aliases.slice(0, 4).join(", ")})` : m.name);

/** short's words all appear in long, in order ("large cola" in "large diet cola") */
const within = (short: string[], long: string[]) => { let k = 0; for (const w of long) if (w === short[k]) k++; return long.length > short.length && k === short.length; };
/**
 * Items whose names contain one of this item's names ("diet coke" contains "coke"). The item questions are answered independently,
 * so without this a mention of the longer item is also counted for the shorter one.
 */
export function longerNamed(m: MenuItem, menu: MenuItem[] = MENU): MenuItem[] {
  const mine = namesOf(m);
  return menu.filter((o) => o.id !== m.id && namesOf(o).some((long) => mine.some((short) => within(short, long))));
}

function totalQuestion(m: MenuItem, have: number) {
  const numbers = Object.fromEntries(Array.from({ length: CONFIG.MAX_QTY }, (_, i) => [String(i + 1), `${i + 1} in total`]));
  const criteria: Record<string, string> = have
    ? { keep: `The new utterance does not mention or change this item; it stays at ${have}`, "0": "None: the customer cancels this item or changes all of them into something else", ...numbers }
    : { "0": "None: the new utterance does not order this item", ...numbers };
  const others = longerNamed(m).map((o) => o.name);
  const notThese = others.length ? ` Mentions of ${others.join(", ")} are different items and do not count here.` : "";
  return choice(`How many ${said(m)} does the customer want in total once the new utterance is applied? The current order has ${have}.${notThese}`, criteria);
}

/** Asked alongside the item questions; an unfinished utterance is not committed yet (public/lean_state.js). Shared with questions_lean_state.ts. */
export const ENDING_QUESTION = choice("How does the new utterance end?", {
  complete: "With a finished thought",
  unfinished: "Partway through: it stops in the middle of an item name, or right after a number, a size, or a word like \"and\" or \"a\", so more words are coming",
});

export function buildLeanStateQuestions(cart: [string, number][], items: MenuItem[]): Questions {
  const have = new Map(cart);
  const q: Questions = {};
  for (const m of items) q[`n_${m.id}`] = totalQuestion(m, have.get(m.id) ?? 0);
  q.ending = ENDING_QUESTION;
  return q;
}

// ---------- 4. keeping independent answers consistent ----------

/**
 * The item questions are answered independently, so "make that a large" can be claimed by two items at once. One check keeps the
 * answers consistent: a size that was neither named nor in the order can only gain what the ordered sizes of the same item lose
 * (a resize moves quantity, it does not create it). Gains that fail the check are dropped.
 */
export function dropUnbackedResizes(cart: [string, number][], totals: LeanStateAnswers["totals"], named: Set<string>): void {
  const have = new Map(cart);
  const unnamed = Object.keys(totals).filter((id) => !named.has(id) && !have.has(id) && stem(id) !== id && totals[id]!.n > 0);
  for (const st of new Set(unnamed.map(stem))) {
    const group = unnamed.filter((id) => stem(id) === st);
    const gained = group.reduce((n, id) => n + totals[id]!.n, 0);
    const lost = cart.filter(([id]) => stem(id) === st).reduce((n, [id, q]) => n + Math.max(0, q - (totals[id]?.n ?? q)), 0);
    if (gained > lost) for (const id of group) delete totals[id];
  }
}

// ---------- 5. the call ----------

export interface LeanStateEstimate { candidates: string[]; candMode: string; ans: LeanStateAnswers; usage: { input_tokens: number; cost?: number }; latencyMs: number; cached: boolean; model: string; mock: boolean }

/** `cart` is the committed order, `text` the whole open utterance (everything said since the order was last committed). */
export async function estimateLeanState(cart: [string, number][], text: string, env: JevEnv, opts: { cache?: boolean; before?: string } = {}): Promise<LeanStateEstimate> {
  const cm = candidates(cart, text), ids = cm.menu.map((m) => m.id);
  const res = await runSystemOne(buildLeanState(cart, text, opts.before), buildLeanStateQuestions(cart, cm.menu), env, { cache: opts.cache });
  const pick = (k: string) => { const a = res.answers[k], c = String(a?.choice ?? ""); return { c, p: a?.probabilities?.[c] ?? a?.confidence ?? 0 }; };
  const totals: LeanStateAnswers["totals"] = {};
  for (const m of cm.menu) {
    const { c, p } = pick(`n_${m.id}`);
    if (c !== "keep" && c !== "") totals[m.id] = { n: Number(c), p };
  }
  dropUnbackedResizes(cart, totals, cm.named);
  const end = pick("ending");
  return {
    candidates: ids, candMode: cm.mode,
    ans: { totals, unfinished: end.c === "unfinished", endP: end.p },
    usage: usageOf(res),
    latencyMs: res.latencyMs, cached: res.cached, model: res.model, mock: env.mock,
  };
}
