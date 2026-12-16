import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { loadDotenv } from "./env.ts";

export interface MenuItem { id: string; name: string; category: string; aliases: string[]; description: string; price: number }

loadDotenv(); // lets MENU_FILE come from .env too (values are never printed)
const path = process.env.MENU_FILE ? resolve(process.env.MENU_FILE) : fileURLToPath(new URL("../data/menu.json", import.meta.url));
export const MENU: MenuItem[] = JSON.parse(readFileSync(path, "utf8"));
export const MENU_BY_ID = new Map(MENU.map((m) => [m.id, m]));

/** The order as the prompts show it: "Cheeseburger x2, Medium Fries x1", or "empty". */
export function orderText(cart: [string, number][]): string {
  return cart.length ? cart.map(([id, q]) => `${MENU_BY_ID.get(id)?.name ?? id} x${q}`).join(", ") : "empty";
}

/** The pack-size rule shared by the quantity questions: "ten piece nuggets" is one pack. */
export const PACK_SIZE_RULE = "A number before \"piece\" or \"pc\" is the pack size that is part of the item name (\"ten piece nuggets\" is ONE ten-piece pack, quantity 1, unless another number precedes it: \"two ten piece nuggets\" is 2).";

/** Size groups: ids like fries_s / fries_m / fries_l. Unsized mentions ("fries") map to the medium item. */
const SIZE_RE = /^(.*)_(s|m|l)$/;
export function sizeSiblings(id: string): string[] {
  const m = id.match(SIZE_RE);
  return m ? ["s", "m", "l"].map((z) => `${m[1]}_${z}`).filter((x) => x !== id) : [];
}

/** Normalisation for comparison: NFKC, lower-case, drop apostrophes/hyphens/punctuation/whitespace. */
export function norm(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/['\u2019`\-]/g, "").replace(/[\s,.!?;:"()]/g, "");
}

/** Position of the first mention of an item in an utterance (Infinity if none). Aliases are matched after normalisation. */
export function firstMention(text: string, item: MenuItem): number {
  const t = norm(text);
  let best = Infinity;
  for (const a of [item.name, ...item.aliases]) {
    const k = norm(a);
    if (!k) continue;
    const i = t.indexOf(k);
    if (i >= 0 && i < best) best = i;
  }
  return best;
}
