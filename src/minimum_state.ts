import { choice, noul, type Questions } from "@typesafe-ai/sdk";
import { MENU, PACK_SIZE_RULE, type MenuItem } from "./menu.ts";
import { CONFIG } from "./config.ts";
import { runSystemOne, usageOf, type JevEnv, type JevResult } from "./jev.ts";
import type { OpResult } from "../public/minimum_state.js";
import { markText, CIRCLED } from "../public/words.js";

/** The state is only the fragment (tail) of the utterance. */
export const buildOpState = (tail: string) => `Customer utterance fragment: "${tail}"`;

const OP_KEYS: Record<string, string> = {
  add: "Add: order a new item (\"two cheeseburgers\", \"I'll have a large fries\", \"another cola\")",
  set: "Set quantity: restate the quantity of an item already ordered (\"make the nuggets three\")",
  cancel: "Cancel: remove or reduce an item (\"remove the fries\", \"cancel the shake\", \"never mind the cookie\", \"scratch that\")",
  fix: "Fix: a correction of what was just said (\"sorry, three\", \"no wait, three\", \"actually two\", \"I meant a cola\")",
  other: "Other: chit-chat, a question, filler or anything that is not an order operation",
};
const REPLACE_KEY = "replace: swap A for B (\"change the cola to a lemonade\", \"make that a large\", \"actually a cheeseburger instead\")";

function itemCriteria(menu: MenuItem[]): Record<string, string> {
  const c: Record<string, string> = {};
  for (const m of menu) c[m.id] = `${m.name}${m.aliases.length ? ` (also: ${m.aliases.slice(0, 5).join(", ")})` : ""}`;
  return c;
}

/** complete: has exactly one operation been fully said (not trailing off)? Overridable with MINIMUM_STATE_COMPLETE_Q for experiments. */
const COMPLETE_Q = process.env.MINIMUM_STATE_COMPLETE_Q ||
  "This fragment is one complete order operation, with the item (and the quantity, if any) fully said. \"two cheeseburgers\", \"I'll have a large fries\", \"remove the shake\", \"no wait, three\" are complete. \"two cheeseburgers and\", \"I'll have a\", \"a large\" (trailing off, more is coming) or fragments with no identifiable item are not complete";

export function buildOpQuestions(menu: MenuItem[] = MENU, replace = false, firstOp = false): Questions {
  const items = itemCriteria(menu);
  const qty: Record<string, string> = { none: "No quantity said" };
  for (let n = 1; n <= CONFIG.MAX_QTY; n++) qty[String(n)] = `${n}`;
  const opCrit: Record<string, string> = { ...OP_KEYS };
  if (replace) opCrit.replace = REPLACE_KEY;
  const pre = firstOp ? "For the first order operation in the fragment: " : "";
  const qs: Questions = {};
  if (!firstOp) qs.complete = noul(COMPLETE_Q);
  qs.op = choice(`${pre}The kind of operation this fragment expresses`, opCrit);
  qs.item = choice(`${pre}The item the operation applies to (for a swap: the NEW item). An item named without a size is the Medium one; a bare size word means the size version of the previous item.`, { ...items, none: "No item named", other: "An item not on the menu" });
  qs.qty = choice(`${pre}The quantity said in this fragment ("a"/"an" = 1, "a couple" = 2, number words one to twelve). ${PACK_SIZE_RULE}`, qty);
  if (replace) qs.from_item = choice(`${pre}For a swap: the OLD item being replaced. Otherwise none.`, { ...items, none: "No old item" });
  return qs;
}

export interface OpEstimate extends OpResult {
  latencyMs: number; cached: boolean; model: string; mock: boolean;
  usage: { input_tokens: number; cost?: number };
  /** For debugging: the choice and probability of each question */
  raw: Record<string, { choice?: string; p?: number; noul?: number }>;
  /** For debugging: the top 3 probabilities per question */
  top: Record<string, [string, number][]>;
}

