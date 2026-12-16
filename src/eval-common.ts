// Shared helpers for the evals (all approaches)
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { MENU_BY_ID, norm } from "./menu.ts";

export interface Case { id: string; category: string; utterance: string; expected: { id: string; qty: number }[]; events?: { t: number; kind: "interim" | "final"; text: string }[];
  /** timed sets: a replayable Soniox message stream (see scripts/gen-timed-synth.ts) and the audio end (ms) of the last word of each expected item */
  msgs?: { t: number; audioMs: number; tokens: { text: string; start_ms?: number; end_ms?: number; confidence?: number; is_final?: boolean }[] }[]; itemEnds?: Record<string, number> }

export type Split = "dev" | "holdout" | "all" | "interim" | "synth" | "recorded";
/** dev = data/test_utterances.json, holdout = data/holdout.json (never used for tuning), all = both. */
export function loadCases(only?: string, split: Split = "all"): Case[] {
  const dev: Case[] = JSON.parse(readFileSync("data/test_utterances.json", "utf8"));
  const hold: Case[] = JSON.parse(readFileSync("data/holdout.json", "utf8"));
  if (split === "synth") { const c: Case[] = JSON.parse(readFileSync("data/timed_synth.json", "utf8")); return only ? c.filter((x) => x.id.includes(only)) : c; }
  if (split === "recorded") {
    const dir = "data/recorded/"; if (!existsSync(dir)) return [];
    const c: Case[] = readdirSync(dir).filter((f) => /^\d{4}-.*\.json$/.test(f)).sort() // case files only (not split.json / checkpoints.json)
      .map((f) => JSON.parse(readFileSync(dir + f, "utf8")));
    return only ? c.filter((x) => x.id.includes(only)) : c;
  }
  if (split === "interim") { const c: Case[] = JSON.parse(readFileSync("data/interim_cases.json", "utf8")); return only ? c.filter((x) => x.id.includes(only)) : c; }
  const bySplit = split === "all" ? [...dev, ...hold] : split === "holdout" ? hold : dev;
  return only ? bySplit.filter((c) => c.id.includes(only) || c.category === only) : bySplit;
}

/** Position in the raw utterance where the last mention of the item ends (index into raw). -1 if not found */
export function lastMentionEnd(u: string, id: string): number {
  const item = MENU_BY_ID.get(id)!;
  let nu = "", map: number[] = [];
  [...u].forEach((ch, i) => { const n = norm(ch); for (const c of n) { nu += c; map.push(i + ch.length); } });
  let best = -1;
  for (const k of [item.name, ...item.aliases].map(norm)) {
    if (!k) continue;
    const i = nu.lastIndexOf(k);
    if (i >= 0) best = Math.max(best, map[i + k.length - 1]);
  }
  return best;
}

export const pct = (xs: number[], p: number) => { if (!xs.length) return NaN; const s = [...xs].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
export const fmt = (x: number, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
