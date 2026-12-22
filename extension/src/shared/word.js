/*
 * Your spoken words (skip word, pause word): you teach one by saying it three times, then the
 * extension listens for that sound. Works for any word in any language, because nothing is transcribed: a small speech
 * model turns sound into features (25 a second), and those are compared with your recordings
 * (dynamic time warping: the same sounds in the same order, a bit faster or slower).
 *
 * This file is the arithmetic only, no browser needed (unit-tested from Node):
 *   Fbank        sound -> 80 mel bands, 100 x a second (the speech model's input)
 *   Projector    speech model output (320 numbers) -> 64 that matter, length 1
 *   WordMatcher  compares the features with the taught word, frame by frame
 *   wordPart / teachWord   pick the word out of a recording; check three recordings, set the threshold
 * Reference implementation and measurements: training/skip_word/.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  const RATE = 16000;
  const WIN = 400; // 25 ms
  const HOP = 160; // 10 ms
  const NFFT = 512;
  const MELS = 80;

  // ---------- 80 log-mel bands (same as Kaldi's, which the model was trained on) ----------
  const window_ = new Float64Array(WIN).map((_, n) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (WIN - 1)), 0.85));
  const mel = (f) => 1127 * Math.log(1 + f / 700);
  const bank = (() => {
    const lo = mel(20);
    const d = (mel(7600) - lo) / (MELS + 1);
    const out = [];
    for (let b = 0; b < MELS; b++) {
      const l = lo + b * d;
      const c = l + d;
      const r = c + d;
      let first = -1;
      const w = [];
      for (let k = 0; k < NFFT / 2; k++) {
        const m = mel((k * RATE) / NFFT);
        if (m <= l || m >= r) continue;
        if (first < 0) first = k;
        w.push(m <= c ? (m - l) / (c - l) : (r - m) / (r - c));
      }
      out.push({ first: Math.max(0, first), w: Float64Array.from(w) });
    }
    return out;
  })();
  const cosT = new Float64Array(NFFT / 2).map((_, i) => Math.cos((2 * Math.PI * i) / NFFT));
  const sinT = new Float64Array(NFFT / 2).map((_, i) => -Math.sin((2 * Math.PI * i) / NFFT));
  const rev = new Uint16Array(NFFT).map((_, i) => {
    let r = 0;
    for (let b = 1, v = i; b < NFFT; b <<= 1, v >>= 1) r = (r << 1) | (v & 1);
    return r;
  });
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  function fft() {
    for (let i = 0; i < NFFT; i++) {
      const j = rev[i];
      if (j > i) [re[i], re[j]] = [re[j], re[i]]; // (im is all zero here)
    }
    for (let size = 2; size <= NFFT; size <<= 1) {
      const half = size >> 1;
      const step = NFFT / size;
      for (let s = 0; s < NFFT; s += size) {
        for (let k = 0; k < half; k++) {
          const c = cosT[k * step];
          const q = sinT[k * step];
          const a = s + k;
          const b = a + half;
          const tr = re[b] * c - im[b] * q;
          const ti = re[b] * q + im[b] * c;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }

  /** Streaming: push() sound as it arrives, get the frames that are complete. */
  class Fbank {
    constructor() {
      this.reset();
    }
    reset() {
      this.buf = new Float32Array(0);
      this.base = 0; // sample number of buf[0]
      this.t = 0; // next frame; frame t covers samples 160t-120 ... 160t+280
    }
    /** @param samples Float32Array, 16 kHz, -1..1  @returns Float32Array(80)[] */
    push(samples) {
      const buf = new Float32Array(this.buf.length + samples.length);
      buf.set(this.buf);
      buf.set(samples, this.buf.length);
      const out = [];
      const end = this.base + buf.length;
      for (; this.t * HOP - 120 + WIN <= end; this.t++) {
        const start = this.t * HOP - 120;
        let mean = 0;
        for (let i = 0; i < WIN; i++) {
          let p = start + i;
          if (p < 0) p = -p - 1; // mirrored at the very beginning
          im[i] = buf[p - this.base];
          mean += im[i];
        }
        mean /= WIN;
        let prev = im[0] - mean;
        for (let i = 0; i < WIN; i++) {
          const v = im[i] - mean;
          re[i] = (v - 0.97 * prev) * window_[i];
          prev = v;
        }
        re.fill(0, WIN);
        im.fill(0);
        fft();
        const f = new Float32Array(MELS);
        for (let b = 0; b < MELS; b++) {
          const { first, w } = bank[b];
          let s = 0;
          for (let k = 0; k < w.length; k++) {
            const j = first + k;
            s += w[k] * (re[j] * re[j] + im[j] * im[j]);
          }
          f[b] = Math.log(Math.max(s, 1.1920929e-7));
        }
        out.push(f);
      }
      const keep = Math.max(this.base, this.t * HOP - 120);
      this.buf = buf.slice(keep - this.base);
      this.base = keep;
      return out;
    }
  }

  function normalise(v) {
    let n = 0;
    for (let i = 0; i < v.length; i++) n += v[i] * v[i];
    n = 1 / Math.max(1e-6, Math.sqrt(n));
    for (let i = 0; i < v.length; i++) v[i] *= n;
    return v;
  }

  class Projector {
    /** @param mean Float32Array(D)  @param rows Float32Array(K * D) */
    constructor(mean, rows) {
      this.mean = mean;
      this.rows = rows;
      this.dim = rows.length / mean.length;
    }
    /** one model output frame, at data[off ...] -> unit-length Float32Array(K) */
    apply(data, off = 0) {
      const D = this.mean.length;
      const out = new Float32Array(this.dim);
      for (let k = 0; k < this.dim; k++) {
        let s = 0;
        for (let i = 0, r = k * D; i < D; i++) s += (data[off + i] - this.mean[i]) * this.rows[r + i];
        out[k] = s;
      }
      return normalise(out);
    }
  }

  /**
   * "Is this a sound of speech?" for one output frame of the speech model (made by training/skip_word/
   * export_speech.py). The model writes, 25 times a second, which piece of a word it hears, or nothing.
   */
  class SpeechHead {
    /** @param bin ArrayBuffer: models/kws_speech.bin */
    constructor(bin) {
      const [n, d] = new Int32Array(bin, 0, 2);
      let o = 8;
      const floats = (k) => {
        const a = new Float32Array(bin, o, k);
        o += 4 * k;
        return a;
      };
      this.n = n;
      this.context = floats(d); // as if nothing had been said before
      this.bias = floats(n);
      this.scale = floats(n);
      this.weight = new Int8Array(bin, o, n * d);
      this.x = new Float32Array(d);
      this.y = new Float32Array(n);
    }
    /** @returns P(speech) of the frame at data[off ...] */
    speech(data, off = 0) {
      const { n, x, y, context, bias, scale, weight } = this;
      const d = x.length;
      for (let i = 0; i < d; i++) x[i] = Math.tanh(data[off + i] + context[i]);
      let max = -Infinity;
      for (let k = 0; k < n; k++) {
        let s = 0;
        for (let i = 0, r = k * d; i < d; i++) s += weight[r + i] * x[i];
        y[k] = s * scale[k] + bias[k];
        if (y[k] > max) max = y[k];
      }
      let sum = 0;
      for (let k = 0; k < n; k++) sum += y[k] = Math.exp(y[k] - max);
      return 1 - (y[0] + y[2]) / sum; // (0: nothing, 2: unknown)
    }
  }

  const FAR = 9;
  const dist = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return 1 - s;
  };

  /**
   * One recording of the word against a running stream of features. push() returns how badly the
   * best match that ends right now fits (0 = identical, ~0.5 and up = something else).
   * Allowed speeds: half to double.
   */
  class Warp {
    constructor(tpl) {
      this.tpl = tpl;
      this.reset();
    }
    reset() {
      const M = this.tpl.length;
      this.c1 = new Float64Array(M).fill(FAR); // costs one frame ago
      this.c2 = new Float64Array(M).fill(FAR); // two frames ago
      this.d1 = new Float64Array(M).fill(FAR); // distances one frame ago
    }
    push(x) {
      const { tpl, c1, c2, d1 } = this;
      const M = tpl.length;
      const c = new Float64Array(M);
      const d = new Float64Array(M);
      for (let i = 0; i < M; i++) d[i] = dist(tpl[i], x);
      c[0] = d[0];
      for (let i = 1; i < M; i++) {
        const same = c1[i - 1] + d[i];
        const slower = c2[i - 1] + 0.5 * d[i] + 0.5 * d1[i] + 0.02;
        const faster = (i >= 2 ? c1[i - 2] : 0) + d[i - 1] + d[i];
        c[i] = Math.min(same, slower, faster);
      }
      this.c2 = c1;
      this.c1 = c;
      this.d1 = d;
      return c[M - 1] / M;
    }
  }

  /** All recordings together: the average of the two that fit best. */
  class WordMatcher {
    constructor(templates) {
      this.warps = templates.map((t) => new Warp(t));
    }
    reset() {
      for (const w of this.warps) w.reset();
    }
    push(x) {
      const c = this.warps.map((w) => w.push(x)).sort((a, b) => a - b);
      return c.length > 1 ? (c[0] + c[1]) / 2 : c[0];
    }
    /** Has the word begun, by the look of it? (Its first third or more fits, in two of the recordings.) */
    begun(limit) {
      let n = 0;
      for (const { c1, tpl } of this.warps) {
        for (let i = Math.floor(tpl.length / 3); i < tpl.length; i++) {
          if (c1[i] <= limit * (i + 1)) {
            n++;
            break;
          }
        }
      }
      return n >= Math.min(2, this.warps.length);
    }
    /** The best match if the sound went on like this; what was heard so far stays as it was. */
    peek(feats) {
      const keep = this.warps.map(({ c1, c2, d1 }) => ({ c1, c2, d1 }));
      const best = Math.min(FAR, ...feats.map((x) => this.push(x)));
      this.warps.forEach((w, i) => Object.assign(w, keep[i]));
      return best;
    }
  }

  const FRAME = 640; // samples per feature frame (25 a second)
  const LAG = 2; // the features trail the sound by about this many frames

  /** Loudness of every feature frame. */
  function levels(samples) {
    const out = new Float32Array(Math.floor(samples.length / FRAME));
    for (let i = 0; i < out.length; i++) {
      let s = 0;
      for (let k = i * FRAME; k < (i + 1) * FRAME; k++) s += samples[k] * samples[k];
      out[i] = Math.sqrt(s / FRAME);
    }
    return out;
  }

  /** Where the word is in a recording: the features from its first to its last loud frame. */
  function wordPart(samples, feats) {
    const l = levels(samples);
    const sorted = Float32Array.from(l).sort();
    const th = Math.max(sorted[sorted.length - 1] * 0.08, sorted[Math.floor(sorted.length * 0.2)] * 2.5);
    let a = 0;
    while (a < l.length && l[a] <= th) a++;
    let b = l.length - 1;
    while (b > a && l[b] <= th) b--;
    return feats.slice(a + LAG, b + LAG + 1);
  }

  const MIN_FRAMES = 11; // 0.44 s: shorter words are too easy to hear by accident
  const MAX_FRAMES = 50;

  /** How different two recordings of the word are (lowest cost of finding one in the other). */
  function takesDiffer(a, b) {
    const w = new Warp(a);
    let best = FAR;
    for (const x of padded(b)) best = Math.min(best, w.push(x));
    return best;
  }

  /** The closest thing to a word (its recordings) anywhere in some speech. */
  function closest(templates, speech) {
    const m = new WordMatcher(templates);
    let best = FAR;
    for (const x of speech) best = Math.min(best, m.push(x));
    return best;
  }
  const padded = (t) => [t[0], t[0], t[0], ...t, t[t.length - 1], t[t.length - 1], t[t.length - 1]];

  /**
   * Are the recordings good enough, and how close must a match be?
   * The word is compared with a sample of ordinary English and Hindi speech: the threshold stays
   * 20 % below the closest thing in there. Your other word must stay out of reach too, both ways
   * (by 10 %: with 78 pairs of different words nothing was refused, and neither was ever taken for
   * the other; the same word taught twice was always refused).
   * @param speech features of ordinary speech (array of Float32Array)
   * @param other your other word { templates, threshold }, if you have one
   * @returns { ok, threshold, nearest } or { ok: false, problem: 'common' | 'alike' }
   */
  function teachWord(templates, speech, other) {
    const nearest = closest(templates, speech);
    if (nearest < 0.33) return { ok: false, problem: 'common', nearest };
    let threshold = Math.min(0.4, Math.max(0.24, 0.8 * nearest));
    if (other) {
      const alike = Math.min(...other.templates.map((t) => closest(templates, padded(t))));
      const back = Math.min(...templates.map((t) => closest(other.templates, padded(t))));
      if (0.9 * alike < 0.24 || 0.9 * back < other.threshold) return { ok: false, problem: 'alike', nearest: Math.min(alike, back) };
      threshold = Math.min(threshold, 0.9 * alike);
    }
    return { ok: true, threshold, nearest };
  }

  // ---------- saving: features as int8 in base64 (a few KB; no sound is stored) ----------
  const Q = 120;
  function packTemplate(t) {
    let s = '';
    for (const f of t) for (const v of f) s += String.fromCharCode((Math.max(-127, Math.min(127, Math.round(v * Q))) + 256) & 255);
    return btoa(s);
  }
  function unpackTemplate(b64, dim) {
    const s = atob(b64);
    const out = [];
    for (let o = 0; o + dim <= s.length; o += dim) {
      const f = new Float32Array(dim);
      for (let i = 0; i < dim; i++) f[i] = (s.charCodeAt(o + i) << 24) >> 24;
      out.push(normalise(f));
    }
    return out;
  }

  CRGA.word = { RATE, FRAME, MELS, MIN_FRAMES, MAX_FRAMES, Fbank, Projector, SpeechHead, Warp, WordMatcher, levels, wordPart, takesDiffer, teachWord, packTemplate, unpackTemplate, normalise };
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
