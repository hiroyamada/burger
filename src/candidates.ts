// Candidate filter: instead of listing the whole menu in every question, offer only the items that
// plausibly relate to the new utterance. Order of priority: exact name > alias > fuzzy (ASR garbles) > weak word overlap > cart.
// Size siblings (fries_s/_m/_l) of every candidate are added. A filler-only utterance gets cart items only; an utterance with
// content that matches nothing falls back to the full menu.
import { MENU, sizeSiblings, type MenuItem } from "./menu.ts";
import { CONFIG } from "./config.ts";

/** Lower-case, letters/digits/spaces only, single-spaced. Apostrophes and hyphens are dropped ("kid's" -> "kids", "6-piece" -> "6piece"). */
export function normK(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/['’`-]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}
const letters = (s: string) => s.replace(/ /g, "");

/** Longest common substring length */
function lcs(a: string, b: string): number {
  let best = 0, prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1]! + 1; if (cur[j]! > best) best = cur[j]!; }
    prev = cur;
  }
  return best;
}

// Words that carry no item information: fillers, numbers, articles, politeness, order/correction/cancel cues, sizes.
const NOISE = new Set(("um uh uhm er erm hmm ah oh okay ok yeah yes hi hello hey please thanks thank you i id ill im ive we can could may would will like want wanna " +
  "get got have gimme give let me lets us a an the one two three four five six seven eight nine ten eleven twelve couple few of those that this it its " +
  "and also plus with then too another more add make actually instead change switch swap scratch wait no nope not nevermind never mind remove cancel drop forget dont " +
  "without just only for my to from on in at as so but or if is are be do does thats all everything good done order today here there some any other " +
  "small medium large regular big").split(" "));
function hasUnmatchedWord(nt: string): boolean {
  return nt.split(" ").filter((w) => w && !NOISE.has(w) && !/^\d+$/.test(w)).join("").length >= 3;
}

export interface Cands { ids: string[]; reason: Record<string, "name" | "alias" | "fuzzy" | "weak" | "sibling" | "cart" | "fallback">; mode: "filtered" | "cart-only" | "full" }

const contentWords = (m: MenuItem) => normK(m.name).split(" ").filter((w) => w.length >= 4 && !NOISE.has(w) && w !== "piece" && w !== "sandwich");

/** Item ids to offer as choices. Cart items are always included. */
export function candidateIds(cart: [string, number][], text: string, menu: MenuItem[] = MENU, cap = CONFIG.CAND_MAX): Cands {
  const nt = normK(text), padded = ` ${nt} `, tl = letters(nt), cartIds = cart.map(([id]) => id);
  const score = new Map<string, { pri: number; s: number; why: "name" | "alias" | "fuzzy" | "weak" }>();
  const put = (id: string, pri: number, s: number, why: "name" | "alias" | "fuzzy" | "weak") => { const o = score.get(id); if (!o || pri > o.pri || (pri === o.pri && s > o.s)) score.set(id, { pri, s, why }); };
  for (const m of menu) {
    const nameK = normK(m.name);
    const hit = (k: string) => padded.includes(` ${k} `) || padded.includes(` ${k}s `) || padded.includes(` ${k}es `) || (k.endsWith("s") && padded.includes(` ${k.slice(0, -1)} `));
    if (nameK && hit(nameK)) put(m.id, 4, nameK.length, "name");
    for (const a of m.aliases) {
      const k = normK(a);
      if (!k) continue;
      if (hit(k)) { put(m.id, k === nameK ? 4 : 3, k.length, k === nameK ? "name" : "alias"); continue; }
      const kl = letters(k);
      if (kl.length >= 5) { const l = lcs(tl, kl); if (l >= 5 && l >= Math.ceil(kl.length * 0.75)) put(m.id, 2, l / kl.length, "fuzzy"); }
    }
    if (!score.has(m.id)) for (const w of contentWords(m)) if (padded.includes(` ${w}`)) { put(m.id, 1, w.length, "weak"); break; }
  }
  const reason: Cands["reason"] = {};
  const ranked = [...score].sort((a, b) => b[1].pri - a[1].pri || b[1].s - a[1].s).map(([id, v]) => { reason[id] = v.why; return id; });
  if (!ranked.length && hasUnmatchedWord(nt)) { for (const m of menu) reason[m.id] = "fallback"; return { ids: menu.map((m) => m.id), reason, mode: "full" }; }
  const have = new Set(menu.map((m) => m.id)), out: string[] = [];
  const add = (id: string, why: Cands["reason"][string]) => { if (!out.includes(id) && have.has(id)) { out.push(id); reason[id] ??= why; } };
  for (const id of ranked.slice(0, Math.max(6, cap - cartIds.length))) add(id, reason[id] ?? "alias");
  for (const id of [...out]) for (const sb of sizeSiblings(id)) add(sb, "sibling");
  for (const id of cartIds) add(id, "cart");
  if (/\b(small|medium|large|regular|big|bigger|smaller|size|supersize|upsize|upgrade)\b/.test(nt)) for (const id of cartIds) for (const sb of sizeSiblings(id)) add(sb, "sibling"); // "make that a large" refers to a cart item
  const mode: Cands["mode"] = ranked.length ? "filtered" : "cart-only";
  if (!out.length) for (const m of menu.slice(0, 3)) add(m.id, "fallback");
  return { ids: menu.map((m) => m.id).filter((id) => out.includes(id)), reason, mode };
}
