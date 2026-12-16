// Read-only access to the saved session logs (logs/sessions/*.json). Filenames are validated strictly: only names the server itself writes are accepted.
import { readdir, readFile, stat } from "node:fs/promises";

/** `<ISO timestamp with : and . replaced by ->_<reason>.json`, exactly as written by POST /api/session-log. No slashes, dots or other characters can pass. */
const NAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(start|reset|unload|order)\.json$/;
export const isSessionFile = (name: unknown): name is string => typeof name === "string" && name.length <= 64 && NAME_RE.test(name);

export async function listSessions(dir: string) {
  let names: string[] = [];
  try { names = (await readdir(dir)).filter(isSessionFile); } catch { return []; }
  const out = [];
  for (const name of names.sort().reverse().slice(0, 200)) {
    try { out.push({ name, size: (await stat(dir + name)).size, reason: name.split("_")[1]!.replace(".json", "") }); } catch { /* vanished */ }
  }
  return out;
}

export async function readSession(dir: string, name: string): Promise<unknown | null> {
  if (!isSessionFile(name)) return null;
  try { return JSON.parse(await readFile(dir + name, "utf8")); } catch { return null; }
}

/** Audio files saved next to a recorded case: `<ISO timestamp with - >.webm`. */
export const isRecordedAudio = (name: unknown): name is string => typeof name === "string" && name.length <= 64 && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.webm$/.test(name);

/** Validate a recorded test case coming from the browser; returns only the fields we keep. */
export function cleanRecorded(b: any) {
  if (!b || typeof b !== "object" || !Array.isArray(b.expected) || !Array.isArray(b.msgs) || b.msgs.length > 20000) return null;
  const expected = b.expected.filter((e: any) => e && typeof e.id === "string" && /^[a-z0-9_]{1,40}$/.test(e.id) && Number.isInteger(e.qty) && e.qty >= 1 && e.qty <= 12).map((e: any) => ({ id: e.id, qty: e.qty }));
  if (!expected.length) return null;
  const num = (x: any) => (Number.isFinite(x) ? x : 0);
  const msgs = b.msgs.map((m: any) => ({ t: num(m.t), audioMs: num(m.audioMs), tokens: (Array.isArray(m.tokens) ? m.tokens : []).slice(0, 200).map((t: any) => ({ text: String(t.text ?? "").slice(0, 80), start_ms: num(t.start_ms), end_ms: num(t.end_ms), ...(Number.isFinite(t.confidence) ? { confidence: t.confidence } : {}), is_final: !!t.is_final })) }));
  return { category: "recorded", utterance: String(b.utterance ?? "").slice(0, 2000), expected, note: String(b.note ?? "").slice(0, 2000), asr: "soniox", msgs, audio: typeof b.audio === "string" && isRecordedAudio(b.audio) ? b.audio : undefined };
}
