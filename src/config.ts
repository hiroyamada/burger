// All thresholds and constants live here. The browser gets them through /api/config.
export const CONFIG = {
  /** Order accepted: minimum probability that the item is being said */
  MEN_MIN: 0.7,
  /** Order accepted: minimum probability of the chosen quantity (other than 0) */
  QTY_MIN_PROB: 0.6,
  /** Consecutive identical judgements needed to show a new item or change a quantity */
  ADD_CONSECUTIVE: 2,
  /** At or above this probability, apply at once without waiting for consecutive judgements */
  IMMEDIATE_PROB: 0.9,
  /** Consecutive judgements needed to remove an item */
  REMOVE_CONSECUTIVE: 1,
  /** Minimum interval between requests (ms) */
  MIN_INTERVAL_MS: 150,
  /** Maximum requests in flight */
  MAX_INFLIGHT: 2,
  /** After speech stops, resend the same state if something is waiting to be confirmed (ms) */
  SETTLE_MS: 300,
  /** Below this probability an item is shown dimmed */
  DIM_BELOW: 0.8,
  /** Maximum quantity (choices 0..MAX_QTY) */
  MAX_QTY: 12,
  /** Price: USD per million input tokens */
  PRICE_PER_M_INPUT_USD: 0.042,
  // --- questions_decomp (the quantity question split into sub-questions) ---
  /** Lower bound for men_<id> (below it the quantity is 0) */
  QUESTIONS_DECOMP_MEN_MIN: 0.7,
  /** cancel_<id> at or above this gives 0 */
  QUESTIONS_DECOMP_CANCEL_MIN: 0.6,
  /** Minimum probability for the base choice (fixed or first) */
  QUESTIONS_DECOMP_Q_MIN: 0.6,
  // --- segment engine (public/lean_state.js) and the eval's virtual clock ---
  /** Eval virtual clock only: delay from the end of speech to the Web Speech final (ms). Browser code waits for nothing; this only imitates Chrome's finalisation delay */
  ASR_FINAL_DELAY_MS: 600,
  /** Eval virtual clock only: delay from a word being recognised to its interim arriving (ms) */
  ASR_INTERIM_DELAY_MS: 100,
  /** Speculative sends: minimum interval (ms) and maximum in parallel */
  SPEC_MIN_GAP_MS: 150,
  SPEC_MAX_INFLIGHT: 2,
  // --- lean_state / questions_lean_state (src/lean_state.ts, public/lean_state.js) ---
  /** An utterance left open as unfinished is committed anyway once it spans this many ASR segments */
  LEAN_STATE_MAX_OPEN_SEGMENTS: 6,
  // --- Soniox real-time ASR (alternative to Chrome Web Speech; switch with the ASR selector in the UI) ---
  SONIOX_MODEL: "stt-rt-v6",
  SONIOX_WS_URL: "wss://stt-rt.soniox.com/transcribe-websocket",
  SONIOX_LANGUAGE_HINTS: ["en"],
  /** Lifetime of a temporary key (s): a new stream can be opened within it. single_use, so one key per stream */
  SONIOX_KEY_TTL_S: 300,
  /** Maximum length of one stream (s) */
  SONIOX_MAX_SESSION_S: 900,
  /** Endpoint detection: longest wait from the end of speech to <end> (ms, 500-3000, default 2000) */
  SONIOX_MAX_ENDPOINT_DELAY_MS: 1000,
  /** Endpoint latency adjustment 0-3 (0 = default; higher gives <end> sooner but splits mid-utterance more often and costs a little accuracy). null = not sent */
  SONIOX_ENDPOINT_LATENCY_LEVEL: 0 as number | null,
  /** Endpoint sensitivity -1..1. null = not sent */
  SONIOX_ENDPOINT_SENSITIVITY: null as number | null,
  /** If the non-final text has not changed for this long (ms), send {"type":"finalize"} to close the segment (Soniox finalises seconds late, and <end> does not come during continuous speech). null = off */
  SONIOX_FINALIZE_STABLE_MS: 300 as number | null,
  /** Send finalize only when the non-final text ends with punctuation (cutting mid-word damages recognition) */
  SONIOX_FINALIZE_NEED_PUNCT: true,
  /** PCM chunk length sent from the AudioWorklet (ms) */
  SONIOX_CHUNK_MS: 40,
  // --- narrowing the questions to candidate items (src/candidates.ts) ---
  /** Maximum candidates (items in the order are always included, so it can be exceeded) */
  CAND_MAX: 20,
  // --- minimum_state (one operation per fragment) ---
  /** Start sending once the fragment (tail) has this many words; after that, send in parallel as words arrive */
  MINIMUM_STATE_WORD_MIN: 2,
  /** Threshold for the complete probability (normal) */
  MINIMUM_STATE_COMPLETE_MIN: 0.8,
  /** Threshold for sends triggered by silence */
  MINIMUM_STATE_COMPLETE_MIN_SILENCE: 0.5,
  /** Time treated as silence (ms, 400-600 recommended) */
  MINIMUM_STATE_SILENCE_MS: 500,
  /** Timeout for one request (ms). After it, resend with the latest tail */
  MINIMUM_STATE_TIMEOUT_MS: 1000,
} as const;

/** Default usage limits for public hosting (overridden by environment variables; src/limits.ts) */
export const LIMIT_DEFAULTS = {
  /** Daily budget (JST day) in USD (real Jev cost + estimated Soniox cost) */
  DAILY_BUDGET_USD: 2,
  /** Estimated Soniox price, USD per hour */
  SONIOX_USD_PER_HOUR: 0.12,
  /** Audio time reserved for each temporary key issued (s) */
  SONIOX_RESERVE_S: 60,
  /** Maximum total microphone time per session (min) */
  SESSION_MIC_MIN: 10,
  /** Orders completed per session */
  SESSION_ORDERS: 20,
  /** /api/segment calls per session */
  SESSION_SEGMENTS: 300,
  /** Maximum length of one utterance (continuous microphone, s). The client stops automatically; the server rejects the excess */
  MAX_UTTERANCE_S: 60,
  /** Per IP, per hour */
  IP_SESSIONS_PER_H: 10,
  IP_SEGMENTS_PER_H: 600,
  IP_KEYS_PER_H: 10,
  /** Character limit for /api/segment */
  MAX_SEGMENT_CHARS: 200,
  MAX_PROCESSED_CHARS: 2000,
};
export type LimitDefaults = typeof LIMIT_DEFAULTS;
