/*
 * Hands sound (your microphone's, or the stranger's) to the listeners in blocks of 64 ms (1024 samples at
 * 16 kHz). Any message to it ends it: the browser keeps it running, connected or not, until it says so.
 */
registerProcessor(
  'crga-mic',
  class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.block = new Float32Array(1024);
      this.n = 0;
      this.over = false;
      this.port.onmessage = () => (this.over = true);
    }
    process(inputs) {
      if (this.over) return false;
      const x = inputs[0] && inputs[0][0];
      if (!x) return true;
      for (let i = 0; i < x.length; i++) {
        this.block[this.n++] = x[i];
        if (this.n === this.block.length) {
          this.port.postMessage(this.block, [this.block.buffer]);
          this.block = new Float32Array(1024);
          this.n = 0;
        }
      }
      return true;
    }
  },
);

/*
 * Two sounds in step: your microphone's (input 0) and the stranger's (input 1), as { mic, far } of 1024 samples each.
 * The microphone's comes 48 ms later than it could: an echo must never arrive before the sound that made it.
 */
registerProcessor(
  'crga-pair',
  class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.late = new Float32Array(768);
      this.at = 0;
      this.mic = new Float32Array(1024);
      this.far = new Float32Array(1024);
      this.n = 0;
      this.over = false;
      this.port.onmessage = () => (this.over = true);
    }
    process([mic, far]) {
      if (this.over) return false;
      if (!mic || !mic.length) return true;
      const mix = (channels, i) => {
        let s = 0;
        for (const c of channels) s += c[i];
        return channels.length ? s / channels.length : 0;
      };
      for (let i = 0; i < mic[0].length; i++) {
        this.mic[this.n] = this.late[this.at];
        this.late[this.at] = mix(mic, i);
        this.at = (this.at + 1) % this.late.length;
        this.far[this.n++] = mix(far || [], i);
        if (this.n === this.mic.length) {
          this.port.postMessage({ mic: this.mic, far: this.far }, [this.mic.buffer, this.far.buffer]);
          this.mic = new Float32Array(1024);
          this.far = new Float32Array(1024);
          this.n = 0;
        }
      }
      return true;
    }
  },
);
