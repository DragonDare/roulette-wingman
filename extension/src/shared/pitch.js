/*
 * Voice gender estimation from pitch (fundamental frequency, F0).
 *
 * Adult male speaking pitch is typically ~85-155 Hz, adult female ~165-255 Hz.
 * We detect voiced speech, estimate F0 per 40 ms frame with the YIN algorithm,
 * and classify the median F0 of the first ~0.6 s of voiced speech.
 *
 * Pure logic, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  /** Average-decimate a buffer by an integer factor (crude low-pass + downsample). */
  function decimate(buf, factor) {
    if (factor <= 1) return buf;
    const n = Math.floor(buf.length / factor);
    const out = new Float32Array(n);
    for (let i = 0, k = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < factor; j++) s += buf[k++];
      out[i] = s / factor;
    }
    return out;
  }

  /**
   * YIN pitch estimator (de Cheveigné & Kawahara, 2002).
   * @returns {f0, clarity} or null when the frame is not clearly periodic.
   */
  function yin(buf, sampleRate, minF = 70, maxF = 400, threshold = 0.2) {
    const tauMin = Math.max(2, Math.floor(sampleRate / maxF));
    const tauMax = Math.min(Math.ceil(sampleRate / minF), Math.floor(buf.length / 2));
    if (tauMax <= tauMin + 2) return null;
    const W = buf.length - tauMax;

    const d = new Float32Array(tauMax + 2);
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let j = 0; j < W; j++) {
        const diff = buf[j] - buf[j + tau];
        s += diff * diff;
      }
      d[tau] = s;
    }
    // cumulative mean normalised difference
    const c = new Float32Array(tauMax + 2);
    c[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      running += d[tau];
      c[tau] = running > 0 ? (d[tau] * tau) / running : 1;
    }

    let tau = -1;
    for (let t = tauMin; t <= tauMax; t++) {
      if (c[t] < threshold) {
        while (t + 1 <= tauMax && c[t + 1] < c[t]) t++;
        tau = t;
        break;
      }
    }
    if (tau < 0) return null;

    let refined = tau;
    if (tau > 1 && tau < tauMax) {
      const a = c[tau - 1], b = c[tau], g = c[tau + 1];
      const den = a - 2 * b + g;
      if (den > 0) refined = tau + (0.5 * (a - g)) / den;
    }
    return { f0: sampleRate / refined, clarity: 1 - c[tau] };
  }

  function median(arr) {
    const s = Array.from(arr).sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function rms(buf) {
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    return Math.sqrt(s / buf.length);
  }

  /**
   * Strings pitch readings (one every ~40 ms) into syllables: readings close in pitch, one missed
   * reading in between allowed. A run counts if it is syllable-sized and its pitch moves the way a
   * voice does; a hum, a beep or a ringing glass holds one pitch, a squeak or a clink is too short.
   */
  class Syllables {
    constructor({ minRun = 2, maxRun = 25, jump = 0.1, gap = 1, flat = 0.004 } = {}) {
      Object.assign(this, { minRun, maxRun, jump, gap, flat });
      this.run = [];
      this.missed = 0;
    }
    /** @param f0 Hz, or null (no pitch)  @returns a finished syllable {f0s, seconds, f0} or null */
    push(f0, dt) {
      if (f0 == null) return ++this.missed > this.gap ? this.end() : null;
      const last = this.run[this.run.length - 1];
      let done = null;
      if (last && Math.abs(Math.log(f0 / last.f0)) > this.jump * (1 + this.missed)) done = this.end();
      this.missed = 0;
      this.run.push({ f0, dt });
      return done;
    }
    end() {
      const run = this.run;
      this.run = [];
      this.missed = 0;
      if (run.length < this.minRun || run.length > this.maxRun) return null;
      const logs = run.map((r) => Math.log(r.f0));
      const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
      if (Math.sqrt(logs.reduce((a, b) => a + (b - mean) ** 2, 0) / logs.length) < this.flat) return null;
      return { f0s: run.map((r) => r.f0), seconds: run.reduce((a, r) => a + r.dt, 0), f0: Math.exp(mean) };
    }
  }

  // Male or female, relative to the threshold (165 Hz): the median pitch, at once or (`slow`) only after
  // maxSeconds of voice; and the outer fifths must not contradict it: a woman's lower stretches and a
  // man's lively ones have the other's median for a moment, but not the other's whole range.
  // Measured on talks by 19 men and 20 women (LibriSpeech), quiet to loud rooms: women called male
  // 1.8 -> 0.7 %, men called female 3.2 -> 2.5 %, as many recognised as before, men ~0.5 s later.
  // 58 computer voices that were not used to choose this: women as before, men 17 -> 15 %.
  const LIMITS = { male: -17, maleSlow: -10, maleTop: 25, femaleBottom: -15 };

  /**
   * The stranger's voice, while their camera shows no face. Two questions, two strictness levels:
   *  - talking?  (talkSeconds; stops the "nobody there" skip; the speech model in stranger-ear.js answers
   *    this better, so it only counts for a few seconds while that is running): any syllable above the room's slow
   *    noise estimate. Lenient: a woman talking in a loud room must not be skipped as "nobody". So a
   *    second look at the low range only (below ~2 kHz, where a voice is strongest and hiss and typing
   *    aren't), less strict about how clean the pitch is, but stricter about it moving (music holds
   *    its notes). Pretend talks (test/sim/talking.mjs): women in loud rooms skipped as "nobody"
   *    31 -> 24 %, and empty chats with music or traffic behind them don't stay longer.
   *  - male or female? (the verdict; female keeps her for good and calls you over): only syllables
   *    clearly above the room's steady sound (a low percentile of the last 2 s: a hum, a fan or the
   *    din of an office is learnt within a second or two), at least 0.6 s of them within 15 s, with
   *    pitches that differ the way speech does. Office noise, beeps, clinks, chatter and music in the
   *    background were called "female" 69 % of the time before; now about 2 %. Several people talking
   *    nearby (2-10 voices, nobody on camera; `test/sim/talking.mjs`): 59 -> 13 % within a minute
   *    since syllables must be 5 times (was 3) louder than the room. A woman in a quiet room is
   *    still recognised (97 -> 94 %, a second later), in a loud one mostly not any more. For her
   *    there is maybeFemale (3 times louder is enough): she may be silent for longer. A man's voice
   *    needs only 3 times too: "female" is what must not be said lightly (it calls you over and
   *    stays), and with 5 times half of the men in loud rooms were missed (59 -> 32 %).
   * Measured on LibriSpeech (20 women, 20 men) and Hindi FLEURS speech mixed with office noise.
   */
  class VoiceGenderEstimator {
    constructor(settings = {}) {
      this.configure(settings);
      this.reset();
    }

    configure(s) {
      this.thresholdHz = s.voiceThresholdHz ?? 165;
      this.marginHz = s.voiceMarginHz ?? 12;
      this.minSeconds = s.voiceMinSeconds ?? 0.6;
      this.maxSeconds = s.voiceMaxSeconds ?? 2.0;
      this.minRms = 0.004; // ~ -48 dBFS: anything quieter doesn't count for male / female
      this.talkRms = 0.002; // ~ -54 dBFS: anything quieter is silence (a soft voice is still talking)
      this.above = 5; // a syllable must be this many times louder than the room's steady sound
      this.aboveMaybe = 3; // the same for "male" and for maybeFemale
      this.syllablesNeeded = 4;
      this.within = 15; // s: somebody who talks to you says that much in one go, not now and then
      this.spread = 0.03; // the syllables' pitches must differ (speech), not all be one note
    }

    /** Forget everything, including the background-noise estimate (new stranger). */
    reset() {
      this.noise = this.minRms;
      this.levels = [];
      this.clock = 0; // s of sound so far
      this.maybeFemale = false; // sounds like a woman, but not sure enough for a verdict
      this.resetUtterance();
    }

    /** Forget collected pitches but keep the noise estimate. */
    resetUtterance() {
      this.f0s = [];
      this.voicedSeconds = 0; // in syllables that count for the verdict
      this.talkSeconds = 0; // in any syllable (somebody is talking)
      this.syllables = [];
      this.lastRms = 0;
      this.pitched = false;
      this.talk = new Syllables({ flat: 0.008 });
      this.lowTalk = new Syllables({ flat: 0.008 });
      this.clear = new Syllables();
      this.fair = new Syllables();
      this.fairSyllables = [];
    }

    /**
     * Feed one frame of mono audio (~40 ms; call every ~40 ms).
     * @param samples Float32Array (-1..1)
     * @param sampleRate Hz
     * @param dt seconds of real time this frame represents (the polling interval)
     * @returns null or a verdict {gender, f0, confidence, voicedSeconds}
     */
    push(samples, sampleRate, dt = 0.04) {
      const level = rms(samples);
      this.lastRms = level;
      // slow noise estimate: drops instantly to quiet levels, rises slowly (~5 %/s)
      if (level < this.noise) this.noise = Math.max(1e-4, level);
      else this.noise *= 1 + 0.05 * dt;
      // the room's steady sound: 15th percentile of the last 2 s
      this.levels.push(level);
      if (this.levels.length > 50) this.levels.shift();
      const sorted = [...this.levels].sort((a, b) => a - b);
      const steady = Math.max(this.noise, sorted[Math.floor(0.15 * (sorted.length - 1))]);

      let f0 = null;
      let low = null; // the pitch in the low range, where only talking / not talking matters
      if (level >= Math.max(this.talkRms, this.noise * 3)) {
        // up to 1500 Hz, so that a beep or a clink is not mistaken for a voice an octave or two lower
        const factor = Math.max(1, Math.round(sampleRate / 16000));
        const p = yin(decimate(samples, factor), sampleRate / factor, 70, 1500, 0.2);
        if (p && p.f0 >= 70 && p.f0 <= 380) f0 = low = p.f0;
        else {
          const k = Math.max(1, Math.round(sampleRate / 4000));
          const q = yin(decimate(samples, k), sampleRate / k, 70, 1500, 0.3);
          if (q && q.f0 >= 80 && q.f0 <= 380) low = q.f0;
        }
      }
      this.pitched = f0 != null; // a voice-like sound right now
      const step = Math.min(dt, 0.1);
      this.clock += step;
      const t = this.talk.push(f0, step);
      const t2 = this.lowTalk.push(low, step);
      if (t || t2) this.talkSeconds += (t || t2).seconds;
      const loud = (times) => (f0 != null && level >= Math.max(this.minRms, steady * times) ? f0 : null);
      const recent = (list, y) => [...list, { ...y, at: this.clock }].filter((q) => this.clock - q.at <= this.within);
      const m = this.fair.push(loud(this.aboveMaybe), step);
      if (m && !this.maybeFemale) {
        this.fairSyllables = recent(this.fairSyllables, m);
        const v = this.decide(this.fairSyllables);
        if (v && v.gender === 'female') this.maybeFemale = true;
        else if (v) return v; // (a man)
      }
      const c = this.clear.push(loud(this.above), step);
      if (!c) return null;
      this.syllables = recent(this.syllables, c);
      this.f0s = this.syllables.flatMap((y) => y.f0s);
      this.voicedSeconds = this.syllables.reduce((a, y) => a + y.seconds, 0);
      return this.decide(this.syllables);
    }

    decide(syllables) {
      const voicedSeconds = syllables.reduce((a, y) => a + y.seconds, 0);
      if (voicedSeconds < this.minSeconds || syllables.length < this.syllablesNeeded) return null;
      const l = syllables.map((y) => Math.log(y.f0));
      const m = l.reduce((a, b) => a + b, 0) / l.length;
      if (Math.sqrt(l.reduce((a, b) => a + (b - m) ** 2, 0) / l.length) < this.spread) return null;
      const all = syllables.flatMap((y) => y.f0s).sort((a, b) => a - b);
      const f0 = median(all);
      const low = all[Math.floor(0.2 * all.length)];
      const high = all[Math.floor(0.8 * all.length)];
      const T = this.thresholdHz;
      const distance = Math.abs(f0 - T);
      const confidence = Math.min(0.99, 0.5 + distance / 80);
      const verdict = (gender) => ({ gender, f0, confidence, voicedSeconds });
      const slow = voicedSeconds >= this.maxSeconds;
      if (high <= T + LIMITS.maleTop && f0 <= T + (slow ? LIMITS.maleSlow : LIMITS.male)) return verdict('male');
      if (low >= T + LIMITS.femaleBottom && f0 >= T + (slow ? 0 : this.marginHz)) return verdict('female');
      return null;
    }

    /** Some syllables are waiting for more (see resetUtterance). */
    get heardSome() {
      return this.syllables.length > 0 || this.fairSyllables.length > 0;
    }

    medianF0() {
      return this.f0s.length ? median(this.f0s) : null;
    }
  }

  /** Is there a voice in this moment of sound? (A fan, a hiss or silence is none.) */
  function voiced(samples, sampleRate, minRms = 0.015) {
    if (rms(samples) < minRms) return false;
    const factor = Math.max(1, Math.round(sampleRate / 16000));
    const p = yin(decimate(samples, factor), sampleRate / factor, 70, 1500, 0.2);
    return !!p && p.f0 >= 70 && p.f0 <= 390;
  }

  /**
   * Is somebody talking into this microphone? Any words, any language, also just "hey": a few
   * blocks of voiced sound. Only what lies below ~450 Hz counts (the pitch of a voice and its first
   * overtones), so the alert's own chime (880 Hz and up) can't pass for a voice, nor can typing.
   */
  class TalkDetector {
    constructor(sampleRate = 16000) {
      this.rate = sampleRate;
      // 4th-order Butterworth low-pass at 450 Hz (two biquads)
      const w = (2 * Math.PI * 450) / sampleRate;
      this.stages = [0.5412, 1.3066].map((q) => {
        const a = Math.sin(w) / (2 * q);
        const b = (1 - Math.cos(w)) / 2 / (1 + a);
        return { b0: b, b1: 2 * b, a1: (-2 * Math.cos(w)) / (1 + a), a2: (1 - a) / (1 + a), x1: 0, x2: 0, y1: 0, y2: 0 };
      });
      this.noise = 0.004;
      this.recent = [];
    }

    /** Forget the last blocks (the sound so far was not yours). */
    ignore() {
      this.recent.length = 0;
    }

    /** @param block 64 ms of sound  @returns true when somebody is talking */
    push(block) {
      const low = Float32Array.from(block);
      for (const s of this.stages) {
        for (let i = 0; i < low.length; i++) {
          const x = low[i];
          const y = s.b0 * (x + s.x2) + s.b1 * s.x1 - s.a1 * s.y1 - s.a2 * s.y2;
          s.x2 = s.x1;
          s.x1 = x;
          s.y2 = s.y1;
          s.y1 = y;
          low[i] = y;
        }
      }
      const level = rms(low);
      if (level < this.noise) this.noise = Math.max(1e-4, level);
      else this.noise *= 1 + (0.05 * block.length) / this.rate;
      let voiced = false;
      if (level > Math.max(0.004, this.noise * 3) && level > 0.3 * rms(block)) {
        const p = yin(low, this.rate, 75, 400, 0.2);
        voiced = !!p && p.f0 >= 75 && p.f0 <= 390;
      }
      this.recent.push(voiced);
      if (this.recent.length > 6) this.recent.shift();
      return this.recent.filter(Boolean).length >= 3; // ~0.2 s of voice within 0.4 s
    }
  }

  CRGA.TalkDetector = TalkDetector;
  CRGA.pitch = { yin, decimate, median, rms, voiced };
  CRGA.VoiceGenderEstimator = VoiceGenderEstimator;
  CRGA.Syllables = Syllables;
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
