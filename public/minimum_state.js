// @ts-check
// minimum_state: the order reducer (pure functions) and the send/response engine. Shared by the browser and the eval.
import { wordCount, isFillerOnly, chunkEnds, CORRECTION_CUE } from "./words.js";

/**
 * @typedef {"add"|"set"|"cancel"|"fix"|"replace"|"other"} OpKind
 * @typedef {{op:OpKind,item:string|null,qty:number|null,from?:string|null}} Op
 * @typedef {{cart:Map<string,number>,last:{op:Op,before:Map<string,number>}|null}} CartState
 * @typedef {Op & {complete:number}} OpResult
 */

/** @returns {CartState} */
export const emptyState = () => ({ cart: new Map(), last: null });

/** @param {Map<string,number>} cart @param {string} item @param {number} delta */
function bump(cart, item, delta) {
  const q = (cart.get(item) ?? 0) + delta;
  if (q > 0) cart.set(item, q); else cart.delete(item);
}

/**
 * Apply one operation to the cart. null if it is invalid (no item, etc.).
 * @param {Map<string,number>} cart @param {Op} op @returns {Map<string,number>|null}
 */
function apply1(cart, op) {
  const c = new Map(cart);
  const { item, qty } = op;
  switch (op.op) {
    case "add": if (!item) return null; bump(c, item, qty ?? 1); return c;
    case "set": if (!item || qty == null) return null; if (qty > 0) c.set(item, qty); else c.delete(item); return c;
    case "cancel":
      if (!item) return null;
      if (qty != null) bump(c, item, -qty); else c.delete(item);
      return c;
    case "replace": // MINIMUM_STATE_REPLACE: take qty from the replaced item and add qty to the new one
      if (!item || !op.from) return null;
      bump(c, op.from, -(qty ?? 1)); bump(c, item, qty ?? 1); return c;
    default: return null;
  }
}

/**
 * Apply an operation and return the new state (the old state is not modified).
 * Correcting the previous one: undo the last operation (go back to the cart before it), then re-apply with only the quantity or only the item changed.
 * @param {CartState} st @param {Op} op @returns {CartState}
 */
export function applyOp(st, op) {
  if (op.op === "other") return st;
  if (op.op === "fix") {
    if (!st.last) return st;
    const base = st.last.before;
    /** @type {Op} */ let redo;
    if (op.item) redo = { ...st.last.op, item: op.item };      // item correction: the same quantity goes to the new item
    else if (op.qty != null) redo = { ...st.last.op, qty: op.qty }; // quantity-only correction
    else return st;
    const cart = apply1(base, redo);
    return cart ? { cart, last: { op: redo, before: base } } : st;
  }
  const cart = apply1(st.cart, op);
  return cart ? { cart, last: { op, before: st.cart } } : st;
}

/**
 * @typedef {{id:number,start:number,end:number,text:string,kind:"word"|"silence",sentAt:number,
 *   pending:boolean,timedOut:boolean,consumed:boolean,result:(any|null),error:(null|{status?:number,retryAfterMs?:number})}} OpReq
 * @typedef {{t:number,req:OpReq,result:any,applied:boolean,discarded:boolean,cart:Map<string,number>,commitTo:number}} OpEvent
 */

/** Skip connector words (and / punctuation / spaces) right after the committed position, so the next fragment starts at the item, not at "and". */
/** @param {string} text @param {number} pos */
export function skipJoiners(text, pos) {
  const m = /^(?:(?:and|also|then|plus|and then|and also|and uh|and um)\b|[,.;]|\s)+/i.exec(text.slice(pos));
  return m ? pos + m[0].length : pos;
}

export class MinimumStateEngine {
  /**
   * @param {{MINIMUM_STATE_WORD_MIN:number,MINIMUM_STATE_COMPLETE_MIN:number,MINIMUM_STATE_COMPLETE_MIN_SILENCE:number,MINIMUM_STATE_SILENCE_MS:number,MINIMUM_STATE_TIMEOUT_MS:number}} cfg
   * @param {(req:OpReq)=>void} send send request. Call onResponse/onError when the answer arrives
   */
  constructor(cfg, send) {
    this.cfg = cfg; this.send = send;
    /** @type {string} */ this.text = "";
    /** @type {number} */ this.committed = 0;
    /** @type {number} */ this.nextId = 1;
    /** @type {OpReq[]} */ this.reqs = [];
    /** @type {CartState} */ this.state = emptyState();
    /** @type {OpEvent[]} */ this.events = [];
    /** @type {number} */ this.lastChangeAt = -Infinity;
    /** @type {number} */ this.sentWords = 0;
    /** @type {number|null} */ this.retryAt = null;
    /** @type {boolean} */ this.skipJoiners = true;
    this.reset();
  }
  reset() {
    this.text = ""; this.committed = 0; this.nextId = 1; this.reqs = []; this.state = emptyState();
    this.events = []; this.lastChangeAt = -Infinity; this.sentWords = 0; this.retryAt = null;
  }
  get tail() { return this.text.slice(this.committed); }
  get cart() { return this.state.cart; }
  get inflight() { return this.reqs.filter((r) => r.pending).length; }
  get lastOp() { return this.state.last?.op ?? null; }
  /** Is this tail worth sending (not empty or filler only; correction cues are included) */
  sendable() { return !isFillerOnly(this.tail); }

