// @ts-check
// Soniox real-time ASR. SonioxState (a pure token -> text state machine, shared with the eval and scripts) and SonioxClient for the browser.
//
// Token rules (docs.soniox.com/stt/rt):
//  - is_final:true never changes. is_final:false tokens are replaced as a whole by the current non-final run in every message.
//  - Endpoint detection: at a boundary the tokens so far become final and one special token "<end>" (final) arrives.
//  - After {"type":"finalize"} a "<fin>" token (final) arrives.
//  - start_ms/end_ms are audio times from the start of the stream (ms).

/** @typedef {{text:string,start_ms?:number,end_ms?:number,is_final?:boolean,confidence?:number}} SToken */
/** @typedef {{text:string,startMs?:number,endMs:number,conf?:number,latencyMs:number}} TokLat */

export class SonioxState {
  constructor() {
    /** all final text (accumulated across <end>) @type {string} */ this.finalAll = "";
    /** final text since the last endpoint @type {string} */ this.segFinal = "";
    /** the current non-final text @type {string} */ this.nonFinal = "";
    /** @type {TokLat[]} */ this.lat = [];
    /** delay when each token first appeared (even non-final): audio clock at arrival minus end_ms @type {number[]} */ this.firstSeen = [];
    /** @type {Set<string>} */ this.seen = new Set();
    /** @type {{audioMs:number,kind:string,text:string}[]} */ this.boundaries = [];
  }
  reset() { this.finalAll = ""; this.segFinal = ""; this.nonFinal = ""; this.lat = []; this.firstSeen = []; this.seen = new Set(); this.boundaries = []; }
  /** The whole text from the start of the segment (final + non-final): passed to LeanStateEngine.onInterim */
  get segmentText() { return this.segFinal + this.nonFinal; }
  /**
   * Take in one message. audioMs = length of audio sent so far (ms).
   * @param {{tokens?:SToken[]}} msg @param {number} audioMs
   * @returns {{segments:{text:string,kind:string}[],finals:TokLat[],finalChanged:boolean}}
   */
  feed(msg, audioMs) {
    /** @type {{text:string,kind:string}[]} */ const segments = [];
    /** @type {TokLat[]} */ const finals = [];
    let nf = "";
    for (const t of msg.tokens ?? []) {
      if (t.text === "<end>" || t.text === "<fin>") { // boundary: the final text so far is one segment
        const kind = t.text === "<end>" ? "endpoint" : "finalize";
        this.boundaries.push({ audioMs, kind, text: this.segFinal });
        if (this.segFinal.trim()) segments.push({ text: this.segFinal, kind });
        this.segFinal = ""; continue;
      }
      if (typeof t.end_ms === "number") { const k = t.start_ms + ":" + t.text; if (!this.seen.has(k)) { this.seen.add(k); this.firstSeen.push(audioMs - t.end_ms); } }
      if (t.is_final) {
        this.segFinal += t.text; this.finalAll += t.text;
        if (typeof t.end_ms === "number") { const l = { text: t.text, startMs: t.start_ms, endMs: t.end_ms, conf: t.confidence, latencyMs: audioMs - t.end_ms }; finals.push(l); this.lat.push(l); }
      } else nf += t.text;
    }
    this.nonFinal = nf;
    return { segments, finals, finalChanged: finals.length > 0 };
  }
}

/** The configuration message sent first (same for the browser and offline scripts; api_key is a temporary key) @param {string} apiKey @param {any} C @param {string[]} terms */
export function buildStartConfig(apiKey, C, terms) {
  /** @type {Record<string, any>} */
  const cfg = {
    api_key: apiKey, model: C.SONIOX_MODEL,
    audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1,
    language_hints: C.SONIOX_LANGUAGE_HINTS,
    context: { general: [{ key: "domain", value: "Drive-thru burger restaurant order" }], terms },
    enable_endpoint_detection: true, max_endpoint_delay_ms: C.SONIOX_MAX_ENDPOINT_DELAY_MS,
  };
  if (C.SONIOX_ENDPOINT_LATENCY_LEVEL != null) cfg.endpoint_latency_adjustment_level = C.SONIOX_ENDPOINT_LATENCY_LEVEL;
  if (C.SONIOX_ENDPOINT_SENSITIVITY != null) cfg.endpoint_sensitivity = C.SONIOX_ENDPOINT_SENSITIVITY;
  return cfg;
}

