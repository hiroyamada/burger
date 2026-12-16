// @ts-check
// ESTIMATOR=lean_state (and questions_lean_state), client side. Shared by the browser and the evals.
//
// The model is asked for a target state: per item, how many the customer wants in total (src/lean_state.ts).
// So the displayed order is a pure function:   shown = applyTotals(base, answers for the open utterance)
//   base  = the committed order
//   open  = everything said since the order was last committed
// Each ASR segment is appended to `open` and the whole of it is re-asked against the same `base`. When the model says the
// utterance ended with a finished thought, `shown` becomes the new `base` and `open` is cleared. When it ended partway
// ("two bacon" | "cheeseburgers"), `open` is kept, so the next segment is read together with the fragment.
// While the customer is still speaking, the same question is asked for open + interim text and shown as provisional.

/**
 * @typedef {{totals: Record<string,{n:number,p:number}>, unfinished: boolean, endP: number}} LeanStateAnswers  totals: only items the utterance changes
 * @typedef {{id:number, cart:[string,number][], processed:string, history:string, text:string, spec:boolean}} LeanStateReq  cart = base, text = open utterance
 */

/** Copy the answered totals into the order. Pure. @param {Map<string,number>} base @param {LeanStateAnswers} ans */
export function applyTotals(base, ans) {
  const out = new Map(base);
  for (const [id, { n }] of Object.entries(ans.totals)) {
    if (n > 0) out.set(id, n); else out.delete(id);
  }
  return out;
}

/** Text compared without case, spaces or punctuation: an interim and the final of the same words are equal. */
const norm = (/** @type {string} */ s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

export class LeanStateEngine {
  /** @param {any} C config @param {(req: LeanStateReq) => void} send */
  constructor(C, send) {
    this.send = send;
    /** @type {number} */ this.maxOpen = C.LEAN_STATE_MAX_OPEN_SEGMENTS;
    /** @type {number} */ this.minGapMs = C.SPEC_MIN_GAP_MS;
    /** @type {number} */ this.maxSpec = C.SPEC_MAX_INFLIGHT;
    /** ask while the customer is still speaking @type {boolean} */ this.speculate = true;
    /** EXPERIMENT: never commit, so every request carries the whole transcript against an empty order @type {boolean} */ this.whole = false;
    /** @type {number} */ this.nextId = 1;
    this.reset();
  }
  reset() {
    /** committed order @type {Map<string,number>} */ this.base = new Map();
    /** utterance not yet committed @type {string} */ this.open = "";
    /** text of every settled segment, for the transcript display @type {string} */ this.processed = "";
    /** every committed utterance so far, oldest first; only the QUESTIONS_LEAN_STATE_HISTORY experiment sends it to the model @type {string} */ this.history = "";
    /** the utterance committed last: sent as context, so "two of those" or a repeated item can be read against it @type {string} */ this.before = "";
    /** @type {number} */ this.openSegments = 0;
    /** order after the last finished segment @type {Map<string,number>} */ this.shown = new Map();
    /** order for open + interim text, or null @type {Map<string,number>|null} */ this.provisional = null;
    /** segments waiting their turn @type {{text:string,t:number}[]} */ this.queue = [];
    /** the segment being asked @type {{id:number, seg:{text:string,t:number}, text:string, viaSpec:boolean}|null} */ this.pending = null;
    /** speculative requests for the current base and open @type {{id:number, norm:string, ans:LeanStateAnswers|null}[]} */ this.specs = [];
    /** @type {number} */ this.lastSpecAt = -Infinity;
    /** one per finished segment @type {{t:number, text:string, cart:Map<string,number>, finalAt:number, unfinished:boolean, viaSpec:boolean, ans:LeanStateAnswers}[]} */ this.events = [];
  }
  /** The order to display once segments have settled. */
  get cart() { return this.shown; }

  /** @param {string} text @param {boolean} spec */
  ask(text, spec) {
    const id = this.nextId++;
    this.send({ id, cart: [...this.base], processed: this.before, history: this.history, text, spec });
    return id;
  }
  /** A final ASR segment. @param {string} text @param {number} now */
  addSegment(text, now) {
    if (!text.trim()) return;
    this.queue.push({ text, t: now });
    this.pump(now);
  }
  /** One segment at a time: each is asked against the result of the one before. @param {number} now */
  pump(now) {
    if (this.pending) return;
    const seg = this.queue.shift();
    if (!seg) return;
    const text = this.open + seg.text, spec = this.specs.find((s) => s.norm === norm(text));
    if (spec?.ans) { this.settle(seg, text, spec.ans, now, true); return; }
    this.pending = { id: spec ? spec.id : this.ask(text, false), seg, text, viaSpec: !!spec };
  }
  /** @param {{text:string,t:number}} seg @param {string} text open utterance including seg @param {LeanStateAnswers} ans @param {number} now @param {boolean} viaSpec */
  settle(seg, text, ans, now, viaSpec) {
    this.shown = applyTotals(this.base, ans);
    const keepOpen = this.whole || (ans.unfinished && this.openSegments + 1 < this.maxOpen);
    // the fragment's closing punctuation was the recogniser's guess: drop it so the next segment reads on from it
    if (keepOpen) { this.open = this.whole ? text : text.replace(/[\s.,;:!?\u2026]+$/, ""); this.openSegments++; } else { this.base = new Map(this.shown); this.before = text; this.history = `${this.history} ${text.trim()}`.trim(); this.open = ""; this.openSegments = 0; }
    this.pending = null; this.specs = []; this.provisional = null; this.processed += seg.text;
    this.events.push({ t: now, text: seg.text, cart: new Map(this.shown), finalAt: seg.t, unfinished: keepOpen, viaSpec, ans });
    this.pump(now);
  }
  /** Interim text of the segment being spoken. @param {string} text @param {number} now */
  onInterim(text, now) {
    if (!this.speculate || this.pending || this.queue.length || !norm(text)) return;
    const full = this.open + text, n = norm(full);
    if (this.specs.some((s) => s.norm === n)) return;
    if (now - this.lastSpecAt < this.minGapMs || this.specs.filter((s) => !s.ans).length >= this.maxSpec) return;
    this.lastSpecAt = now;
    this.specs.push({ id: this.ask(full, true), norm: n, ans: null });
  }
  /** @param {number} id @param {LeanStateAnswers} ans @param {number} now */
  onResponse(id, ans, now) {
    if (this.pending?.id === id) { const p = this.pending; this.settle(p.seg, p.text, ans, now, p.viaSpec); return; }
    const spec = this.specs.find((s) => s.id === id);
    if (!spec) return; // answered a question that no longer matters
    spec.ans = ans;
    const longest = this.specs.filter((s) => s.ans).every((s) => s.norm.length <= spec.norm.length);
    // a text that stops partway is likely to be re-read differently a word later: do not show it yet
    if (longest && !ans.unfinished) this.provisional = applyTotals(this.base, ans);
  }
  /** Network error: drop a speculative request, retry a final one. @param {number} id @param {number} now */
  onError(id, now) {
    this.specs = this.specs.filter((s) => s.id !== id);
    if (this.pending?.id === id) { this.queue.unshift(this.pending.seg); this.pending = null; this.pump(now); }
  }
  // No timers: nothing is committed on silence alone.
  tick() {}
  /** @returns {number|null} */
  nextWake() { return null; }
}
