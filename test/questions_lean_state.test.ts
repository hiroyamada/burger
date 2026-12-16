import { test } from "node:test";
import assert from "node:assert/strict";
import { applyChanges, type Change } from "../src/questions_lean_state.ts";

const a = (c: string, extra: Partial<Change> = {}): Change => ({ c, p: 1, ...extra });
const qty = (t: Record<string, { n: number }>) => Object.fromEntries(Object.entries(t).map(([id, v]) => [id, v.n]));

test("add, set and remove are done in code from the number that was said", () => {
  const out = applyChanges([["cheeseburger", 2], ["fries_m", 1], ["cola_m", 1]], { cheeseburger: a("add_3"), fries_m: a("set_4"), cola_m: a("remove"), coffee: a("add_1"), cookie: a("none") });
  assert.deepEqual(qty(out), { cheeseburger: 5, fries_m: 4, cola_m: 0, coffee: 1 });
});

test("a replacement moves the whole quantity to the item that takes over", () => {
  const out = applyChanges([["cola_m", 2]], { cola_m: a("replaced"), lemonade_m: a("takes") });
  assert.deepEqual(qty(out), { cola_m: 0, lemonade_m: 2 });
});

test("quantity is never created or lost: a one-sided replacement changes nothing", () => {
  assert.deepEqual(qty(applyChanges([["fries_m", 2]], { fries_m: a("keep"), diet_cola_l: a("takes") })), {});
  assert.deepEqual(qty(applyChanges([["fries_s", 1]], { fries_s: a("replaced"), nuggets_6: a("none"), nuggets_10: a("none") })), {});
});

test("a change of size takes only from the other sizes of the same item", () => {
  // "make that a large": the fries and the cola both answered "replaced", but Large Fries can only take over from fries
  const out = applyChanges([["fries_m", 2], ["diet_cola_m", 1]], { fries_m: a("replaced"), diet_cola_m: a("replaced"), fries_l: a("takes") });
  assert.deepEqual(qty(out), { fries_m: 0, fries_l: 2 });
});

test("when no item answers 'takes', the item whose runner-up answer was 'takes' receives the quantity", () => {
  // "make the large fries medium" with Medium Fries already in the order: it answered "keep"
  const out = applyChanges([["fries_m", 1], ["fries_l", 2]], { fries_l: a("replaced"), fries_m: a("keep", { second: "takes", takesP: 0.2 }), fries_s: a("none", { second: "add_1" }) });
  assert.deepEqual(qty(out), { fries_l: 0, fries_m: 3 });
});
