import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, appendFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG } from "./config.ts";
import { MENU } from "./menu.ts";
import { envFromProcess } from "./jev.ts";
import { loadDotenv } from "./env.ts";
import { Limits, limitCfgFromEnv, type Denied } from "./limits.ts";
import { listSessions, readSession, isSessionFile, cleanRecorded, isRecordedAudio } from "./sessions.ts";
import { mintTempKey, sonioxMasterKey, sonioxTerms, SonioxConfigError } from "./soniox.ts";
import { estimate as estimateNaive, costUSD } from "./naive.ts";
import { estimateQuestionsDecomp } from "./questions_decomp.ts";
import { estimateLeanState } from "./lean_state.ts";
import { estimateQuestionsLeanState } from "./questions_lean_state.ts";
import { estimateOp } from "./minimum_state.ts";

/** The selectable approaches. Each request names its own (field "estimator"); the UI switches at runtime. */
export const ESTIMATORS = [
  { id: "lean_state", label: "lean_state", desc: "One question per candidate item: how many in total after the utterance. Unfinished utterances stay open (default)" },
  { id: "questions_lean_state", label: "questions_lean_state", desc: "Like lean_state, but the model only says what each item does (add N / set to N / remove / replaced / takes over); code does the sums" },
  { id: "minimum_state", label: "minimum_state", desc: "Fragment to one operation (add/set/cancel/fix); applied by a reducer" },
  { id: "questions_decomp", label: "questions_decomp", desc: "Whole utterance, per-item quantity split into first/fixed/added/swapped/cancel" },
  { id: "naive", label: "naive", desc: "Whole utterance, per-item quantity re-estimated every time" },
] as const;
type EstId = (typeof ESTIMATORS)[number]["id"];
const isEst = (v: unknown): v is EstId => ESTIMATORS.some((e) => e.id === v);

loadDotenv();
const env = envFromProcess();
const ESTIMATOR: EstId = isEst(process.env.ESTIMATOR) ? process.env.ESTIMATOR : "lean_state"; // default approach shown in the UI
const MINIMUM_STATE_REPLACE = process.env.MINIMUM_STATE_REPLACE !== "0"; // swaps ("make that a large") need the replace op
const PORT = Number(process.env.PORT ?? 3001);
const LCFG = limitCfgFromEnv();
const L = new Limits(LCFG, { budgetFile: process.env.BUDGET_FILE ?? fileURLToPath(new URL("../logs/budget.json", import.meta.url)), secret: process.env.SESSION_SECRET });
const deny = (res: ServerResponse, d: Denied) => json(res, d.status, d.body);
/** One JSON line per request (logs/requests.jsonl). Headers and keys are never recorded. */
const LOG_DIR = fileURLToPath(new URL("../logs/", import.meta.url));
async function logReq(rec: Record<string, unknown>) {
  if (!LCFG.saveLogs) return; // in public mode the utterance text is not saved
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(LOG_DIR + "requests.jsonl", JSON.stringify({ ts: new Date().toISOString(), mock: env.mock, ...rec }) + "\n");
  } catch { /* a logging failure does not stop the request */ }
}
const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css", ".json": "application/json",
};

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Allow only requests whose Origin header matches Host (same origin) */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin, host = req.headers.host;
  try { return !!origin && !!host && new URL(origin).host === host; } catch { return false; }
}

