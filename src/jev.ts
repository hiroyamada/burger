import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { TypeSafeClient, type Questions } from "@typesafe-ai/sdk";
import { mockSystemOne } from "./mock.ts";

export interface JevEnv {
  mock: boolean;
  baseURL?: string;
  apiKey?: string;
  model: string;
  compression?: false;
}

export interface RawAnswer {
  type: "choice" | "noul";
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  noul?: number;
}
export interface JevResult {
  answers: Record<string, RawAnswer>;
  usage: { input_tokens: number | null; output_tokens?: number | null; cost?: number };
  latencyMs: number;
  cached: boolean;
  model: string;
}

export function envFromProcess(over: Partial<JevEnv> = {}): JevEnv {
  const e = process.env;
  return {
    mock: e.JEV_MOCK === "1" || e.JEV_MOCK === "true",
    baseURL: e.TYPESAFE_BASE_URL || undefined,
    apiKey: e.TYPESAFE_API_KEY || undefined,
    model: e.JEV_MODEL || "jev-latest",
    compression: e.JEV_COMPRESSION === "off" ? false : undefined,
    ...over,
  };
}

let client: TypeSafeClient | undefined;
let clientKey = "";
function getClient(env: JevEnv): TypeSafeClient {
  const key = `${env.baseURL}|${env.apiKey}|${env.compression}`;
  if (!client || key !== clientKey) {
    if (!env.apiKey) throw new Error("TYPESAFE_API_KEY is not set (check .env, or use JEV_MOCK=1 for the mock)");
    client = new TypeSafeClient({
      apiKey: env.apiKey,
      baseURL: env.baseURL,
      compression: env.compression,
      timeout: 8000,
      retry: { maxRetries: 1 }, // few retries, because this is a real-time use
    });
    clientKey = key;
  }
  return client;
}

/** The usage fields the app reports: input tokens, and the real cost when the endpoint gives one (OpenRouter does). */
export function usageOf(r: JevResult): { input_tokens: number; cost?: number } {
  return { input_tokens: r.usage.input_tokens ?? 0, ...(typeof r.usage.cost === "number" ? { cost: r.usage.cost } : {}) };
}

const CACHE_DIR = new URL("../.cache/", import.meta.url).pathname;

/** Call systemOne. With cache=true, a disk cache keyed by the request content (for the eval). */
export async function runSystemOne(
  state: string,
  questions: Questions,
  env: JevEnv,
  opts: { cache?: boolean } = {},
): Promise<JevResult> {
  let file = "";
  if (opts.cache) {
    const h = createHash("sha256").update(JSON.stringify({ model: env.model, state, questions })).digest("hex");
    file = `${CACHE_DIR}${env.mock ? "mock/" : ""}${h}.json`;
    try {
      const hit = JSON.parse(await readFile(file, "utf8"));
      return { ...hit, cached: true };
    } catch { /* miss */ }
  }
  const t0 = performance.now();
  let answers: JevResult["answers"], usage: JevResult["usage"], model = env.model;
  if (env.mock) {
    ({ answers, usage } = await mockSystemOne(state, questions));
  } else {
    const r = await getClient(env).systemOne({ state, questions, model: env.model });
    answers = r.answers as unknown as JevResult["answers"];
    usage = r.usage as JevResult["usage"]; // through OpenRouter usage.cost is present too (not in the type)
    model = r.model;
  }
  const out: JevResult = { answers, usage, latencyMs: Math.round(performance.now() - t0), cached: false, model };
  if (file) {
    await mkdir(file.replace(/\/[^/]+$/, ""), { recursive: true });
    await writeFile(file, JSON.stringify(out));
  }
  return out;
}