  // ---- send policy (replaced in subclasses) ----
  /** The tail changed. Default (A): from 2 words, send the whole tail each time a word is added @param {number} now */
  onChange(now) {
    const wc = wordCount(this.tail);
    if (wc < this.sentWords) this.sentWords = wc;
    if (wc >= this.cfg.MINIMUM_STATE_WORD_MIN && this.sendable() && wc > this.sentWords) { this.sentWords = wc; this.issue("word", now); }
  }
  /** Resend after the position advanced. Default (A): send at once if 2 or more words remain @param {number} now */
  afterCommit(now) {
    this.sentWords = 0;
    const wc = wordCount(this.tail);
    if (wc >= this.cfg.MINIMUM_STATE_WORD_MIN && this.sendable()) { this.sentWords = wc; this.issue("word", now); }
  }
  /**
   * Interpret a response. commitTo = absolute position. apply: apply to the cart / discard: drop (other). null to do nothing.
   * Default (A): with complete >= threshold, commit up to that request's end. A silence-triggered send with op=other is dropped.
   * @param {OpReq} r @param {boolean} silence
   * @returns {{commitTo:number,apply?:boolean,discard?:boolean,op?:any,wait?:boolean}|null}
   */
  decide(r, silence) {
    const res = /** @type {any} */ (r.result);
    if (silence && res.op === "other") return { commitTo: r.end, discard: true };
    if (res.complete >= (silence ? this.cfg.MINIMUM_STATE_COMPLETE_MIN_SILENCE : this.cfg.MINIMUM_STATE_COMPLETE_MIN)) return { commitTo: r.end, apply: true, op: res };
    return null;
  }

  /** The full transcript changed @param {string} text @param {number} now */
  setText(text, now) {
    if (text === this.text) return;
    this.text = text;
    if (this.committed > text.length) this.committed = text.length;
    this.lastChangeAt = now;
    this.onChange(now);
  }

  /** Reuse an existing request with the same (start,end) (upgraded to silence), otherwise send a new one
   * @param {"word"|"silence"} kind @param {number} now @param {number} [endPos] */
  issue(kind, now, endPos) {
    const start = this.committed, end = endPos ?? this.text.length;
    const dup = this.reqs.find((r) => r.start === start && r.end === end && !r.error && (!r.timedOut || r.result));
    if (dup) {
      if (kind === "silence" && dup.kind !== "silence") { dup.kind = "silence"; if (dup.result) dup.consumed = false; } // re-evaluate with the looser threshold
      return dup;
    }
    /** @type {OpReq} */
    const r = { id: this.nextId++, start, end, text: this.text.slice(start, end), kind, sentAt: now, pending: true, timedOut: false, consumed: false, result: null, error: null };
    this.reqs.push(r);
    this.send(r);
    return r;
  }

  hasSilenceReq() {
    return this.reqs.some((r) => r.start === this.committed && r.end === this.text.length && r.kind === "silence");
  }

  /** End of speech (microphone stopped, etc.): commit the remaining tail as if silent @param {number} now */
  finish(now) { if (this.sendable()) this.issue("silence", now); this.process(now); }

  /** Timer handling: timeouts, waiting after a 429, silence detection @param {number} now */
  tick(now) {
    let resend = false;
    for (const r of this.reqs) {
      if (r.pending && now - r.sentAt >= this.cfg.MINIMUM_STATE_TIMEOUT_MS) { r.pending = false; r.timedOut = true; resend = true; }
    }
    if (this.retryAt != null && now >= this.retryAt) { this.retryAt = null; resend = true; }
    if (resend && this.sendable() && this.retryAt == null) this.issue("word", now);
    if (this.sendable() && now - this.lastChangeAt >= this.cfg.MINIMUM_STATE_SILENCE_MS) {
      if (!this.hasSilenceReq() && this.retryAt == null) this.issue("silence", now);
    }
    this.process(now);
  }

  /** Absolute time of the next tick needed (null if none) */
  nextWake() {
    /** @type {number[]} */ const c = [];
    for (const r of this.reqs) if (r.pending) c.push(r.sentAt + this.cfg.MINIMUM_STATE_TIMEOUT_MS);
    if (this.retryAt != null) c.push(this.retryAt);
    if (this.sendable() && !this.hasSilenceReq() && this.retryAt == null) c.push(this.lastChangeAt + this.cfg.MINIMUM_STATE_SILENCE_MS);
    return c.length ? Math.min(...c) : null;
  }

  /** @param {number} id @param {any} result @param {number} now */
  onResponse(id, result, now) {
    const r = this.reqs.find((x) => x.id === id);
    if (!r) return;
    r.pending = false; r.result = result; r.consumed = false; // a late response after a timeout is still valid if start matches
    this.process(now);
  }
  /** @param {number} id @param {{status?:number,retryAfterMs?:number}} err @param {number} now */
  onError(id, err, now) {
    const r = this.reqs.find((x) => x.id === id);
    if (!r) return;
    r.pending = false; r.error = err;
    if (err.status === 429) this.retryAt = now + (err.retryAfterMs ?? 1000);
    this.process(now);
  }

