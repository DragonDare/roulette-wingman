/*
 * Takes the stranger's voice out of your microphone's sound, so that your spoken word is heard while they talk.
 *
 * Chrome does this too, but it also swallows much of what you say at the same moment: from across the room only
 * about half of the words got through (training/skip_word/README.md). Here the stranger's sound is known exactly:
 *   1. An adaptive filter learns how it comes back through loudspeaker, room and microphone, and subtracts that
 *      (a partitioned frequency-domain Kalman filter: it hardly gets confused when you talk at the same time).
 *   2. What is still left of them is turned down, frequency by frequency, as far as they usually leave something
 *      behind while you are silent. Never fully: that would cut holes into your voice.
 *   3. `you` says how clearly you were talking: how much more there is than what is usually left of them and the
 *      noise of the room. (Their muffled rest alone sounds like almost any word now and then.)
 *
 * Pure arithmetic, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  const B = 256; // samples per step: 16 ms at 16 kHz
  const N = 2 * B;
  const F = B + 1;
  const PARTS = 26; // 0.42 s of echo
  const KEEP = 0.999; // how steady the room is taken to be
  const OVER = 3; // turn down three times what usually is left ...
  const FLOOR = 0.15; // ... but at most to this
  const REST = 0.3; // no more than this share of their echo's power can be left
  const PROOF = 0.16; // it works if it has brought the sound down to this (power) at a time when only they talked ...
  const RECENT = 1900; // ... in the last 30 s of their talking. (With headphones there is nothing to take out)
  const LEARN = 190; // steps of their sound (3 s) until the room is known
  const VOICE = [6, 130]; // 190 Hz - 4 kHz, where voices are
  const SECOND = 62; // steps

  // ---------- Fourier transform of N complex numbers, in place ----------
  const COS = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N));
  const SIN = Float64Array.from({ length: N / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / N));
  const FLIP = Uint16Array.from({ length: N }, (_, i) => {
    let r = 0;
    for (let b = 1; b < N; b <<= 1) r = (r << 1) | (i & b ? 1 : 0);
    return r;
  });
  /** @param dir -1: forward, 1: backward (not divided by N) */
  function fft(re, im, dir) {
    for (let i = 0; i < N; i++) {
      const j = FLIP[i];
      if (j > i) {
        const a = re[i];
        const b = im[i];
        re[i] = re[j];
        im[i] = im[j];
        re[j] = a;
        im[j] = b;
      }
    }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let k = 0; k < half; k++) {
        const c = COS[k * step];
        const s = dir * SIN[k * step];
        for (let i = k; i < N; i += size) {
          const j = i + half;
          const a = re[j] * c - im[j] * s;
          const b = re[j] * s + im[j] * c;
          re[j] = re[i] - a;
          im[j] = im[i] - b;
          re[i] += a;
          im[i] += b;
        }
      }
    }
  }
  const WINDOW = Float64Array.from({ length: N }, (_, i) => Math.sin((Math.PI * i) / N));

  class EchoRemover {
    constructor() {
      this.re = new Float64Array(N);
      this.im = new Float64Array(N);
      this.reset();
    }

    reset() {
      const parts = () => Array.from({ length: PARTS }, () => new Float64Array(F));
      [this.xr, this.xi, this.x2, this.hr, this.hi] = [parts(), parts(), parts(), parts(), parts()]; // their last sounds, the filter
      this.p = parts().map((a) => a.fill(0.1)); // how unsure the filter is
      this.psi = new Float64Array(F).fill(1e-3); // what is not them
      this.head = 0; // where the newest sound is in xr / xi / x2
      this.oldFar = new Float64Array(B);
      this.oldE = new Float64Array(B);
      this.oldY = new Float64Array(B);
      this.tail = new Float64Array(B);
      this.echo2 = new Float64Array(F); // their echo, as calculated (its power, fading slowly)
      this.num = new Float64Array(F).fill(1e-4); // num / den: how much of it usually is left
      this.den = new Float64Array(F).fill(1e-3);
      this.gain = new Float64Array(F).fill(1);
      this.steps = 0; // steps with an echo so far
      this.level = null; // of the voice's frequencies (smoothed), and its lowest in each of the last 5 s: the room's noise
      this.lows = [Infinity, Infinity, Infinity, Infinity, Infinity];
      this.count = 0;
      this.you = []; // per step of the last process(): how much more than them and the noise, in dB (-5 ... 15)
      this.before = this.after = 0; // the microphone's power, and what is left of it (smoothed)
      this.worse = 0;
      this.worked = -Infinity; // the last step in which it proved to work
      this.best = 1; // the least that was left (power), slowly forgotten
    }

    get ready() {
      return this.steps >= LEARN && this.steps - this.worked < RECENT;
    }

    /** How much quieter it makes them, in dB */
    get takenOut() {
      return -10 * Math.log10(this.best + 1e-9);
    }

    /**
     * @param far what they sent, @param mic what your microphone heard (same length, a multiple of 256, 16 kHz)
     * @returns your voice (16 ms late)
     */
    process(far, mic) {
      const out = new Float32Array(mic.length);
      this.you = [];
      for (let o = 0; o + B <= mic.length; o += B) this.step(far, mic, o, out);
      return out;
    }

    step(far, mic, o, out) {
      const { re, im, psi } = this;
      // ---- their newest sound ----
      this.head = (this.head + PARTS - 1) % PARTS;
      const h = this.head;
      let power = 0;
      for (let i = 0; i < B; i++) {
        re[i] = this.oldFar[i];
        re[B + i] = this.oldFar[i] = far[o + i];
      }
      im.fill(0);
      fft(re, im, -1);
      for (let k = 0; k < F; k++) {
        this.xr[h][k] = re[k];
        this.xi[h][k] = im[k];
        this.x2[h][k] = re[k] * re[k] + im[k] * im[k];
      }
      for (const a of this.x2) for (let k = 0; k < F; k++) power += a[k];
      const on = power > 1e-6 * PARTS * F;

      // ---- 1. the echo it makes, taken off ----
      const y = new Float64Array(B);
      const e = new Float64Array(B);
      if (on) {
        re.fill(0);
        im.fill(0);
        for (let q = 0; q < PARTS; q++) {
          const s = (h + q) % PARTS;
          const [xr, xi, hr, hi] = [this.xr[s], this.xi[s], this.hr[q], this.hi[q]];
          for (let k = 0; k < F; k++) {
            re[k] += xr[k] * hr[k] - xi[k] * hi[k];
            im[k] += xr[k] * hi[k] + xi[k] * hr[k];
          }
        }
        for (let k = 1; k < B; k++) {
          re[N - k] = re[k];
          im[N - k] = -im[k];
        }
        im[0] = im[B] = 0;
        fft(re, im, 1);
        for (let i = 0; i < B; i++) y[i] = re[B + i] / N;
      }
      let heard = 0;
      let left = 0;
      for (let i = 0; i < B; i++) {
        const m = mic[o + i];
        e[i] = m - y[i];
        heard += m * m;
        left += e[i] * e[i];
      }
      if (on) {
        this.learn(e, h);
        // (it makes things worse, for 0.7 s: the room or the sound path has changed; start afresh)
        this.before = 0.95 * this.before + 0.05 * heard;
        this.after = 0.95 * this.after + 0.05 * left;
        if (this.after < PROOF * this.before && this.after > 0) this.worked = this.steps;
        this.best = Math.min(1.001 * this.best, this.after / (this.before + 1e-12) || 1, 1);
        this.worse = this.after > this.before && this.after > 1e-3 ? this.worse + 1 : 0;
        if (this.worse > 45) {
          const { tail } = this;
          this.reset();
          this.tail = tail;
        }
      }

      // ---- 2. what is left of them, turned down ----
      const both = [new Float64Array(N), new Float64Array(N)]; // (two real signals in one transform)
      for (let i = 0; i < B; i++) {
        both[0][i] = WINDOW[i] * this.oldE[i];
        both[0][B + i] = WINDOW[B + i] * e[i];
        both[1][i] = WINDOW[i] * this.oldY[i];
        both[1][B + i] = WINDOW[B + i] * y[i];
      }
      this.oldE = e;
      this.oldY = y;
      fft(both[0], both[1], -1);
      const er = new Float64Array(F);
      const ei = new Float64Array(F);
      const e2 = new Float64Array(F);
      let echo = 0;
      for (let k = 0; k < F; k++) {
        const j = (N - k) % N;
        er[k] = (both[0][k] + both[0][j]) / 2;
        ei[k] = (both[1][k] - both[1][j]) / 2;
        const yr = (both[1][k] + both[1][j]) / 2;
        const yi = (both[0][j] - both[0][k]) / 2;
        e2[k] = er[k] * er[k] + ei[k] * ei[k];
        this.echo2[k] = Math.max(0.75 * this.echo2[k], yr * yr + yi * yi);
        echo += this.echo2[k];
      }
      const { gain, num, den, echo2 } = this;
      this.you.push(this.howMuchYou(e2));
      if (on) this.steps++;
      if (on && echo > 1e-5) {
        let is = 0;
        let usual = 1e-12;
        for (let k = 0; k < F; k++) num[k] = Math.min(num[k], REST * den[k]);
        for (let k = 4; k < 200; k++) {
          is += e2[k];
          usual += (num[k] / den[k]) * echo2[k];
        }
        // no more than usual: you are silent, and all that is left is them
        const silent = is < 3 * usual || this.steps < 60;
        const g = new Float64Array(F);
        for (let k = 0; k < F; k++) {
          if (silent) {
            num[k] = 0.97 * num[k] + 0.03 * e2[k];
            den[k] = 0.97 * den[k] + 0.03 * echo2[k];
          } else num[k] *= 1.0005;
          g[k] = Math.min(1, Math.max(FLOOR, 1 - (OVER * (num[k] / den[k]) * echo2[k]) / (e2[k] + 1e-12)));
        }
        for (let k = 0; k < F; k++) gain[k] = 0.25 * g[Math.max(0, k - 1)] + 0.5 * g[k] + 0.25 * g[Math.min(B, k + 1)];
      } else for (let k = 0; k < F; k++) gain[k] = Math.min(1, 1.5 * gain[k] + 0.05);
      for (let k = 0; k < F; k++) {
        re[k] = er[k] * gain[k];
        im[k] = ei[k] * gain[k];
      }
      for (let k = 1; k < B; k++) {
        re[N - k] = re[k];
        im[N - k] = -im[k];
      }
      im[0] = im[B] = 0;
      fft(re, im, 1);
      for (let i = 0; i < B; i++) {
        out[o + i] = this.tail[i] + (WINDOW[i] * re[i]) / N;
        this.tail[i] = (WINDOW[B + i] * re[B + i]) / N;
      }
    }

    howMuchYou(e2) {
      const { num, den, echo2, lows } = this;
      let all = 0;
      let them = 0;
      for (let k = VOICE[0]; k < VOICE[1]; k++) {
        all += e2[k];
        them += (num[k] / den[k]) * echo2[k];
      }
      this.level = this.level == null ? all : 0.8 * this.level + 0.2 * all;
      if (this.count++ % SECOND === 0) {
        lows.shift();
        lows.push(Infinity);
      }
      lows[4] = Math.min(lows[4], this.level);
      return Math.max(-5, Math.min(15, 10 * Math.log10((all + 1e-12) / (them + 3 * Math.min(...lows) + 1e-9))));
    }

    /** What the filter gets wrong (e) tells it how to do better, the more it is unsure and the less it is you talking. */
    learn(e, h) {
      const { re, im, psi } = this;
      re.fill(0);
      im.fill(0);
      re.set(e, B);
      fft(re, im, -1);
      const r = new Float64Array(F);
      const er = re.slice(0, F);
      const ei = im.slice(0, F);
      for (let q = 0; q < PARTS; q++) {
        const p = this.p[q];
        const x2 = this.x2[(h + q) % PARTS];
        for (let k = 0; k < F; k++) r[k] += p[k] * x2[k];
      }
      for (let k = 0; k < F; k++) {
        psi[k] = 0.9 * psi[k] + 0.1 * (er[k] * er[k] + ei[k] * ei[k]);
        r[k] = 1 / (r[k] + psi[k] + 1e-8);
      }
      const K2 = KEEP * KEEP;
      for (let q = 0; q < PARTS; q += 2) {
        // two parts at a time: a + i b in one transform
        for (let two = 0; two < 2; two++) {
          const s = (h + q + two) % PARTS;
          const [p, xr, xi] = [this.p[q + two], this.xr[s], this.xi[s]];
          for (let k = 0; k < F; k++) {
            const m = p[k] * r[k];
            const gr = m * (xr[k] * er[k] + xi[k] * ei[k]);
            const gi = m * (xr[k] * ei[k] - xi[k] * er[k]);
            if (!two) {
              re[k] = gr;
              im[k] = gi;
              if (k && k < B) {
                re[N - k] = gr;
                im[N - k] = -gi;
              } else im[k] = 0;
            } else {
              const i = k && k < B ? gi : 0;
              re[k] -= i;
              im[k] += gr;
              if (k && k < B) {
                re[N - k] += i;
                im[N - k] += gr;
              }
            }
          }
        }
        fft(re, im, 1);
        for (let i = 0; i < B; i++) {
          re[i] /= N;
          im[i] /= N;
          re[B + i] = im[B + i] = 0; // (an echo comes after the sound, not before)
        }
        fft(re, im, -1);
        for (let two = 0; two < 2; two++) {
          const s = (h + q + two) % PARTS;
          const [p, hr, hi, x2] = [this.p[q + two], this.hr[q + two], this.hi[q + two], this.x2[s]];
          for (let k = 0; k < F; k++) {
            const j = (N - k) % N;
            hr[k] = KEEP * (hr[k] + (two ? im[k] + im[j] : re[k] + re[j]) / 2);
            hi[k] = KEEP * (hi[k] + (two ? re[j] - re[k] : im[k] - im[j]) / 2);
            p[k] = K2 * (1 - 0.5 * p[k] * r[k] * x2[k]) * p[k] + (1 - K2) * Math.max(hr[k] * hr[k] + hi[k] * hi[k], 1e-6);
          }
        }
      }
    }
  }

  CRGA.EchoRemover = EchoRemover;
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
