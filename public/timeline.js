// @ts-check
// Pure helpers that turn the session log (segLog) into a speech timeline and summary statistics. No DOM here, so it is unit-testable.
//
// Log events used (all have `ms` = performance.now() at logging time):
//   mic {on}                       mic start/stop (a restart after Reset logs mic on again; the audio clock restarts there)
//   tok {text, startMs?, endMs?, audioMs?}   one final ASR token. Soniox: audio times; Chrome: receive time only
//   interim {text}                 current interim hypothesis (segment-relative)
//   endpoint {segKind, audioMs?}   Soniox <end>/<fin>
//   final {text}                   a finalised segment (Chrome final result, or Soniox segment)
//   send {spec, id, text}          request to Jev       answer {id, latencyMs}      commit {text, finalToCommitMs?, early?, diff}

/** @typedef {{ms:number,kind:string,[k:string]:any}} LogEv */

/** @param {number[]} xs @param {number} p */
const pct = (xs, p) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
/** @param {number[]} xs */
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Number of words of `prev` that were changed or dropped when the hypothesis became `next` (0 when `next` only extends `prev`). @param {string} prev @param {string} next */
export function revisedWords(prev, next) {
  const a = prev.trim().split(/\s+/).filter(Boolean), b = next.trim().split(/\s+/).filter(Boolean);
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.length - i;
}

/**
 * @param {LogEv[]} log
 * @returns {{t0:number, words:{text:string,t:number,end:number,approx:boolean}[], pauses:{from:number,to:number,ms:number}[],
 *   interims:{t:number,text:string,keep:string,add:string,removed:string}[], markers:{t:number,kind:string,label:string}[], mics:{t:number,on:boolean}[], tEnd:number}}
 */
export function buildTimeline(log) {
  const first = log.find((e) => e.kind === "mic" && e.on) ?? log[0];
  const t0 = first ? first.ms : 0;
  let curMic = t0;
  /** @type {{text:string,t:number,end:number,approx:boolean}[]} */ const words = [];
  /** @type {any[]} */ const interims = [], markers = [], mics = [];
  /** @type {{text:string,start:number,end:number,approx:boolean}|null} */ let cur = null; // word being assembled from sub-word tokens
  const flush = () => { if (cur && cur.text.trim()) words.push({ text: cur.text.trim(), t: cur.start, end: cur.end, approx: cur.approx }); cur = null; };
  let prevInterim = "";
  for (const e of log) {
    const t = e.ms - t0;
    switch (e.kind) {
      case "mic": flush(); mics.push({ t, on: !!e.on }); if (e.on) curMic = e.ms; prevInterim = ""; break;
      case "tok": {
        const approx = typeof e.startMs !== "number";
        const s = approx ? t : curMic - t0 + e.startMs, en = approx ? t : curMic - t0 + (e.endMs ?? e.startMs);
        const piece = String(e.text);
        if (/^\s/.test(piece) || !cur) { flush(); cur = { text: piece, start: s, end: en, approx }; } // a leading space starts a new word; otherwise it continues the word
        else { cur.text += piece; cur.end = en; }
        break;
      }
      case "interim": {
        flush();
        const text = String(e.text ?? ""); if (text === prevInterim) break;
        const a = prevInterim, b = text; let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
        interims.push({ t, text, keep: b.slice(0, i), add: b.slice(i), removed: a.slice(i) });
        prevInterim = text; break;
      }
      case "endpoint": flush(); markers.push({ t, kind: "endpoint", label: e.segKind === "finalize" ? "finalize" : "end" }); prevInterim = ""; break;
      case "final": if (e.src == null) { flush(); markers.push({ t, kind: "final", label: "final" }); prevInterim = ""; } break;
      case "send": markers.push({ t, kind: e.spec ? "send-spec" : "send", label: (e.spec ? "spec " : "send ") + (e.text ?? "").trim().slice(0, 24) }); break;
      case "answer": markers.push({ t, kind: "answer", label: "answer" + (e.latencyMs != null ? ` ${e.latencyMs}ms` : "") }); break;
      case "commit": markers.push({ t, kind: "commit", label: (e.rollback ? "rollback " : e.early ? "early " : "") + (e.diff ?? "commit") }); break;
    }
  }
  flush();
  words.sort((x, y) => x.t - y.t);
  const pauses = [];
  for (let i = 1; i < words.length; i++) { const from = words[i - 1].end, to = words[i].t; pauses.push({ from, to, ms: Math.max(0, Math.round(to - from)) }); }
  const all = [...words.map((w) => w.end), ...markers.map((m) => m.t), ...interims.map((x) => x.t)];
  return { t0, words, pauses, interims, markers, mics, tEnd: all.length ? Math.max(...all) : 0 };
}

/**
 * Summary statistics for the speech timeline.
 * @param {LogEv[]} log
 */
export function timelineStats(log) {
  const tl = buildTimeline(log);
  const w = tl.words;
  const span = w.length > 1 ? w[w.length - 1].end - w[0].t : 0;
  const gaps = tl.pauses.map((p) => p.ms);
  const endpoints = log.filter((e) => e.kind === "endpoint" || (e.kind === "final" && e.src == null)).length;
  const audioToFinal = log.filter((e) => e.kind === "tok" && typeof e.endMs === "number" && typeof e.audioMs === "number").map((e) => e.audioMs - e.endMs);
  const finalToCommit = log.filter((e) => e.kind === "commit" && !e.early && !e.rollback && typeof e.finalToCommitMs === "number").map((e) => e.finalToCommitMs);
  let revised = 0, prev = "";
  for (const e of log) {
    if (e.kind === "interim") { revised += revisedWords(prev, String(e.text ?? "")); prev = String(e.text ?? ""); }
    else if (e.kind === "final" || e.kind === "endpoint" || e.kind === "mic") prev = "";
  }
  return {
    words: w.length,
    wordsPerMin: span > 0 ? (w.length / span) * 60000 : NaN,
    pauseMean: mean(gaps), pauseP90: pct(gaps, 0.9), longPauses: gaps.filter((g) => g >= 300).length,
    endpoints, audioToFinalMean: mean(audioToFinal), finalToCommitMean: mean(finalToCommit), revisedWords: revised,
  };
}

/** One-line summary for the panel. @param {ReturnType<typeof timelineStats>} s */
export function statsLine(s) {
  const f = (/** @type {number} */ x, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : "-");
  return `${s.words} words | ${f(s.wordsPerMin)} words/min | pause mean ${f(s.pauseMean)}ms p90 ${f(s.pauseP90)}ms (${s.longPauses} >= 300ms) | ${s.endpoints} endpoints | audio-end→final ${f(s.audioToFinalMean)}ms | final→commit ${f(s.finalToCommitMean)}ms | ${s.revisedWords} words revised by ASR`;
}