  /** Apply responses. Ignore those whose start differs from the current position. Wait if a shorter one with the same start is unfinished. @param {number} now */
  process(now) {
    for (;;) {
      const cand = this.reqs.filter((r) => r.start === this.committed && !r.consumed).sort((a, b) => a.end - b.end);
      let advanced = false;
      for (const r of cand) {
        if (r.pending) break; // wait for the shorter one's result or timeout
        r.consumed = true;
        if (!r.result) continue; // timeout / error
        const silence = r.kind === "silence";
        const d = this.decide(r, silence);
        if (d && d.wait) { r.consumed = false; break; } // waiting for the next prefix's result
        if (!d) continue;
        // even when dropped (other), a fragment with a correction cue is kept (judged again with what follows)
        if (d.discard && CORRECTION_CUE.test(this.text.slice(r.start, d.commitTo))) continue;
        if (d.apply) this.state = applyOp(this.state, d.op);
        this.committed = this.skipJoiners ? skipJoiners(this.text, d.commitTo) : d.commitTo;
        this.events.push({ t: now, req: r, result: r.result, applied: !!d.apply, discarded: !!d.discard, cart: new Map(this.state.cart), commitTo: d.commitTo });
        this.afterCommit(now);
        advanced = true;
        break;
      }
      if (!advanced) return;
    }
  }
}

/** Plan C: send the 1, 2, 3 ... N word prefixes in parallel and commit at the shortest prefix with complete >= threshold. */
export class MinimumStateEngineC extends MinimumStateEngine {
  /** @param {any} cfg @param {(req:OpReq)=>void} send @param {number} [maxN] @param {{lo:number,delta:number}|null} [drop] */
  constructor(cfg, send, maxN = 12, drop = null) {
    super(cfg, send); this.maxN = maxN;
    /** @type {boolean} */ this.dropRule = !!drop; this.dropLo = drop?.lo ?? 0.5; this.dropDelta = drop?.delta ?? 0.25;
  }
  /** @param {number} now */
  fan(now) {
    const ends = chunkEnds(this.tail);
    for (let n = 1; n <= Math.min(ends.length, this.maxN); n++) {
      const end = this.committed + ends[n - 1];
      if (isFillerOnly(this.text.slice(this.committed, end))) continue;
      this.issue("word", now, end);
    }
  }
  /** @param {number} now */
  onChange(now) { this.fan(now); }
  /** @param {number} now */
  afterCommit(now) { this.fan(now); }
  /**
   * Extension (dropRule): even with complete below the threshold, if complete drops sharply at the next prefix (the next word made it "unfinished"),
   * treat the operation as finished at this prefix and commit.
   * @param {OpReq} r @param {boolean} silence
   */
  decide(r, silence) {
    const base = super.decide(r, silence);
    if (base || !this.dropRule || silence) return base;
    const c = r.result.complete;
    if (c < this.dropLo) return null;
    const next = this.reqs.filter((x) => x.start === r.start && x.end > r.end).sort((a, b) => a.end - b.end)[0];
    if (!next || next.error || next.timedOut && !next.result) return null;
    if (next.pending) return { commitTo: r.end, wait: true };
    if (c - next.result.complete >= this.dropDelta) return { commitTo: r.end, apply: true, op: r.result };
    return null;
  }
}

/**
 * Plan B: send the tail with markers (1)(2)... at word boundaries and have the model choose the marker right after the first operation ends.
 * result: {mkind:"marker"|"none_yet"|"no_op", marker:number(1-based), mp:number, op,item,qty,from}
 */
export class MinimumStateEngineB extends MinimumStateEngine {
  /** @param {any} cfg @param {(req:OpReq)=>void} send @param {{markers?:number,tau?:number,tauSilence?:number}} [o] */
  constructor(cfg, send, o = {}) {
    super(cfg, send);
    this.markers = o.markers ?? 12; this.tau = o.tau ?? 0.5; this.tauSilence = o.tauSilence ?? 0.5;
  }
  /** @param {OpReq} r @param {boolean} silence */
  decide(r, silence) {
    const res = /** @type {any} */ (r.result);
    if (res.mkind === "no_op") return silence && res.mp >= this.tauSilence ? { commitTo: r.end, discard: true } : null;
    if (res.mkind !== "marker") return null;
    const ends = chunkEnds(r.text);
    const m = res.marker;
    if (!(m >= 1 && m <= Math.min(ends.length, this.markers))) return null;
    const isLast = m >= ends.length; // no word follows the marker
    if (isLast && !silence) return null; // wait for the next word or for silence
    if (res.mp < (isLast ? this.tauSilence : this.tau)) return null;
    const commitTo = r.start + ends[m - 1];
    if (res.op === "other") return { commitTo, discard: true };
    return { commitTo, apply: true, op: res };
  }
}
