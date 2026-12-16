import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTimeline, timelineStats, revisedWords, statsLine } from "../public/timeline.js";
import { isSessionFile, listSessions, readSession } from "../src/sessions.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Soniox-style log: mic at ms=1000 (audio clock 0), words with audio start/end, one endpoint, one send/answer/commit
const log: any[] = [
  { ms: 1000, kind: "mic", on: true },
  { ms: 1400, kind: "interim", text: "two" },
  { ms: 1900, kind: "interim", text: "two cheese" },
  { ms: 2000, kind: "interim", text: "to cheeseburgers" }, // revises "two"
  { ms: 1500, kind: "tok", text: " two", startMs: 200, endMs: 450, audioMs: 520 },
  { ms: 2200, kind: "tok", text: " cheese", startMs: 500, endMs: 800, audioMs: 900 },
  { ms: 2300, kind: "tok", text: "burgers", startMs: 800, endMs: 1100, audioMs: 1180 },
  { ms: 3000, kind: "tok", text: " and", startMs: 1900, endMs: 2100, audioMs: 2150 }, // 800ms pause before "and"
  { ms: 3100, kind: "endpoint", segKind: "endpoint", audioMs: 2300 },
  { ms: 3150, kind: "final", src: "soniox-endpoint", text: "two cheeseburgers and" },
  { ms: 3200, kind: "send", spec: false, id: 1, text: "two cheeseburgers and" },
  { ms: 3500, kind: "answer", id: 1, latencyMs: 300 },
  { ms: 3510, kind: "commit", text: "two cheeseburgers and", finalToCommitMs: 360, diff: "+Cheeseburger x2" },
];

test("revisedWords counts changed or dropped words only", () => {
  assert.equal(revisedWords("two cheese", "two cheeseburgers"), 1);
  assert.equal(revisedWords("two", "two cheese"), 0);
  assert.equal(revisedWords("two cheese", "to cheeseburgers"), 2);
});

test("buildTimeline merges sub-word tokens into words and computes pauses from audio times", () => {
  const tl = buildTimeline(log);
  assert.deepEqual(tl.words.map((w) => w.text), ["two", "cheeseburgers", "and"]);
  assert.equal(tl.words[0].t, 200); assert.equal(tl.words[1].t, 500); assert.equal(tl.words[1].end, 1100);
  assert.deepEqual(tl.pauses.map((p) => p.ms), [50, 800]);
  assert.ok(tl.markers.some((m) => m.kind === "endpoint") && tl.markers.some((m) => m.kind === "commit"));
});

test("timelineStats: rate, pauses, endpoints, latencies, revisions", () => {
  const s = timelineStats(log);
  assert.equal(s.words, 3);
  assert.ok(Math.abs(s.wordsPerMin - (3 / 1.9) * 60) < 1e-6); // 200ms .. 2100ms
  assert.equal(s.pauseMean, 425); assert.equal(s.pauseP90, 800); assert.equal(s.longPauses, 1);
  assert.equal(s.endpoints, 1);
  assert.ok(Math.abs(s.audioToFinalMean - (70 + 100 + 80 + 50) / 4) < 1e-9);
  assert.equal(s.finalToCommitMean, 360);
  assert.equal(s.revisedWords, 2 + 0 + 0); // "two cheese" -> "to cheeseburgers": 2 words revised
  assert.match(statsLine(s), /3 words/);
});

test("timelineStats on an empty log does not throw", () => {
  const s = timelineStats([]); assert.equal(s.words, 0); assert.ok(Number.isNaN(s.wordsPerMin));
  assert.ok(statsLine(s).includes("0 words"));
});

test("Chrome-style words without times use receive time and are flagged approximate", () => {
  const tl = buildTimeline([{ ms: 0, kind: "mic", on: true }, { ms: 500, kind: "tok", text: " can" }, { ms: 900, kind: "tok", text: " I" }]);
  assert.ok(tl.words.every((w) => w.approx)); assert.deepEqual(tl.words.map((w) => w.t), [500, 900]);
});

test("isSessionFile accepts only server-written names (no path traversal)", () => {
  assert.ok(isSessionFile("2026-12-11T06-37-15-811Z_unload.json"));
  assert.ok(isSessionFile("2026-12-11T06-37-15-811Z_order.json"));
  for (const bad of ["../.env", "../../etc/passwd", "2026-12-11T06-37-15-811Z_unload.json/../x", "a/b.json", "2026-12-11T06-37-15-811Z_evil.json", "2026-12-11T06-37-15-811Z_unload.json\0", "..%2f.env", "", ".env", "x.json", "2026-12-11T06-37-15-811Z_start.jsonx", undefined, 5])
    assert.ok(!isSessionFile(bad as any), String(bad));
});

test("listSessions / readSession only expose valid files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sess-")) + "/";
  writeFileSync(dir + "2026-12-11T06-37-15-811Z_start.json", JSON.stringify({ log: [] }));
  writeFileSync(dir + "secret.json", "{}");
  assert.deepEqual((await listSessions(dir)).map((x) => x.name), ["2026-12-11T06-37-15-811Z_start.json"]);
  assert.deepEqual(await readSession(dir, "2026-12-11T06-37-15-811Z_start.json"), { log: [] });
  assert.equal(await readSession(dir, "secret.json"), null); assert.equal(await readSession(dir, "../x"), null);
});
