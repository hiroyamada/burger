// @ts-check
// Pure logic used by both the browser and the eval (time is passed in as an argument).

/**
 * @typedef {{id:string,name:string,men:number,qty:number,qtyProb:number,first:number,positive:boolean}} ItemJudgment
 * @typedef {{id:string,name:string,qty:number,prob:number,order:number}} DisplayItem
 */

/** Display stabiliser: an item is added after N consecutive judgements (or at once at high probability) and removed after one. */
export class Stabilizer {
  /** @param {{ADD_CONSECUTIVE:number,IMMEDIATE_PROB:number,REMOVE_CONSECUTIVE:number}} cfg */
  constructor(cfg) {
    this.cfg = cfg;
    /** @type {Map<string, DisplayItem>} */ this.shown = new Map();
    /** @type {Map<string,{qty:number,count:number}>} */ this.cand = new Map();
    /** @type {Map<string,number>} */ this.neg = new Map();
    this.nextOrder = 0;
  }
  reset() { this.shown.clear(); this.cand.clear(); this.neg.clear(); this.nextOrder = 0; }
  /** Is any candidate waiting to be confirmed (partway through consecutive judgements) */
  get hasPending() {
    for (const c of this.cand.values()) if (c.count > 0) return true;
    for (const n of this.neg.values()) if (n > 0) return true;
    return false;
  }
  /**
   * Apply one round of judgements.
   * @param {ItemJudgment[]} judgments judgements for all items
   * @returns {{changed:boolean, added:string[], removed:string[], qtyChanged:string[]}}
   */
  apply(judgments) {
    const added = [], removed = [], qtyChanged = [];
    const newcomers = [];
    for (const j of judgments) {
      const cur = this.shown.get(j.id);
      if (j.positive) {
        this.neg.delete(j.id);
        if (cur) {
          cur.prob = j.qtyProb;
          if (cur.qty === j.qty) { this.cand.delete(j.id); continue; }
        }
        let c = this.cand.get(j.id);
        c = c && c.qty === j.qty ? { qty: c.qty, count: c.count + 1 } : { qty: j.qty, count: 1 };
        this.cand.set(j.id, c);
        if (c.count >= this.cfg.ADD_CONSECUTIVE || j.qtyProb >= this.cfg.IMMEDIATE_PROB) {
          this.cand.delete(j.id);
          if (cur) { cur.qty = j.qty; qtyChanged.push(j.id); }
          else newcomers.push(j);
        }
      } else {
        this.cand.delete(j.id);
        if (!cur) continue;
        const n = (this.neg.get(j.id) ?? 0) + 1;
        if (n >= this.cfg.REMOVE_CONSECUTIVE) { this.shown.delete(j.id); this.neg.delete(j.id); removed.push(j.id); }
        else this.neg.set(j.id, n);
      }
    }
    // new items that appear together are ordered by where they occur in the utterance (never reordered later)
    newcomers.sort((a, b) => a.first - b.first);
    for (const j of newcomers) {
      this.shown.set(j.id, { id: j.id, name: j.name, qty: j.qty, prob: j.qtyProb, order: this.nextOrder++ });
      added.push(j.id);
    }
    return { changed: !!(added.length || removed.length || qtyChanged.length), added, removed, qtyChanged };
  }
  /** @returns {DisplayItem[]} in order of first appearance */
  list() { return [...this.shown.values()].sort((a, b) => a.order - b.order); }
}

/** Send timing: minimum interval, maximum in flight, send only the latest text, drop stale responses. */
export class RequestScheduler {
  /** @param {{MIN_INTERVAL_MS:number,MAX_INFLIGHT:number}} cfg */
  constructor(cfg) {
    this.cfg = cfg;
    /** @type {string|null} */ this.pending = null;
    /** @type {string|null} */ this.lastSent = null;
    this.lastIssueAt = -Infinity;
    this.inflight = 0;
    this.seq = 0;
    this.appliedSeq = 0;
  }
  reset() { this.pending = null; this.lastSent = null; this.lastIssueAt = -Infinity; this.seq++; this.appliedSeq = this.seq; }
  /** Offer a text for sending only when it changed */
  /** @param {string} text */
  offer(text) { if (text && text !== this.lastSent) this.pending = text; }
  /** Resend the same content (while waiting for confirmation) */
  /** @param {string} text */
  offerForce(text) { if (text) this.pending = text; }
  /** {seq,text} if it can be sent now, otherwise null */
  /** @param {number} now */
  poll(now) {
    if (this.pending == null || this.inflight >= this.cfg.MAX_INFLIGHT) return null;
    if (now - this.lastIssueAt < this.cfg.MIN_INTERVAL_MS) return null;
    const text = this.pending;
    this.pending = null; this.lastSent = text; this.lastIssueAt = now; this.inflight++;
    return { seq: ++this.seq, text };
  }
  /** Time of the next poll needed (ms, absolute). null if there is nothing to wait for */
  nextWake() {
    if (this.pending == null || this.inflight >= this.cfg.MAX_INFLIGHT) return null;
    return this.lastIssueAt + this.cfg.MIN_INTERVAL_MS;
  }
  /** A response arrived. true if it may be applied (false if a newer response was already applied) */
  /** @param {number} seq */
  complete(seq) {
    this.inflight = Math.max(0, this.inflight - 1);
    if (seq < this.appliedSeq) return false;
    this.appliedSeq = seq;
    return true;
  }
}
