/*
 * Your spoken words (skip word, pause word): you teach one by saying it three times, then the
 * extension listens for that sound. Works for any word in any language, because nothing is transcribed: a small speech
 * model turns sound into features (25 a second), and those are compared with your recordings
 * (dynamic time warping: the same sounds in the same order, a bit faster or slower).
 *
 * This file is the arithmetic only, no browser needed (unit-tested from Node):
 *   Fbank        sound -> 80 mel bands, 100 x a second (the speech model's input)
 *   Projector    speech model output (320 numbers) -> 64 that matter, length 1
 *   Common       how much one frame sounds like any speech at all
 *   WordMatcher  compares the features with the taught word, frame by frame
 *   wordRange / withEcho / teachWord   pick the word out of a recording; the same from further away;
 *                are the recordings good enough?
 *   limits       how well must it fit?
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

  /**
   * Echo, a fan or somebody else's voice make everything fit worse: your word, and any other speech just
   * as much. So every frame also gets a number for how far it is from ALL speech (`frame.common`, 0 on
   * average), and most of that is taken off again when it is compared with your word. Without it 49 % of
   * the words said across a room were heard the first time, with it 73 % (training/skip_word/README.md).
   */
  const COMMON = 0.8;
  class Common {
    /**
     * @param speech ordinary speech (Float32Array(K)[])
     * @param known its own numbers, worked out beforehand (models/kws_common.bin, 255 = 1)
     * @param o { every, closest, mean } (models/kws.json)
     */
    constructor(speech, known, { every, closest, mean }) {
      speech.forEach((x, i) => (x.common = COMMON * (known[i] / 255 - mean)));
      const K = speech[0].length;
      this.some = new Float32Array(Math.ceil(speech.length / every) * K);
      for (let i = 0, o = 0; i < speech.length; i += every, o += K) this.some.set(speech[i], o);
      this.top = new Float64Array(closest);
      this.mean = mean;
    }
    /** @returns the frame, with its number */
    mark(x) {
      const { some, top } = this;
      const K = x.length;
      top.fill(-1);
      for (let o = 0; o < some.length; o += K) {
        let s = 0;
        for (let i = 0; i < K; i++) s += some[o + i] * x[i];
        if (s <= top[0]) continue;
        let k = 0; // (top is sorted, the smallest first)
        for (; k + 1 < top.length && top[k + 1] < s; k++) top[k] = top[k + 1];
        top[k] = s;
      }
      let m = 0;
      for (const v of top) m += v / top.length;
      x.common = COMMON * (1 - m - this.mean);
      return x;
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
    push(x, common = x.common || 0) {
      const { tpl, c1, c2, d1 } = this;
      const M = tpl.length;
      const c = new Float64Array(M);
      const d = new Float64Array(M);
      for (let i = 0; i < M; i++) d[i] = dist(tpl[i], x) - common;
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
    /** How badly what has been said of it so far fits, once it is at least half said (as push() for all of it). */
    halfway() {
      const c = this.warps
        .map(({ c1, tpl }) => {
          let best = FAR;
          for (let i = tpl.length >> 1; i < tpl.length; i++) best = Math.min(best, c1[i] / (i + 1));
          return best;
        })
        .sort((a, b) => a - b);
      return c.length > 1 ? (c[0] + c[1]) / 2 : c[0];
    }
    /** The best match if the sound went on like this; what was heard so far stays as it was. */
    peek(feats) {
      const keep = this.warps.map(({ c1, c2, d1 }) => ({ c1, c2, d1 }));
      let half = FAR;
      const best = Math.min(FAR, ...feats.map((x) => [this.push(x), (half = Math.min(half, this.halfway()))][0]));
      this.warps.forEach((w, i) => Object.assign(w, keep[i]));
      this.peekedHalf = half;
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

  /** Where the word is in a recording: the features from its first to its last loud frame, as [from, to]. */
  function wordRange(samples) {
    const l = levels(samples);
    const sorted = Float32Array.from(l).sort();
    const th = Math.max(sorted[sorted.length - 1] * 0.08, sorted[Math.floor(sorted.length * 0.2)] * 2.5);
    let a = 0;
    while (a < l.length && l[a] <= th) a++;
    let b = l.length - 1;
    while (b > a && l[b] <= th) b--;
    return [a + LAG, b + LAG + 1];
  }

  /**
   * The recording as it would sound from further away: with a room's echo (700 single echoes that fade out
   * over 0.4 s, the high tones softer). You teach the word close to the computer and say it from anywhere.
   * @param wet how loud the echo is, 1 = as loud as the voice itself
   */
  function withEcho(samples, wet, seed = 1) {
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const N = 700;
    const taps = Array.from({ length: N }, () => {
      const at = Math.round((0.003 + 0.417 * rnd()) * RATE);
      return { at, g: (rnd() < 0.5 ? -1 : 1) * Math.pow(10, (-3 * at) / RATE / 0.4) };
    });
    const k = wet / Math.sqrt(taps.reduce((s, t) => s + t.g * t.g, 0));
    const e = new Float32Array(samples.length);
    for (const { at, g } of taps) for (let i = at, a = k * g; i < e.length; i++) e[i] += a * samples[i - at];
    const out = Float32Array.from(samples);
    for (let i = 1; i < e.length; i++) out[i] += 0.55 * e[i] + 0.45 * e[i - 1];
    return out;
  }
  const ECHOES = [0.7, 1.5];

  const MIN_FRAMES = 11; // 0.44 s: shorter words are too easy to hear by accident
  const MAX_FRAMES = 50;

  /** How different two recordings of the word are (lowest cost of finding one in the other). */
  function takesDiffer(a, b) {
    const w = new Warp(a);
    let best = FAR;
    for (const x of padded(b)) best = Math.min(best, w.push(x, 0));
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

  /** How close two of your words are to each other. */
  const alike = (a, b) => Math.min(...b.map((t) => closest(a, padded(t))), ...a.map((t) => closest(b, padded(t))));

  /**
   * Are the recordings good enough?
   * @param speech a sample of ordinary English and Hindi speech (array of Float32Array): the closest
   *   thing in there to your word (`nearest`) says how well a match must fit, see limits()
   * @param other the recordings of your other word, if you have one: it must sound different
   * @returns { ok, nearest } or { ok: false, problem: 'common' | 'alike', nearest }
   */
  function teachWord(templates, speech, other) {
    const nearest = closest(templates, speech);
    if (nearest < 0.3) return { ok: false, problem: 'common', nearest };
    if (other) {
      const a = alike(templates, other); // (52 pairs: the same word again 0.24 at most, another word 0.29 and up in 95 %)
      if (a < 0.25) return { ok: false, problem: 'alike', nearest: a };
    }
    return { ok: true, nearest };
  }

  /**
   * How well must a sound fit to count as your word? Compared with the closest everyday speech:
   *   once   this well, and one time is enough
   *   twice  a bit worse is enough if you said it twice within a few seconds
   * strict: somebody is on screen who must not be skipped by mistake.
   * Per hour of non-stop talking (97 h): strict 0.03 mistakes, otherwise 0.4 (then it hits somebody nobody protects).
   */
  const LIMITS = { strict: { once: 0.75, twice: 0.85 }, normal: { once: 0.85, twice: 0.95 }, most: { once: 0.46, twice: 0.49 } };
  function limits(nearest, strict) {
    const l = strict ? LIMITS.strict : LIMITS.normal;
    return { once: Math.min(LIMITS.most.once, l.once * nearest), twice: Math.min(LIMITS.most.twice, l.twice * nearest) };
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

  CRGA.word = { RATE, FRAME, MELS, MIN_FRAMES, MAX_FRAMES, Fbank, Projector, SpeechHead, Common, Warp, WordMatcher, levels, wordRange, withEcho, ECHOES, takesDiffer, closest, alike, teachWord, limits, packTemplate, unpackTemplate, normalise };
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
