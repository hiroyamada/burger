// Server-side helpers for Soniox. The long-lived key (SONIOX_API_KEY in .env) never leaves this module (and is never logged).
import { CONFIG } from "./config.ts";
import { MENU } from "./menu.ts";

export class SonioxConfigError extends Error { constructor(msg: string, public status = 503) { super(msg); } }

/** The long-lived key. null if unset or REPLACE_ME */
export function sonioxMasterKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const k = (env.SONIOX_API_KEY ?? "").trim();
  return !k || k === "REPLACE_ME" ? null : k;
}

/** context.terms for Soniox: menu names (without a trailing "(...)") plus aliases, de-duplicated. */
export function sonioxTerms(): string[] {
  return [...new Set(MENU.flatMap((m) => [m.name.replace(/\s*\([^)]*\)\s*$/, ""), ...m.aliases]).map((t) => t.trim()).filter(Boolean))];
}

export interface TempKey { apiKey: string; expiresAt: string }

/** Issue a temporary key (backend only; the browser only ever gets the temporary key) */
export async function mintTempKey(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<TempKey> {
  const master = sonioxMasterKey(env);
  if (!master) throw new SonioxConfigError("SONIOX_API_KEY is not set (put a real key in .env; REPLACE_ME does not work)", 503);
  const r = await fetchImpl("https://api.soniox.com/v1/auth/temporary-api-key", {
    method: "POST",
    headers: { authorization: `Bearer ${master}`, "content-type": "application/json" },
    body: JSON.stringify({ usage_type: "transcribe_websocket", expires_in_seconds: CONFIG.SONIOX_KEY_TTL_S, single_use: true, max_session_duration_seconds: CONFIG.SONIOX_MAX_SESSION_S }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new SonioxConfigError(`Failed to issue a Soniox temporary key (HTTP ${r.status})`, 502);
  const d = (await r.json()) as { api_key?: string; expires_at?: string };
  if (!d.api_key) throw new SonioxConfigError("Soniox response has no api_key", 502);
  return { apiKey: d.api_key, expiresAt: d.expires_at ?? "" };
}