/** The parts of an answer shared by both variants: the operation, and the top-3 probabilities of each choice question (`keys`) for debugging. */
function readOp(res: JevResult, env: JevEnv, keys: string[]) {
  const a = res.answers, pick = (k: string) => a[k]?.choice;
  const item = pick("item"), qty = pick("qty"), from = pick("from_item");
  const top: OpEstimate["top"] = {};
  for (const k of keys) if (a[k]) top[k] = Object.entries(a[k].probabilities ?? {}).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([n, v]) => [n, Math.round(v * 1000) / 1000]);
  return {
    op: (pick("op") ?? "other") as OpResult["op"],
    item: item && item !== "none" && item !== "other" ? item : null,
    qty: qty && qty !== "none" ? Number(qty) : null,
    from: from && from !== "none" ? from : null,
    latencyMs: res.latencyMs, cached: res.cached, model: res.model, mock: env.mock,
    usage: usageOf(res),
    top,
  };
}
const OP_KEYS_ASKED = ["op", "item", "qty", "from_item"];
const choiceOf = (res: JevResult, k: string) => ({ choice: res.answers[k]!.choice, p: res.answers[k]!.probabilities?.[res.answers[k]!.choice!] });

export async function estimateOp(tail: string, env: JevEnv, opts: { replace?: boolean; cache?: boolean; menu?: MenuItem[] } = {}): Promise<OpEstimate> {
  const res = await runSystemOne(buildOpState(tail), buildOpQuestions(opts.menu, !!opts.replace), env, { cache: opts.cache });
  const raw: OpEstimate["raw"] = { complete: { noul: res.answers.complete?.noul } };
  for (const k of OP_KEYS_ASKED) if (res.answers[k]) raw[k] = choiceOf(res, k);
  return { complete: res.answers.complete?.noul ?? 0, ...readOp(res, env, OP_KEYS_ASKED), raw };
}

// ---------- variant B (eval only): the model picks the word-boundary marker where the first operation ends ----------
export const MARKERS = Number(process.env.MINIMUM_STATE_MARKERS ?? 12);
const MARK_Q = "The circled numbers mark word boundaries. Which marker comes right after the first order operation (one operation with its item and quantity fully said) ends? Do not pick a marker before the operation is finished, or one that belongs to the next operation.";

export function buildOpQuestionsB(tail: string, menu: MenuItem[] = MENU, replace = false): Questions {
  const { ends } = markText(tail, MARKERS);
  const K = Math.min(ends.length, MARKERS);
  const crit: Record<string, string> = {};
  for (let i = 0; i < K; i++) crit[`m${i + 1}`] = `The first order operation ends right after ${CIRCLED[i]}`;
  crit.none_yet = "The first operation is not finished yet (trailing off)";
  crit.no_op = "No order operation (chit-chat, a question, acknowledgements)";
  return { end: choice(MARK_Q, crit), ...buildOpQuestions(menu, replace, true) };
}

export interface OpEstimateB extends Omit<OpEstimate, "complete"> {
  mkind: "marker" | "none_yet" | "no_op"; marker: number; mp: number;
}

export async function estimateOpB(tail: string, env: JevEnv, opts: { replace?: boolean; cache?: boolean; menu?: MenuItem[] } = {}): Promise<OpEstimateB> {
  const { marked } = markText(tail, MARKERS);
  const state = `Customer utterance (circled numbers mark word boundaries): "${marked}"`;
  const res = await runSystemOne(state, buildOpQuestionsB(tail, opts.menu, !!opts.replace), env, { cache: opts.cache });
  const ch = res.answers.end?.choice ?? "none_yet", mp = res.answers.end?.probabilities?.[ch] ?? 0;
  const raw: OpEstimate["raw"] = { end: { choice: ch, p: mp } };
  for (const k of OP_KEYS_ASKED) if (res.answers[k]) raw[k] = choiceOf(res, k);
  return {
    mkind: /^m\d+$/.test(ch) ? "marker" : (ch as "none_yet" | "no_op"), marker: /^m\d+$/.test(ch) ? Number(ch.slice(1)) : 0, mp,
    ...readOp(res, env, ["end", ...OP_KEYS_ASKED]), raw,
  };
}
