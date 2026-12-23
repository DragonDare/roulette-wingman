/*
 * Man or woman, by the sound of the voice: a small model that hears more than the pitch (a man's throat
 * is longer: his vowels sound different even when he speaks high). Made by training/voice/.
 *
 * In:  the 80 mel bands of shared/word.js (Fbank), 100 a second.
 * Out: `z`, the log odds of "man" over everything heard so far (0 = can't tell), and `heard`, how much of it
 *      told anything (about 25 for a second of clear voice; noise, music and silence add next to nothing).
 *
 * Pure arithmetic, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  /** One convolution over time, fed frame by frame. */
  class Conv {
    constructor({ inputs, outputs, width, stride, weight, scale, bias, relu }) {
      Object.assign(this, { inputs, outputs, width, stride, bias, relu });
      this.weight = new Float32Array(weight.length); // [output][frame][input]
      const per = inputs * width;
      for (let o = 0; o < outputs; o++) for (let i = 0; i < per; i++) this.weight[o * per + i] = weight[o * per + i] * scale[o];
      this.reset();
    }
    reset() {
      this.last = []; // the last `width` frames
      this.skip = 0;
    }
    /** @returns the next output frame (reused memory), or null if it takes more input */
    push(x) {
      this.last.push(x);
      if (this.last.length > this.width) this.last.shift();
      if (this.last.length < this.width) return null;
      if (this.skip > 0) return this.skip--, null;
      this.skip = this.stride - 1;
      const { inputs, outputs, width, weight, bias, relu, last } = this;
      const y = new Float32Array(outputs);
      for (let o = 0, w = 0; o < outputs; o++) {
        let s = bias[o];
        for (let k = 0; k < width; k++) {
          const f = last[k];
          for (let i = 0; i < inputs; i++) s += weight[w++] * f[i];
        }
        y[o] = relu && s < 0 ? 0 : s;
      }
      return y;
    }
  }

  class VoiceNet {
    /** @param bin ArrayBuffer: models/voice_net.bin */
    constructor(bin) {
      let o = 0;
      const ints = (n) => new Int32Array(bin, (o += 4 * n) - 4 * n, n);
      const floats = (n) => new Float32Array(bin, (o += 4 * n) - 4 * n, n);
      const [layers] = ints(1);
      [this.c] = floats(1); // so much must be heard for half of the certainty
      this.layers = Array.from({ length: layers }, (_, l) => {
        const [inputs, outputs, width, stride] = ints(4);
        const scale = floats(outputs);
        const bias = floats(outputs);
        const n = inputs * outputs * width;
        const weight = new Int8Array(bin, o, n);
        o += Math.ceil(n / 4) * 4;
        return new Conv({ inputs, outputs, width, stride, weight, scale, bias, relu: l < layers - 1 });
      });
      this.reset();
    }
    /** The next stranger. */
    reset() {
      for (const l of this.layers) l.reset();
      this.sum = 0;
      this.heard = 0;
    }
    get z() {
      return this.sum / (this.heard + this.c);
    }
    /**
     * @param mel Float32Array(80), from Fbank  @param counts false: too soft to be them (it only passes through)
     * @returns { score, weight } of one moment (40 ms), or null (3 of 4 times)
     */
    push(mel, counts = true) {
      let mean = 0;
      for (const v of mel) mean += v / mel.length;
      let x = Float32Array.from(mel, (v) => (v - mean) / 3);
      for (const l of this.layers) if (!(x = l.push(x))) return null;
      const score = 8 * Math.tanh(x[0] / 8);
      const weight = 1 / (1 + Math.exp(-x[1]));
      if (counts) {
        this.sum += score * weight;
        this.heard += weight;
      }
      return { score, weight };
    }
  }

  /**
   * When is it sure enough? A woman's voice protects her for good and calls you over, so that takes more than
   * a man's; `heard` 12 is about half a second of clear voice. Measured with test/sim/voice.mjs.
   */
  const SURE = { female: -3, male: 2.5, heard: 12 };
  const MAYBE_FEMALE = { z: -1.5, heard: 8 }; // not sure yet, but more likely a woman: she gets more time
  /**
   * @param net VoiceNet
   * @param f0 the pitch, only to show it  @param lean above 0: sooner "man", below: sooner "woman" (your setting)
   * @returns { gender, f0, confidence, voicedSeconds, z } or null (not sure yet)
   */
  CRGA.voiceSays = function voiceSays(net, { f0 = null, lean = 0 } = {}) {
    const z = net.z + lean;
    if (net.heard < SURE.heard || (z > SURE.female && z < SURE.male)) return null;
    return { gender: z > 0 ? 'male' : 'female', f0, confidence: 1 / (1 + Math.exp(-Math.abs(z))), voicedSeconds: net.heard / 25, z };
  };
  CRGA.maybeWoman = (net, lean = 0) => net.heard >= MAYBE_FEMALE.heard && net.z + lean < MAYBE_FEMALE.z;

  CRGA.VoiceNet = VoiceNet;
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
