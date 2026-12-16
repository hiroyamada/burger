import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTotals, LeanStateEngine, type LeanStateAnswers, type LeanStateReq } from "../public/lean_state.js";
import { isOrderDone } from "../public/words.js";
import { midNameAtEnd, longerNamed, endingNote, dropUnbackedResizes } from "../src/lean_state.ts";
import { MENU_BY_ID } from "../src/menu.ts";
import { CONFIG } from "../src/config.ts";

const ans = (totals: Record<string, number>, unfinished = false): LeanStateAnswers =>
  ({ totals: Object.fromEntries(Object.entries(totals).map(([id, n]) => [id, { n, p: 1 }])), unfinished, endP: 1 });

test("applyTotals copies totals, removes zeros, keeps the rest", () => {
  const out = applyTotals(new Map([["fries_s", 1], ["cola_m", 2]]), ans({ fries_s: 3, cola_m: 0, coffee: 1 }));
  assert.deepEqual([...out], [["fries_s", 3], ["coffee", 1]]);
});

test("an unfinished segment stays open and is re-asked together with the next one", () => {
  const sent: LeanStateReq[] = [];
  const eng = new LeanStateEngine(CONFIG, (r) => sent.push(r));
  eng.speculate = false;
  eng.addSegment(" 2 bacon.", 0);
  eng.onResponse(sent[0]!.id, ans({}, true), 100);
  assert.deepEqual([...eng.cart], []);
  eng.addSegment(" Cheeseburgers.", 200);
  assert.equal(sent[1]!.text, " 2 bacon Cheeseburgers.");
  assert.deepEqual(sent[1]!.cart, []); // still asked against the committed order
  eng.onResponse(sent[1]!.id, ans({ bacon_cheese: 2 }), 300);
  assert.deepEqual([...eng.cart], [["bacon_cheese", 2]]);
  eng.addSegment(" And a coffee.", 400);
  assert.equal(sent[2]!.text, " And a coffee."); // the finished utterance was committed
  assert.deepEqual(sent[2]!.cart, [["bacon_cheese", 2]]);
});

test("midNameAtEnd: a half-said name, not a whole name, not a bare size word", () => {
  assert.equal(midNameAtEnd("2 bacon.")?.id, "bacon_cheese");
  assert.equal(midNameAtEnd("2 double cheese."), undefined);
  assert.equal(midNameAtEnd("make that a large"), undefined);
  assert.match(endingNote("orange juice, 2."), /ends with a number/);
  assert.equal(endingNote("a coffee."), "");
});

test("longerNamed: items whose names contain this item's name", () => {
  const ids = (id: string) => longerNamed(MENU_BY_ID.get(id)!).map((m) => m.id);
  assert.ok(ids("cola_m").includes("diet_cola_m"));
  assert.ok(ids("cola_l").includes("diet_cola_l")); // "large cola" inside "large diet cola"
  assert.ok(ids("cheeseburger").includes("bacon_cheese"));
  assert.deepEqual(ids("coffee"), []);
});

test("dropUnbackedResizes: an unnamed size only gains what the ordered size loses", () => {
  const cart: [string, number][] = [["fries_s", 1], ["diet_cola_m", 1]];
  const t = ans({ fries_s: 0, fries_l: 1, diet_cola_l: 1 }).totals; // "make that a large": two items claim it
  dropUnbackedResizes(cart, t, new Set());
  assert.deepEqual(Object.keys(t), ["fries_s", "fries_l"]);
  const named = ans({ diet_cola_l: 1 }).totals; // "a large diet coke": named, so it is a new order
  dropUnbackedResizes(cart, named, new Set(["diet_cola_l"]));
  assert.deepEqual(Object.keys(named), ["diet_cola_l"]);
});

test("isOrderDone: closing phrases end the order, order content does not", () => {
  for (const s of ["that's it", "That'll be all, thanks", "that is all", "that's everything", "I'm good", "that's all I need"]) assert.ok(isOrderDone(s), s);
  for (const s of ["two cheeseburgers", "a large coke", "that's all the fries I want"]) assert.ok(!isOrderDone(s), s);
});
