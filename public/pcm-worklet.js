// AudioWorklet that turns microphone input into 16 kHz mono s16le PCM chunks and posts them to the main thread
class PcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.ratio = sampleRate / 16000; // input/output sample ratio (about 1 when the context is already 16k)
    this.chunk = Math.round(16 * (o.chunkMs || 40)); // output samples per chunk
    this.buf = new Int16Array(this.chunk); this.n = 0; this.pos = 0; this.last = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    // linear interpolation to 16 kHz (a pass-through when ratio==1)
    for (; this.pos < ch.length; this.pos += this.ratio) {
      const i = Math.floor(this.pos), f = this.pos - i;
      const a = i < 0 ? this.last : ch[i], b = ch[Math.min(i + 1, ch.length - 1)];
      const v = Math.max(-1, Math.min(1, a + (b - a) * f));
      this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === this.chunk) { this.port.postMessage(this.buf.buffer, [this.buf.buffer]); this.buf = new Int16Array(this.chunk); this.n = 0; }
    }
    this.pos -= ch.length; this.last = ch[ch.length - 1];
    return true;
  }
}
registerProcessor("pcm-processor", PcmProcessor);