/** @param {number[]} xs @param {number} p 0..1 */
export function pctile(xs, p) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

/**
 * Browser client: get a temporary key -> getUserMedia -> AudioWorklet (PCM s16le 16kHz) -> WebSocket.
 * Audio clock = PCM samples sent / 16 (ms).
 */
export class SonioxClient {
  /**
   * @param {{terms:string[],cfg:any,onMessage:(msg:any,audioMs:number)=>void,onStatus:(s:string,detail?:string)=>void,getStartConfig:(apiKey:string)=>any}} o
   */
  constructor(o) {
    this.o = o; /** @type {WebSocket|null} */ this.ws = null; /** @type {AudioContext|null} */ this.ctx = null;
    /** @type {MediaStream|null} */ this.stream = null; this.gen = 0; this.sentSamples = 0; this.t0 = 0;
    /** @type {boolean} */ this.open = false; /** @type {AudioWorkletNode|null} */ this.node = null; this.bytesSent = 0;
    this.status = "idle";
  }
  /** @param {string} s @param {string} [d] */
  setStatus(s, d) { this.status = s; this.o.onStatus(s, d); }
  get audioMs() { return this.sentSamples / 16; }
  /** Open the microphone and start the stream */
  async start() {
    this.setStatus("connecting");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      this.ctx = new AudioContext({ sampleRate: 16000 });
      await this.ctx.audioWorklet.addModule("/pcm-worklet.js");
      const src = this.ctx.createMediaStreamSource(this.stream);
      this.node = new AudioWorkletNode(this.ctx, "pcm-processor", { processorOptions: { chunkMs: this.o.cfg.SONIOX_CHUNK_MS ?? 40 } });
      this.node.port.onmessage = (e) => this.onPcm(e.data);
      src.connect(this.node); // not connected to the output (prevents feedback)
      await this.connect();
    } catch (e) { this.stop(); this.setStatus("error", String(/** @type {any} */ (e).message ?? e)); throw e; }
  }
  /** Open a new WebSocket session (also used on reset; the audio clock goes back to zero) */
  async connect() {
    const gen = ++this.gen; this.open = false; this.sentSamples = 0; this.bytesSent = 0;
    try { this.ws?.close(); } catch {}
    this.setStatus("connecting");
    const kr = await fetch("/api/soniox-key");
    const kd = await kr.json();
    if (gen !== this.gen) return;
    if (!kr.ok) { this.setStatus("error", kd.error || "HTTP " + kr.status); throw new Error(kd.error || "soniox-key " + kr.status); }
    const ws = new WebSocket(kd.wsUrl); this.ws = ws; ws.binaryType = "arraybuffer";
    ws.onopen = () => { if (gen !== this.gen) return; ws.send(JSON.stringify(this.o.getStartConfig(kd.apiKey))); this.open = true; this.t0 = performance.now(); this.setStatus("connected"); };
    ws.onmessage = (e) => {
      if (gen !== this.gen) return;
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.error_code) { this.setStatus("error", `${m.error_code}: ${m.error_message ?? ""}`); return; }
      this.o.onMessage(m, this.audioMs);
      if (m.finished) this.setStatus("finished");
    };
    ws.onerror = () => { if (gen === this.gen) this.setStatus("error", "WebSocket error"); };
    ws.onclose = () => { if (gen === this.gen && this.status !== "finished" && this.status !== "error") this.setStatus("closed"); };
  }
  /** @param {ArrayBuffer} buf */
  onPcm(buf) {
    if (!this.open || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(buf); this.sentSamples += buf.byteLength / 2; this.bytesSent += buf.byteLength;
  }
  /** Force a boundary (when the microphone stops, etc.) */
  finalize() { if (this.open && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "finalize" })); }
  /** Stop: close the stream with an empty frame so the rest is finalised, then release the microphone */
  stop() {
    try { if (this.open && this.ws?.readyState === WebSocket.OPEN) { this.ws.send(JSON.stringify({ type: "finalize" })); this.ws.send(""); } } catch {}
    this.open = false;
    const ws = this.ws; setTimeout(() => { try { ws?.close(); } catch {} }, 1500); // time allowed to receive finished
    try { this.node?.disconnect(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    try { this.ctx?.close(); } catch {}
    this.node = null; this.stream = null; this.ctx = null;
    if (this.status !== "error") this.setStatus("idle");
  }
}
