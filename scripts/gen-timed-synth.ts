// Synthetic timed test set: turns the dev + holdout utterances into Soniox-like message streams with word timing, hesitation pauses and
// low-confidence mishearings. Deterministic (fixed seed). Usage: tsx scripts/gen-timed-synth.ts  -> data/timed_synth.json
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { lastMentionEnd, type Case } from "../src/eval-common.ts";

export const SEED = 20261211;
const WORD_MS = 180, MSG_EVERY = 100, FINAL_LAG = 700, ENDPOINT_AFTER = 700;
const NUMBERS = new Set("a an one two three four five six seven eight nine ten eleven twelve".split(" "));
const SIZES = new Set(["small", "medium", "large"]);
// plausible ASR confusions: heard word replaces the true one (the expected order stays the true words)
export const CONFUSIONS: Record<string, string> = { two: "to", four: "for", fries: "price", coke: "cook", large: "lard" };
const ITEM_FIRST = new Set("cheeseburger cheeseburgers double bacon crispy grilled chicken fries nuggets nugget coke diet iced tea shake milkshake onion rings salad burger sprite lemonade water coffee".split(" "));

export function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

type Tok = { text: string; start_ms: number; end_ms: number; confidence: number };

/** One utterance -> tokens with timing and confidence (+ the audio end of each raw word, by char range). */
export function makeTokens(utterance: string, rnd: () => number): { toks: Tok[]; wordEnds: { end: number; endMs: number }[]; heard: string } {
  const toks: Tok[] = [], wordEnds: { end: number; endMs: number }[] = [];
  let t = 300, prevKey = "", m: RegExpExecArray | null;
  const re = /\S+/g;
  while ((m = re.exec(utterance))) {
    const raw = m[0], lead = raw.match(/^[^A-Za-z0-9]*/)![0], trail = raw.slice(lead.length).match(/[^A-Za-z0-9]*$/)![0], core = raw.slice(lead.length, raw.length - trail.length);
    const key = core.toLowerCase();
    // hesitation before numbers / sizes / item names (about 40%), and after "and" / "um"
    const target = NUMBERS.has(key) || /^\d+$/.test(key) || SIZES.has(key) || ITEM_FIRST.has(key);
    if ((target && rnd() < 0.4) || ((prevKey === "and" || prevKey === "um") && rnd() < 0.4)) t += 600 + Math.round(rnd() * 600);
    // the heard word
    let heard = core, conf = 0.88 + rnd() * 0.11;
    if (CONFUSIONS[key] && rnd() < 0.5) { heard = CONFUSIONS[key]; conf = 0.38 + rnd() * 0.3; }
    else if (rnd() < 0.03) conf = 0.55 + rnd() * 0.14; // a few low-confidence but correct words (noise)
    // sub-word split: "3-piece" -> "3", "-piece"
    const parts = heard.includes("-") ? heard.split(/(?=-)/) : [heard];
    const dur = WORD_MS / parts.length;
    parts.forEach((p, i) => {
      const s = Math.round(t + i * dur), e = Math.round(t + (i + 1) * dur);
      toks.push({ text: (i === 0 ? " " : "") + p, start_ms: s, end_ms: e, confidence: Math.round(conf * 100) / 100 });
    });
    t += WORD_MS;
    if (lead && toks.length) { /* leading punctuation is rare; keep it attached to the word text */ toks[toks.length - parts.length].text = " " + lead + toks[toks.length - parts.length].text.trimStart(); }
    if (trail) toks.push({ text: trail, start_ms: t, end_ms: t + 20, confidence: 0.97 });
    wordEnds.push({ end: m.index + raw.length, endMs: t });
    t += trail ? 30 : 0;
    prevKey = key;
  }
  const heard = toks.map((x) => x.text).join("").trim();
  return { toks, wordEnds, heard };
}

/** Progressive reveal: a message every 100ms of audio; tokens become non-final ~150ms after they end, final ~700ms after; endpoint after the last token. */
export function makeMsgs(toks: Tok[]): Case["msgs"] {
  const msgs: NonNullable<Case["msgs"]> = [];
  const last = toks.length ? toks[toks.length - 1].end_ms : 0;
  let fin = 0;
  for (let a = MSG_EVERY; a <= last + ENDPOINT_AFTER + MSG_EVERY; a += MSG_EVERY) {
    const out: NonNullable<Case["msgs"]>[number]["tokens"] = [];
    const endpoint = a >= last + ENDPOINT_AFTER;
    while (fin < toks.length && (endpoint || toks[fin].end_ms + FINAL_LAG <= a)) { const k = toks[fin++]; out.push({ text: k.text, start_ms: k.start_ms, end_ms: k.end_ms, confidence: k.confidence, is_final: true }); }
    if (!endpoint) for (let i = fin; i < toks.length && toks[i].end_ms + 150 <= a; i++) { const k = toks[i]; out.push({ text: k.text, start_ms: k.start_ms, end_ms: k.end_ms, confidence: k.confidence, is_final: false }); }
    if (endpoint) out.push({ text: "<end>", is_final: true });
    if (out.length) msgs.push({ t: a, audioMs: a, tokens: out });
    if (endpoint) break;
  }
  return msgs;
}

export function generate(cases: Case[], seed = SEED): Case[] {
  const rnd = mulberry32(seed);
  return cases.map((c) => {
    let u = c.utterance;
    if (!/to go/i.test(u) && rnd() < 0.15) u = u.replace(/[.?!]?$/, "") + " to go."; // high-confidence correct homophone control
    const { toks, wordEnds } = makeTokens(u, rnd);
    const itemEnds: Record<string, number> = {};
    for (const e of c.expected) {
      const end = lastMentionEnd(c.utterance, e.id);
      const w = end >= 0 ? wordEnds.find((x) => x.end >= end) : undefined;
      if (w) itemEnds[e.id] = w.endMs;
    }
    return { id: "s_" + c.id, category: c.category, utterance: u, expected: c.expected, msgs: makeMsgs(toks), itemEnds };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dev: Case[] = JSON.parse(readFileSync("data/test_utterances.json", "utf8")), hold: Case[] = JSON.parse(readFileSync("data/holdout.json", "utf8"));
  const out = generate([...dev, ...hold]);
  writeFileSync("data/timed_synth.json", JSON.stringify(out));
  const lowc = out.reduce((n, c) => n + c.msgs!.flatMap((m) => m.tokens).filter((t) => t.is_final && (t.confidence ?? 1) < 0.7).length, 0);
  console.log(`wrote data/timed_synth.json: ${out.length} cases, ${out.reduce((n, c) => n + c.msgs!.length, 0)} messages, ${lowc} low-confidence final tokens`);
}
