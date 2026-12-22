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
