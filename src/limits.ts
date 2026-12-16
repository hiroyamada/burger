// Usage limits for public hosting: (1) a daily budget (JST day) (2) visitor sessions (signed cookie) (3) a sliding window per IP.
// State is in memory (only the budget is persisted, in logs/budget.json). Keys and utterance text are not handled here.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { IncomingMessage } from "node:http";
import { LIMIT_DEFAULTS, type LimitDefaults } from "./config.ts";

export interface LimitCfg extends LimitDefaults { enabled: boolean; public: boolean; trustProxy: boolean; saveLogs: boolean }

const num = (v: string | undefined, d: number) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) ? n : d; };
const flag = (v: string | undefined) => v === "1" || v === "on" || v === "true";

/** Overridden by environment variables. LIMITS=on|off (default: on when NODE_ENV=production or PUBLIC=1) */
export function limitCfgFromEnv(env: NodeJS.ProcessEnv = process.env): LimitCfg {
  const pub = flag(env.PUBLIC), d = LIMIT_DEFAULTS;
  const enabled = env.LIMITS != null && env.LIMITS !== "" ? flag(env.LIMITS) : env.NODE_ENV === "production" || pub;
  const saveLogs = env.SAVE_LOGS != null && env.SAVE_LOGS !== "" ? flag(env.SAVE_LOGS) : !pub;
  return {
    enabled, public: pub, trustProxy: flag(env.TRUST_PROXY), saveLogs,
    DAILY_BUDGET_USD: num(env.DAILY_BUDGET_USD, d.DAILY_BUDGET_USD), SONIOX_USD_PER_HOUR: num(env.SONIOX_USD_PER_HOUR, d.SONIOX_USD_PER_HOUR),
    SONIOX_RESERVE_S: num(env.SONIOX_RESERVE_S, d.SONIOX_RESERVE_S),
    SESSION_MIC_MIN: num(env.SESSION_MIC_MIN, d.SESSION_MIC_MIN), SESSION_ORDERS: num(env.SESSION_ORDERS, d.SESSION_ORDERS),
    SESSION_SEGMENTS: num(env.SESSION_SEGMENTS, d.SESSION_SEGMENTS), MAX_UTTERANCE_S: num(env.MAX_UTTERANCE_S, d.MAX_UTTERANCE_S),
    IP_SESSIONS_PER_H: num(env.IP_SESSIONS_PER_H, d.IP_SESSIONS_PER_H), IP_SEGMENTS_PER_H: num(env.IP_SEGMENTS_PER_H, d.IP_SEGMENTS_PER_H),
    IP_KEYS_PER_H: num(env.IP_KEYS_PER_H, d.IP_KEYS_PER_H),
    MAX_SEGMENT_CHARS: num(env.MAX_SEGMENT_CHARS, d.MAX_SEGMENT_CHARS), MAX_PROCESSED_CHARS: num(env.MAX_PROCESSED_CHARS, d.MAX_PROCESSED_CHARS),
  };
}

/** Date in UTC+9 as YYYY-MM-DD */
export const jstDay = (t: number) => new Date(t + 9 * 3600_000).toISOString().slice(0, 10);

/** Sliding window (hit times per key) */
export class SlidingWindows {
  private m = new Map<string, number[]>();
  constructor(private windowMs = 3600_000) {}
  private prune(k: string, t: number) { const a = (this.m.get(k) ?? []).filter((x) => x > t - this.windowMs); if (a.length) this.m.set(k, a); else this.m.delete(k); return a; }
  /** Record and return true if under the limit */
  hit(k: string, limit: number, t: number): boolean {
    const a = this.prune(k, t);
    if (a.length >= limit) return false;
    a.push(t); this.m.set(k, a);
    if (this.m.size > 20000) for (const key of [...this.m.keys()].slice(0, 5000)) this.prune(key, t);
    return true;
  }
  remaining(k: string, limit: number, t: number) { return Math.max(0, limit - this.prune(k, t).length); }
}

/** Signed cookie value: <sid>.<hmac> */
export function signSid(sid: string, secret: string) { return `${sid}.${createHmac("sha256", secret).update(sid).digest("base64url")}`; }
export function verifySid(v: string | undefined, secret: string): string | null {
  if (!v) return null;
  const i = v.lastIndexOf("."); if (i < 1) return null;
  const sid = v.slice(0, i), want = Buffer.from(signSid(sid, secret)), got = Buffer.from(v);
  return want.length === got.length && timingSafeEqual(want, got) && /^[0-9a-f]{32}$/.test(sid) ? sid : null;
}
const parseCookie = (h: string | undefined, name: string) => (h ?? "").split(/;\s*/).map((p) => p.split("=")).find((p) => p[0] === name)?.slice(1).join("=");

