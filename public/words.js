// @ts-check
// English word helpers shared by the browser and the evals. Intl.Segmenter("en") word boundaries.
const seg = new Intl.Segmenter("en", { granularity: "word" });

/** @param {string} text */
export function wordCount(text) {
  let n = 0;
  for (const s of seg.segment(text)) if (s.isWordLike) n++;
  return n;
}

/** True when the text is only filler words (um, uh, let me see...) or empty. Order verbs ("let me get") are not filler. */
const FILLER_WORDS = new Set("um uh uhm er erm hmm hm ah oh well so okay ok alright yeah yes and then let me see think hold on one sec second give a moment".split(" "));
/** @param {string} text */
export function isFillerOnly(text) {
  const w = text.toLowerCase().replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
  return w.every((x) => FILLER_WORDS.has(x));
}

/** @param {string} text */
export function segmentWords(text) {
  return [...seg.segment(text)].map((s) => ({ text: s.segment, wordLike: !!s.isWordLike }));
}

/** End offset of every word; trailing punctuation/space belongs to the previous word. @param {string} text @returns {number[]} */
export function wordEnds(text) {
  /** @type {number[]} */ const ends = [];
  for (const s of seg.segment(text)) {
    const end = s.index + s.segment.length;
    if (s.isWordLike) ends.push(end);
    else if (ends.length) ends[ends.length - 1] = end;
  }
  return ends;
}

const DET = new Set(["a", "an", "the", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "couple", "small", "medium", "large", "another", "extra", "some"]);
/**
 * Phrase-ish chunk ends: a determiner / number / size word is merged with the next word ("a large", "two cheeseburgers").
 * Used by the marker (B) and prefix-fan-out (C) minimum_state variants. @param {string} text @returns {number[]}
 */
export function chunkEnds(text) {
  const ends = wordEnds(text), words = [...seg.segment(text)].filter((s) => s.isWordLike).map((s) => s.segment.toLowerCase());
  /** @type {number[]} */ const out = [];
  for (let i = 0; i < ends.length; i++) {
    if (DET.has(words[i]) && i + 1 < ends.length) continue;
    out.push(ends[i]);
  }
  return out;
}

const CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
/** Insert circled markers after the first M chunks. ends[i] is the offset of marker i+1. @param {string} tail @param {number} M */
export function markText(tail, M) {
  const ends = chunkEnds(tail);
  let out = "", prev = 0;
  for (let i = 0; i < Math.min(M, ends.length, CIRCLED.length); i++) { out += tail.slice(prev, ends[i]) + CIRCLED[i]; prev = ends[i]; }
  return { marked: out + tail.slice(prev), ends };
}
export { CIRCLED };

/** Correction cues (not filler: never discarded) */
export const CORRECTION_CUE = /\b(?:actually|no wait|wait no|i meant|make that|make it|instead|scratch that|sorry|i mean|change)\b/i;

// ---------- "that's all": the customer closing the order ----------
const FILLER = /^(?:(?:um+|uh+|uhm|er+|erm|hmm+|ah+|oh|well|so|okay|ok|alright|all right|yeah|yes|and|then|ok so)\b[ ]*)+/i;
const TAILWORDS = "(?: (?:thanks|thank you|please|thank you very much|thanks a lot|thx))?";
const DONE_RES = [
  new RegExp("^(?:no[ ]+)?(?:that'?s|that is|thats|that will be|that'?ll be|that would be|that should be|that'?s gonna be|that'?s going to be) (?:it|all|everything|about it|all for (?:me|now|today)|all i need|all i want|all i'?m getting)(?: for (?:me|now|today))?" + TAILWORDS + "$", "i"),
  new RegExp("^(?:that'?ll|that will|that should|that'?s gonna|that does|that'?ll do) (?:do it|do|be it|be all)" + TAILWORDS + "$", "i"),
  new RegExp("^(?:i'?m|i am|we'?re|we are|im) (?:good|all good|all set|done|set|finished)" + TAILWORDS + "$", "i"),
  new RegExp("^(?:nothing else|no(?:,? thanks)?,? nothing else|that'?s everything|that is everything|just that|just that for now|that'?s the order)" + TAILWORDS + "$", "i"),
];
const TAIL = /^(?:thanks|thank you|please|thx|thank you very much|ok|okay|yeah|yes|bye)$/i;
/** Clauses split on sentence punctuation only (not spaces), with apostrophes normalised and leading fillers dropped. @param {string} text */
const clauses = (text) => text.replace(/[\u2018\u2019`]/g, "'").split(/[,.;!?\u2026]+/).map((c) => c.trim().replace(FILLER, "").trim()).filter(Boolean);
/** Is this the customer closing the order? Whole-clause match ("that's all" yes; "that's all the fries I want" no). The previous clause may be the cue with only a thank-you in the last clause. @param {string} text */
export function isOrderDone(text) {
  const cs = clauses(text); if (!cs.length) return false;
  const isDone = (/** @type {string} */ c) => DONE_RES.some((r) => r.test(c));
  const last = cs[cs.length - 1];
  return isDone(last) || (cs.length > 1 && TAIL.test(last) && isDone(cs[cs.length - 2]));
}