/** The request body, or null once it passes `max` bytes (the caller answers 413). */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > max) return null; chunks.push(c as Buffer); }
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const ctx = L.begin(req); // session from a signed cookie (issued if missing). Static files also get the cookie
    if (ctx.setCookie && (url.pathname === "/" || url.pathname.startsWith("/api/"))) res.setHeader("set-cookie", ctx.setCookie);
    if (req.method === "POST" && url.pathname === "/api/estimate") {
      const raw = await readBody(req, 20000); if (!raw) return json(res, 413, { error: "too large" });
      const { transcript, estimator: est } = JSON.parse(raw.toString("utf8") || "{}") as { transcript?: string; estimator?: string };
      if (typeof transcript !== "string") return json(res, 400, { error: "transcript required" });
      const which = est === "questions_decomp" ? "questions_decomp" : est === undefined || est === "naive" ? "naive" : null;
      if (!which) return json(res, 400, { error: "estimator must be naive or questions_decomp for /api/estimate" });
      if (!transcript.trim()) return json(res, 200, { items: [], usage: { input_tokens: 0 }, latencyMs: 0, mock: env.mock });
      if (transcript.length > LCFG.MAX_PROCESSED_CHARS) return json(res, 400, { error: "text too long" });
      const dn = L.checkSegment(ctx); if (dn) return deny(res, dn);
      const r: any = await (which === "questions_decomp" ? estimateQuestionsDecomp : estimateNaive)(transcript, env);
      if (r.usage) L.addCost(costUSD(r.usage));
      void logReq({ mode: which, text: transcript, latencyMs: r.latencyMs, cached: r.cached, usage: r.usage,
        items: (r.items ?? []).filter((i: any) => i.men >= 0.3 || i.qty).map((i: any) => ({ id: i.id, men: i.men, qty: i.qty, qtyProb: i.qtyProb, positive: i.positive })) });
      return json(res, 200, r);
    }
    if (req.method === "POST" && url.pathname === "/api/order") {
      // Order submit (demo: only written to a file). Same origin only. Headers and keys are not saved.
      if (!sameOrigin(req)) return json(res, 403, { error: "same-origin only" });
      const dn = L.checkOrder(ctx); if (dn) return deny(res, dn);
      if (!LCFG.saveLogs) { req.resume(); return json(res, 200, { ok: true, saved: false }); } // in public mode only count, do not save
      const raw = await readBody(req, 200_000); if (!raw) return json(res, 413, { error: "too large" });
      let body: any;
      try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: "invalid json" }); }
      if (!Array.isArray(body?.cart) || !body.cart.length) return json(res, 400, { error: "cart required" });
      const cart = body.cart.slice(0, 200).map((x: any) => ({ id: String(x?.id ?? "").slice(0, 80), name: String(x?.name ?? "").slice(0, 120), qty: Number(x?.qty) || 0 }));
      const rec = { savedAt: new Date().toISOString(), asr: body.asr === "soniox" ? "soniox" : "chrome", cart, transcript: typeof body.transcript === "string" ? body.transcript.slice(0, 20000) : "" };
      const dir = fileURLToPath(new URL("../logs/orders/", import.meta.url));
      await mkdir(dir, { recursive: true });
      const name = `${rec.savedAt.replace(/[:.]/g, "-")}.json`;
      await writeFile(dir + name, JSON.stringify(rec, null, 1));
      return json(res, 200, { ok: true, file: name });
    }
    if (req.method === "POST" && url.pathname === "/api/session-log") {
      // Same origin only (it is reachable over the tailnet). Headers and keys are not saved. Body up to 2 MB.
      if (!sameOrigin(req)) return json(res, 403, { error: "same-origin only" });
      if (!LCFG.saveLogs) { req.resume(); return json(res, 200, { ok: true, saved: false }); }
      const raw = await readBody(req, 2 * 1024 * 1024); if (!raw) return json(res, 413, { error: "too large (max 2MB)" });
      let body: any;
      try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: "invalid json" }); }
      if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.log)) return json(res, 400, { error: "log array required" });
      const reason = ["start", "reset", "unload", "order"].includes(body.reason) ? body.reason : null;
      if (!reason) return json(res, 400, { error: "reason must be start|reset|unload|order" });
      const rec = { savedAt: new Date().toISOString(), reason, asr: body.asr === "soniox" ? "soniox" : "chrome", note: typeof body.note === "string" ? body.note.slice(0, 2000) : "",
        exportedAt: body.exportedAt, model: body.model, estimator: body.estimator, cart: body.cart, processed: body.processed, config: body.config, log: body.log };
      const dir = fileURLToPath(new URL("../logs/sessions/", import.meta.url));
      await mkdir(dir, { recursive: true });
      const name = `${rec.savedAt.replace(/[:.]/g, "-")}_${reason}.json`;
      await writeFile(dir + name, JSON.stringify(rec, null, 1));
      return json(res, 200, { ok: true, file: name });
    }
    if (req.method === "POST" && url.pathname === "/api/segment") {
      const raw = await readBody(req, 60000); if (!raw) return json(res, 413, { error: "too large" });
      const body = JSON.parse(raw.toString("utf8") || "{}") as { cart?: [string, number][]; processed?: string; text?: string; spec?: boolean; variant?: string };
      const { cart, processed, text } = body;
      if (typeof text !== "string" || !text.trim() || !Array.isArray(cart)) return json(res, 400, { error: "cart and text required" });
      if (text.length > LCFG.MAX_SEGMENT_CHARS || (processed ?? "").length > LCFG.MAX_PROCESSED_CHARS) return json(res, 400, { error: "text too long" });
      const dn = L.checkSegment(ctx); if (dn) return deny(res, dn);
      const t0 = Date.now();
      const variant = body.variant === "questions_lean_state" ? "questions_lean_state" : "lean_state";
      const r = variant === "questions_lean_state" ? await estimateQuestionsLeanState(cart, text, env) : await estimateLeanState(cart, text, env, { before: (processed ?? "").slice(-300) });
      L.addCost(costUSD(r.usage)); // the budget uses the real cost (usage.cost, or input tokens x price if missing)
      void logReq({ mode: variant, spec: body.spec === true, cart, processed: processed ?? "", text, ans: r.ans, candidates: r.candMode === "all" ? "all" : r.candidates, candMode: r.candMode, latencyMs: r.latencyMs, wallMs: Date.now() - t0, cached: r.cached, usage: r.usage });
      return json(res, 200, r);
    }
    if (req.method === "POST" && url.pathname === "/api/op") {
      const raw = await readBody(req, 20000); if (!raw) return json(res, 413, { error: "too large" });
      const { tail } = JSON.parse(raw.toString("utf8") || "{}") as { tail?: string };
      if (typeof tail !== "string" || !tail.trim()) return json(res, 400, { error: "tail required" });
      const dn = L.checkSegment(ctx); if (dn) return deny(res, dn);
      try {
        const r: any = await estimateOp(tail, env, { replace: MINIMUM_STATE_REPLACE });
        if (r.usage) L.addCost(costUSD(r.usage));
        void logReq({ mode: "minimum_state", text: tail, op: r.op, item: r.item, qty: r.qty, from: r.from, complete: r.complete, latencyMs: r.latencyMs, cached: r.cached, usage: r.usage });
        return json(res, 200, r);
      } catch (e: any) {
        if (e?.status === 429) return json(res, 429, { error: "rate limited", retryAfterMs: e.retryAfterMs });
        throw e;
      }
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/recorded")) {
      // Save a recorded test case (JSON) or its audio (webm) under data/recorded/. Same-origin only, off in public mode, 10 MB cap, strict names.
      if (process.env.PUBLIC === "1") return json(res, 403, { error: "disabled in public mode" });
      if (!sameOrigin(req)) return json(res, 403, { error: "same-origin only" });
      const dir = fileURLToPath(new URL("../data/recorded/", import.meta.url));
      const buf = await readBody(req, 10 * 1024 * 1024); if (!buf) return json(res, 413, { error: "too large (max 10MB)" });
      await mkdir(dir, { recursive: true });
      if (url.pathname === "/api/recorded") {
        let body: any; try { body = JSON.parse(buf.toString("utf8")); } catch { return json(res, 400, { error: "invalid json" }); }
        const c = cleanRecorded(body); if (!c) return json(res, 400, { error: "invalid test case" });
        const name = `${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
        await writeFile(dir + name, JSON.stringify({ ...c, id: "rec_" + name.slice(0, -5) }, null, 1));
        return json(res, 200, { ok: true, file: name });
      }
      const f = decodeURIComponent(url.pathname.slice("/api/recorded/".length));
      if (!isRecordedAudio(f)) return json(res, 400, { error: "bad file name" });
      await writeFile(dir + f, buf);
      return json(res, 200, { ok: true, file: f, bytes: buf.length });
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/sessions")) {
      // Read-only listing of saved session logs. Off in public mode (those logs hold what people said).
      if (process.env.PUBLIC === "1") return json(res, 403, { error: "disabled in public mode" });
      const dir = fileURLToPath(new URL("../logs/sessions/", import.meta.url));
      if (url.pathname === "/api/sessions") return json(res, 200, { sessions: await listSessions(dir) });
      const file = decodeURIComponent(url.pathname.slice("/api/sessions/".length));
      const data = isSessionFile(file) ? await readSession(dir, file) : null;
      return data ? json(res, 200, data) : json(res, 404, { error: "not found" });
    }
    if (req.method === "GET" && url.pathname === "/api/eval-results") {
      // Read-only: serves the saved results of the last offline eval run. The browser can never start a (paid) eval.
      try { return json(res, 200, JSON.parse(await readFile(new URL("../logs/eval/latest.json", import.meta.url), "utf8"))); }
      catch { return json(res, 200, { results: {}, empty: true }); }
    }
    if (req.method === "GET" && url.pathname === "/api/config") {
      // the key is never returned
      return json(res, 200, { estimator: ESTIMATOR, estimators: ESTIMATORS, minimumStateReplace: MINIMUM_STATE_REPLACE, brand: "Ember & Bun", menu: MENU.map((m) => ({ id: m.id, name: m.name, category: m.category, aliases: m.aliases, price: m.price })), config: CONFIG, menuCount: MENU.length, mock: env.mock, model: env.model,
        endpoint: env.mock ? "mock" : env.baseURL ?? "https://api.typesafe.ai",
        soniox: { configured: !!sonioxMasterKey(), model: CONFIG.SONIOX_MODEL, terms: sonioxTerms() }, limits: L.status(ctx) });
    }
    if (req.method === "GET" && url.pathname === "/api/soniox-key") {
      // return only the temporary key (the long-lived key is never returned or logged)
      const dn = L.checkKey(ctx); if (dn) return deny(res, dn);
      try {
        const k = await mintTempKey();
        L.commitKey(ctx);
        res.setHeader("cache-control", "no-store");
        return json(res, 200, { apiKey: k.apiKey, expiresAt: k.expiresAt, wsUrl: CONFIG.SONIOX_WS_URL, model: CONFIG.SONIOX_MODEL });
      } catch (e: any) {
        if (e instanceof SonioxConfigError) return json(res, e.status, { error: e.message });
        return json(res, 502, { error: "Failed to issue a Soniox temporary key" });
      }
    }
    if (req.method === "GET") {
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = join(PUBLIC, normalize(rel).replace(/^(\.\.[/\\])+/, ""));
      if (!file.startsWith(PUBLIC)) return json(res, 403, { error: "forbidden" });
      const body = await readFile(file);
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      return res.end(body);
    }
    json(res, 404, { error: "not found" });
  } catch (e: any) {
    if (e?.code === "ENOENT") return json(res, 404, { error: "not found" });
    console.error(e);
    json(res, 500, { error: String(e?.message ?? e) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`http://localhost:${PORT}  ${env.mock ? "[MOCK mode: not the real Jev]" : `model=${env.model} base=${env.baseURL ?? "https://api.typesafe.ai"}`}`);
});