/** Client IP. X-Forwarded-For (the rightmost value, added by the proxy) is used only when TRUST_PROXY=1 */
export function clientIp(req: Pick<IncomingMessage, "headers" | "socket">, trustProxy: boolean): string {
  if (trustProxy) {
    const x = req.headers["x-forwarded-for"], s = (Array.isArray(x) ? x.join(",") : x ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    if (s.length) return s[s.length - 1]!;
  }
  return req.socket?.remoteAddress ?? "unknown";
}

export interface Denied { status: number; body: { error: "daily_budget" | "session_limit" | "ip_limit"; reason?: string } }
interface Sess { id: string; segments: number; orders: number; micMs: number; micUntil: number; lastSegment: number; uttStart: number; seen: number }
export interface Ctx { ip: string; sess: Sess | null; setCookie?: string; ipDenied?: Denied }

export class Limits {
  readonly cfg: LimitCfg;
  readonly secret: string;
  private now: () => number;
  private file: string;
  private win = new SlidingWindows();
  private sessions = new Map<string, Sess>();
  private b: { day: string; usd: number };
  constructor(cfg: LimitCfg, o: { now?: () => number; budgetFile: string; secret?: string; warn?: (m: string) => void }) {
    this.cfg = cfg; this.now = o.now ?? Date.now; this.file = o.budgetFile;
    if (o.secret) this.secret = o.secret; else { this.secret = randomBytes(32).toString("hex"); if (cfg.enabled) (o.warn ?? console.warn)("[limits] SESSION_SECRET is not set; using a random per-process value (sessions are invalidated on restart)"); }
    this.b = this.load();
  }
  private load() {
    try { const d = JSON.parse(readFileSync(this.file, "utf8")); if (typeof d.day === "string" && typeof d.usd === "number") return { day: d.day, usd: d.usd }; } catch { /* missing or broken */ }
    return { day: jstDay(this.now()), usd: 0 };
  }
  private roll() { const d = jstDay(this.now()); if (d !== this.b.day) { this.b = { day: d, usd: 0 }; this.save(); } }
  private save() {
    try { mkdirSync(dirname(this.file), { recursive: true }); const tmp = `${this.file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(this.b)); renameSync(tmp, this.file); } catch { /* keep running even if persisting fails */ }
  }
  // ---- budget ----
  addCost(usd: number) { if (!(usd > 0)) return; this.roll(); this.b.usd += usd; this.save(); }
  get spentUsd() { this.roll(); return this.b.usd; }
  get dailyExhausted() { return this.cfg.enabled && this.spentUsd >= this.cfg.DAILY_BUDGET_USD; }
  private budgetDenied(): Denied | null { return this.dailyExhausted ? { status: 429, body: { error: "daily_budget" } } : null; }
  // ---- sessions ----
  begin(req: Pick<IncomingMessage, "headers" | "socket">): Ctx {
    const t = this.now(), ip = clientIp(req, this.cfg.trustProxy);
    if (!this.cfg.enabled) return { ip, sess: null };
    const sid = verifySid(parseCookie(req.headers.cookie, "dt_sid"), this.secret);
    if (sid) {
      let s = this.sessions.get(sid);
      if (!s) { s = this.fresh(sid, t); this.sessions.set(sid, s); }
      s.seen = t; return { ip, sess: s };
    }
    if (!this.win.hit(`sess:${ip}`, this.cfg.IP_SESSIONS_PER_H, t)) return { ip, sess: null, ipDenied: { status: 429, body: { error: "ip_limit", reason: "sessions" } } };
    const id = randomBytes(16).toString("hex"), s = this.fresh(id, t);
    if (this.sessions.size > 50000) for (const [k, v] of this.sessions) if (v.seen < t - 3600_000) this.sessions.delete(k);
    this.sessions.set(id, s);
    const secure = this.cfg.public && this.cfg.trustProxy ? "; Secure" : "";
    return { ip, sess: s, setCookie: `dt_sid=${signSid(id, this.secret)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400${secure}` };
  }
  private fresh(id: string, t: number): Sess { return { id, segments: 0, orders: 0, micMs: 0, micUntil: 0, lastSegment: 0, uttStart: 0, seen: t }; }
  private chargeMic(s: Sess, t: number, until: number) {
    const from = Math.max(s.micUntil, t), ms = until - from;
    if (ms > 0) { s.micMs += ms; this.addCost((ms / 3600_000) * this.cfg.SONIOX_USD_PER_HOUR); }
    s.micUntil = Math.max(s.micUntil, until);
  }
  private common(c: Ctx): Denied | null {
    if (!this.cfg.enabled) return null;
    return this.budgetDenied() ?? c.ipDenied ?? (c.sess ? null : { status: 429, body: { error: "session_limit" } });
  }
  /** Before /api/segment. null if allowed */
  checkSegment(c: Ctx): Denied | null {
    if (!this.cfg.enabled) return null;
    const d = this.common(c); if (d) return d;
    const t = this.now(), s = c.sess!, cap = this.cfg;
    if (!this.win.hit(`seg:${c.ip}`, cap.IP_SEGMENTS_PER_H, t)) return { status: 429, body: { error: "ip_limit", reason: "segments" } };
    if (s.segments >= cap.SESSION_SEGMENTS) return { status: 429, body: { error: "session_limit", reason: "segments" } };
    if (s.micMs >= cap.SESSION_MIC_MIN * 60_000) return { status: 429, body: { error: "session_limit", reason: "mic" } };
    if (t - s.lastSegment > 3000) s.uttStart = t; // a gap of 3 s or more starts a new utterance
    if (t - s.uttStart > (cap.MAX_UTTERANCE_S + 10) * 1000) return { status: 429, body: { error: "session_limit", reason: "utterance" } };
    s.lastSegment = t; s.segments++;
    if (t > s.micUntil) this.chargeMic(s, t, t + 10_000); // speech without a key issued (Chrome speech recognition, etc.) is also counted, conservatively
    return null;
  }
  /** Before /api/soniox-key (charging happens in commitKey) */
  checkKey(c: Ctx): Denied | null {
    if (!this.cfg.enabled) return null;
    const d = this.common(c); if (d) return d;
    const t = this.now(), s = c.sess!;
    if (!this.win.hit(`key:${c.ip}`, this.cfg.IP_KEYS_PER_H, t)) return { status: 429, body: { error: "ip_limit", reason: "keys" } };
    if (s.micMs >= this.cfg.SESSION_MIC_MIN * 60_000) return { status: 429, body: { error: "session_limit", reason: "mic" } };
    return null;
  }
  /** A temporary key was issued: count the reserved audio time (SONIOX_RESERVE_S). A re-issue counts only the part that does not overlap */
  commitKey(c: Ctx) { if (this.cfg.enabled && c.sess) { const t = this.now(); this.chargeMic(c.sess, t, t + this.cfg.SONIOX_RESERVE_S * 1000); } }
  checkOrder(c: Ctx): Denied | null {
    if (!this.cfg.enabled) return null;
    const d = this.common(c); if (d) return d;
    if (c.sess!.orders >= this.cfg.SESSION_ORDERS) return { status: 429, body: { error: "session_limit", reason: "orders" } };
    c.sess!.orders++; return null;
  }
  /** For /api/config (no secrets) */
  status(c: Ctx) {
    const cf = this.cfg, s = c.sess, t = this.now();
    return {
      enabled: cf.enabled, public: cf.public, dailyExhausted: this.dailyExhausted, maxUtteranceS: cf.MAX_UTTERANCE_S, saveLogs: cf.saveLogs,
      remaining: cf.enabled && s ? {
        micSec: Math.max(0, Math.round((cf.SESSION_MIC_MIN * 60_000 - s.micMs) / 1000)), orders: Math.max(0, cf.SESSION_ORDERS - s.orders), segments: Math.max(0, cf.SESSION_SEGMENTS - s.segments),
        ipSegmentsPerH: this.win.remaining(`seg:${c.ip}`, cf.IP_SEGMENTS_PER_H, t), ipKeysPerH: this.win.remaining(`key:${c.ip}`, cf.IP_KEYS_PER_H, t), ipSessionsPerH: this.win.remaining(`sess:${c.ip}`, cf.IP_SESSIONS_PER_H, t),
      } : null,
    };
  }
}
