/*
 * Your spoken words: listens to YOUR microphone while a stranger is on screen and reports when you
 * say a word you taught it ('skip': next person, 'pause': leave this person alone). Everything stays on this computer: the sound goes through a
 * small speech model (sherpa-onnx's keyword model, 5 MB, on ONNX Runtime Web) and is thrown away;
 * only the features of your three recordings are saved, in this browser.
 *
 *   await CRGA.spotter.init();              loads the taught words (chrome.storage.local)
 *   CRGA.spotter.onWord = (id) => ...       you said it ('skip' | 'pause')
 *   CRGA.spotter.want(true | false)         call regularly: should it be listening?
 *   CRGA.spotter.careful = () => bool       somebody is on screen who must not be skipped by mistake
 *   CRGA.spotter.chatting = (ago) => bool   were you talking with them, until `ago` s ago (when the word began)? An everyday
 *                                           phrase must be said twice in a row then, and whenever careful()
 *   CRGA.spotter.onOnce = (id) => ...       ... and has been said once
 *   CRGA.spotter.teach({ id, say })         asks for the word three times, then tests it
 *   CRGA.spotter.talk(() => ...)            calls back while you talk, whatever you say (null: stop)
 *   CRGA.spotter.youTalkedAt                when you last talked (while it is listening for a word)
 *   CRGA.spotter.talkedMs(ago)              for how long you had talked, all together, until `ago` s ago
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const W = CRGA.word;
  const ORT = globalThis.ort; // the ONNX Runtime loaded with this file
  const log = (...a) => console.debug('[GenderFilter]', ...a);

  const WORDS = { skip: { key: 'skipWord', name: 'skip word' }, pause: { key: 'pauseWord', name: 'pause word' } };
  const IDS = Object.keys(WORDS);
  // words: per id { at, templates, echo, nearest, within, nearestMiss, heard } or null; teaching: the id being taught, or null
  const sp = { WORDS, onWord: null, onOnce: null, careful: null, chatting: null, words: { skip: null, pause: null }, error: null, micError: null, teaching: null, youTalkedAt: -Infinity, youTalkedMs: 0, ms: 0 };
  const anyWord = () => IDS.some((id) => sp.words[id]);
  let disposed = false;

  // ---------- the speech model ----------
  let net = null; // { session, run, spec, projector, speech, common }
  let loading = null;
  async function load() {
    if (net) return net;
    if (loading) return loading;
    loading = (async () => {
      const url = (f) => chrome.runtime.getURL(`models/${f}`);
      const spec = await (await fetch(url('kws.json'))).json();
      const [model, feat, known] = await Promise.all([spec.model, 'kws_feat.bin', 'kws_common.bin'].map((f) => fetch(url(f)).then((r) => r.arrayBuffer())));
      ORT.env.wasm.numThreads = 1;
      // It would wait for messages from other threads. There are none, and the wait keeps its memory (50 MB) for as long
      // as the page is open, also when an update has taken over. (This is the extension's own Atomics, not the page's)
      delete Atomics.waitAsync;
      ORT.env.logLevel = 'error';
      ORT.env.wasm.wasmPaths = { mjs: url('ort-wasm-simd-threaded.mjs'), wasm: url('ort-wasm-simd-threaded.wasm') };
      // (the model has been prepared by training/skip_word/export_fast.py: nothing is left to optimise. First a sample of it: the
      // engine translates its functions when they're first used. All in one go the page stood still for 0.9 s)
      const how = { executionProviders: ['wasm'], graphOptimizationLevel: 'disabled' };
      if (spec.warm) {
        await fetch(url(spec.warm)).then((r) => r.arrayBuffer()).then((b) => ORT.InferenceSession.create(new Uint8Array(b), how)).then((s) => s.release()).catch(() => {}); // (only to save time)
        await new Promise((r) => setTimeout(r, 30)); // (the page's turn)
      }
      const session = await ORT.InferenceSession.create(new Uint8Array(model), how);
      if (disposed) {
        session.release();
        throw new Error('stopped');
      }
      const D = spec.dim;
      const K = spec.features;
      const mean = new Float32Array(feat, 0, D);
      const rows = new Float32Array(feat, D * 4, K * D);
      const raw = new Int8Array(feat, D * 4 * (K + 1), spec.speech * K);
      const speech = Array.from({ length: spec.speech }, (_, i) => W.normalise(Float32Array.from(raw.subarray(i * K, (i + 1) * K))));
      // (one after the other: your microphone and the stranger's sound may come at the same time)
      let last = Promise.resolve();
      const run = (feeds) => (last = last.catch(() => {}).then(() => session.run(feeds)));
      net = { session, run, spec, speech, projector: new W.Projector(mean, rows), common: new W.Common(speech, new Uint8Array(known), spec.common) };
      sp.error = null;
      log('spoken words: model ready');
      return net;
    })().catch((e) => {
      loading = null;
      sp.error = e;
      throw e;
    });
    return loading;
  }

  /** The model's memory of what it heard so far: all zero at the start. */
  function freshState() {
    const st = {};
    for (const m of net.session.inputMetadata) {
      if (m.name === 'x') continue;
      const shape = m.shape.map((d) => (typeof d === 'number' ? d : 1));
      const n = shape.reduce((a, b) => a * b, 1);
      st[m.name] = new ORT.Tensor(m.type, m.type === 'int64' ? new BigInt64Array(n) : new Float32Array(n), shape);
    }
    return st;
  }

  /**
   * Sound in, features out (25 a second). One at a time: feed() calls must not overlap.
   * @param read (data, off) => what to make of one output frame of the model (default: the features of a word)
   */
  class Listener {
    constructor(read = (data, off) => net.common.mark(net.projector.apply(data, off))) {
      this.read = read;
      this.fbank = new W.Fbank();
      this.reset();
    }
    reset() {
      this.fbank.reset();
      this.frames = [];
      this.state = freshState();
    }
    async feed(samples) {
      const { session, spec } = net;
      this.frames.push(...this.fbank.push(samples));
      const out = [];
      while (this.frames.length >= spec.chunk) {
        const { r, feats } = await this.run(this.frames);
        this.frames.splice(0, spec.shift);
        for (const name of session.outputNames) if (name !== 'encoder_out') this.state[name.replace(/^new_/, '')] = r[name];
        out.push(...feats);
      }
      return out;
    }
    /**
     * You just stopped talking, or your word seems to have begun: don't wait until the model's next
     * piece of sound (0.45 s, every 0.32 s) is complete. Run it on what is there, the rest filled with
     * the last frame, and forget that run. A word is heard ~0.1 s after its end instead of 0.2-0.45 s.
     */
    async peek() {
      return this.frames.length > 4 ? (await this.run(this.frames)).feats : [];
    }
    async run(frames) {
      const { spec } = net;
      const x = new Float32Array(spec.chunk * W.MELS);
      for (let i = 0; i < spec.chunk; i++) x.set(frames[Math.min(i, frames.length - 1)], i * W.MELS);
      const t0 = performance.now();
      const r = await net.run({ x: new ORT.Tensor('float32', x, [1, spec.chunk, W.MELS]), ...this.state });
      sp.ms = 0.9 * sp.ms + 0.1 * (performance.now() - t0);
      const [, n, d] = r.encoder_out.dims;
      return { r, feats: Array.from({ length: n }, (_, i) => this.read(r.encoder_out.data, i * d)) };
    }
  }
  /** Loads the speech model ahead of time. */
  sp.prepare = () => load().then(() => {});
  /** The same model for other sound (stranger-ear.js). */
  sp.listener = async (read) => {
    await load();
    return new Listener(read);
  };

  // ---------- the microphone ----------
  let mic = null; // { stream, ctx, node, source }
  // One sound context for every time the microphone is opened; it sleeps in between. (Chrome never frees a
  // closed one with a worklet in it, and each call for a woman on screen opens the microphone.)
  let micCtx = null; // { ctx, ready }
  let opening = null;
  let onSound = null; // (Float32Array at 16 kHz) => void
  let retryAt = 0;
  let lastBlockAt = 0; // when the microphone last delivered sound
  let onTalk = null; // you are talking (while the alert is on)
  let talkDetector = null;
  const talked = []; // the last 10 s of what youTalkedMs adds up: { at, ms }
  sp.talkedMs = (ago = 0) => sp.youTalkedMs - talked.reduce((s, x) => s + (x.at > performance.now() - 1000 * ago ? x.ms : 0), 0);
  let youDetector = null; // the same, all the time the microphone is open (youTalkedAt)
  // While the stranger talks, your words are looked for in this instead: your microphone without their voice
  const clear = CRGA.ClearMic && new CRGA.ClearMic((sound) => onSound === hear && clear.active && hear(sound));
  sp.clear = clear;
  async function openMic(ask) {
    if (mic) return mic;
    if (opening) return opening;
    opening = (async () => {
      if (!ask) {
        // never pop up a permission question by ourselves: wait until you've allowed the site
        const p = await navigator.permissions.query({ name: 'microphone' }).catch(() => null);
        if (p && p.state !== 'granted') throw new Error('microphone not allowed for this site yet');
      }
      const deviceId = CRGA.media && CRGA.media.micId ? CRGA.media.micId() : null; // the one you use on the site
      const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
      if (deviceId) audio.deviceId = { ideal: deviceId };
      const stream = await navigator.mediaDevices.getUserMedia({ audio });
      try {
        if (disposed) throw new Error('stopped');
        micCtx ||= { ctx: new AudioContext({ sampleRate: W.RATE }) };
        const { ctx } = micCtx;
        ctx.resume().catch(() => {});
        await (micCtx.ready ||= ctx.audioWorklet.addModule(chrome.runtime.getURL('models/mic-worklet.js')));
        if (disposed) throw new Error('stopped');
        const node = new AudioWorkletNode(ctx, 'crga-mic', { numberOfOutputs: 0 });
        youDetector = new CRGA.TalkDetector(W.RATE);
        lastBlockAt = performance.now();
        node.port.onmessage = (e) => {
          lastBlockAt = performance.now();
          if (youDetector.push(e.data)) {
            sp.youTalkedAt = performance.now();
            sp.youTalkedMs += (1000 * e.data.length) / W.RATE;
            talked.push({ at: sp.youTalkedAt, ms: (1000 * e.data.length) / W.RATE });
            while (talked[0].at < sp.youTalkedAt - 10000) talked.shift();
          }
          if (onTalk && talkDetector.push(e.data)) onTalk();
          if (clear) clear.heard(e.data);
          if (onSound && !(clear && clear.active && onSound === hear)) onSound(e.data);
        };
        const source = ctx.createMediaStreamSource(stream);
        source.connect(node);
        stream.getAudioTracks()[0].addEventListener('ended', () => mic && mic.stream === stream && lostMic('it was unplugged or disconnected'));
        mic = { stream, ctx, node, source };
        sp.micError = null;
        return mic;
      } catch (e) {
        stream.getTracks().forEach((t) => t.stop());
        dropCtx();
        throw e;
      }
    })()
      .catch((e) => {
        sp.micError = e;
        retryAt = performance.now() + 5000;
        throw e;
      })
      .finally(() => (opening = null));
    return opening;
  }
  function closeMic() {
    if (!mic) return;
    const { node, stream, source, ctx } = mic;
    mic = null;
    if (clear) clear.close();
    node.port.onmessage = null;
    node.port.postMessage('stop');
    source.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    // (a moment later: it has to run once more to hear the "stop")
    setTimeout(() => !mic && !opening && micCtx && micCtx.ctx === ctx && ctx.suspend().catch(() => {}), 200);
  }
  function dropCtx() {
    if (!micCtx) return;
    const { ctx } = micCtx;
    micCtx = null;
    // (put to sleep, not closed: Chrome never frees the listeners of a closed one, and after an update of the
    // extension they would keep the whole old version in memory. First the worklet has to hear the "stop")
    setTimeout(() => ctx.suspend().catch(() => {}), 300);
  }
  /** The microphone is gone (headphones disconnected, the computer slept): open whichever there is now. */
  function lostMic(why) {
    log('microphone lost:', why);
    if (sp.teaching) return closeMic();
    const talk = onTalk;
    stop(); // (want() opens it again)
    dropCtx(); // (with everything new: the trouble may be in there)
    retryAt = performance.now() + 1000;
    if (talk) sp.talk(talk);
  }
  const SILENT_MS = 6000; // even a quiet microphone delivers sound 16 times a second
  function checkMic(now) {
    if (!mic) return;
    const { state } = mic.ctx;
    // ('suspended' until you click on the page, 'interrupted' by sleep or a phone call)
    if (state !== 'running') {
      lastBlockAt = now;
      if (state !== 'closed') mic.ctx.resume().catch(() => {});
    } else if (now - lastBlockAt > SILENT_MS) lostMic('no sound arrives any more');
  }
  // Chrome only runs audio after you've clicked something on the page
  const unlock = () => mic && mic.ctx.state === 'suspended' && mic.ctx.resume().catch(() => {});
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);

  // ---------- listening ----------
  const QUIET = 0.004; // softer than this is silence (the model rests then)
  const BEFORE = 0.8; // s of sound from before you started talking, for the model to settle
  const AFTER = 1.2; // s it keeps going after you stopped
  const PEEK = 0.3; // s after you stopped in which it looks ahead (Listener.peek), once per block
  const ALMOST = 1.4; // a sound this many times worse than needed is noted: was that your word?
  // Two words: if what you say could still become the other one, wait for WAIT more frames, then the better
  // fit wins, if it is clearly better (by CLEAR); otherwise nothing happens. (Skipping somebody you wanted to
  // pause for would be the worst mistake: training/skip_word/README.md)
  const WAIT = 8;
  const RIVAL = 1.15;
  const CLEAR = 1.3;
  // While they talk, a word only counts if it was you who talked: this much louder (dB, for 0.3 s of the last
  // second) than what is left of their voice in your microphone. (Else that rest was taken for the word twice an hour.)
  const YOU = 3;
  const AGAIN = [0.6, 6]; // s between two times you say it, for the second to count as "again"
  // A phrase that people say in any chat ("wait, what?"), while you are in one, or with a woman there: twice in a row, or
  // it was only talk.
  // In a row: the second begins within TWICE s after the first, with no more than BETWEEN s of other talk of yours
  const TWICE = 6;
  const BETWEEN = 0.15;
  let listener = null;
  let matchers = null; // [{ id, word, m: WordMatcher, before, nearly }], one per taught word (nearly: { at, cost } of the last sound that nearly was it)
  let queue = []; // sound not processed yet
  let busy = false;
  let recent = []; // the last BEFORE seconds while resting
  let clock = 0; // s of sound so far
  let wait = null; // two of your words may be meant: { left: frames }
  let talking = false;
  let quietFor = 0;
  let lastLoudAt = 0;
  let noise = QUIET;
  let mutedUntil = 0; // right after a word was heard
  let mine = []; // the last second: { at, you } of each piece of sound without their voice (clear-mic.js)
  let loudly = []; // the last 10 s: { at, s } of each piece of sound in which you were loud
  let origin = 0; // when the first of the feature frames was, in seconds of sound, and how many there were since
  let fed = 0;
  let rest = 0; // feature frames still to ignore after a word was heard: the rest of it
  const FRAME_S = W.FRAME / W.RATE;
  const rms = (x) => {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return Math.sqrt(s / x.length);
  };

  function hear(block) {
    const level = rms(block);
    const dt = block.length / W.RATE;
    block.at = clock += dt;
    if (block.you) mine.push(block);
    while (mine.length && mine[0].at < clock - 6) mine.shift();
    if (level < noise) noise = Math.max(1e-4, level);
    else noise *= 1 + 0.05 * dt;
    const loud = level > Math.max(QUIET, noise * 3);
    quietFor = loud ? 0 : quietFor + dt;
    if (loud) lastLoudAt = performance.now();
    if (loud && (!block.you || Math.max(...block.you) >= YOU)) loudly.push({ at: clock, s: dt });
    while (loudly.length && loudly[0].at < clock - 10) loudly.shift();
    if (!talking) {
      recent.push(block);
      while (recent.length * dt > BEFORE) recent.shift();
      if (!loud) return;
      talking = true;
      queue = [{ start: true }, ...recent];
      recent = [];
    } else {
      block.justQuiet = !loud && quietFor <= PEEK;
      queue.push(block);
      if (quietFor > AFTER) talking = false;
    }
    // can't keep up (very busy computer): drop what's old rather than react late
    if (queue.length * dt > 4) queue = [{ start: true }, ...queue.filter((b) => !b.start).slice(-Math.round(1.5 / dt))];
    work();
  }

  const hits = []; // diagnostics: [{ at, id, fit, once }]
  const note = (hit, once) => {
    hits.push({ at: performance.now(), id: hit.id, fit: hit.cost / hit.needs, once });
    if (hits.length > 20) hits.shift();
  };
  /** Each time one of your words was heard. */
  sp.said = () => hits.map((h) => ({ ago: Math.round((performance.now() - h.at) / 1000), word: h.id, fit: +h.fit.toFixed(2), ...(h.once && { once: true }) }));
  function heard(hit) {
    note(hit, false);
    mutedUntil = performance.now() + 1000;
    // (it is often known before you have finished it: what is left, and the quiet after it, is no second one)
    rest = 15 + Math.ceil(listener.frames.length / 4);
    forget();
    hit.word.heard++;
    hit.word.afterMs = Math.round(performance.now() - lastLoudAt);
    log(WORDS[hit.id].name, 'heard', hit.cost.toFixed(3), `(needs ${hit.needs.toFixed(3)}${hit.again ? ', said twice' : ''}) ${hit.word.afterMs} ms after the last sound`);
    if (sp.onWord) sp.onWord(hit.id);
  }
  function forget() {
    wait = null;
    for (const x of matchers) {
      x.m.reset();
      x.before = Infinity;
      x.nearly = null;
      x.first = null;
      x.fits = [];
    }
  }
  /**
   * Your word was heard. Does it count? Not the first time if it is an everyday phrase and you are in a conversation.
   * @returns true when it does
   */
  function counts(hit) {
    if (!onceIsNotEnough(hit)) return true;
    const { first, from, at } = hit;
    // still the same one (a word is often known before it is over, and fits a little longer)
    if (first && from < first.at - 0.15) {
      first.at = Math.max(first.at, at);
      return false;
    }
    const other = first ? loudly.reduce((s, x) => s + (x.at > first.at + 0.3 && x.at < from - 0.05 ? x.s : 0), 0) : 0;
    if (first && from - first.at < TWICE && other <= BETWEEN) return true;
    hit.first = { at };
    log(WORDS[hit.id].name, 'heard once in a conversation', hit.fit.toFixed(2), first ? `(before: ${(from - first.at).toFixed(1)} s ago, ${other.toFixed(1)} s of other talk since)` : '');
    note(hit, true);
    if (sp.onOnce) sp.onOnce(hit.id);
    return false;
  }
  const inChat = (x) => !!(sp.chatting && sp.chatting(Math.max(0, clock - x.from)));
  /** An everyday phrase, in a conversation or with a woman there (or somebody who may be one): it must be said twice. */
  const onceIsNotEnough = (x) => x.word.twice && !sp.teaching && (inChat(x) || !!(sp.careful && sp.careful()));
  /** Could it still be another one of your words? @param half (matcher) => how what was said so far fits it */
  const rival = (hit, half) => matchers.some((x) => x !== hit && half(x.m) / x.needs <= RIVAL * hit.fit);
  /** Was it you who talked in the second before `at`? (null: Chrome's sound, their voice is not in there) */
  function wasYou(at) {
    const steps = mine.filter((x) => x.at > at - 1 && x.at <= at).flatMap((x) => x.you);
    if (steps.length < 32) return null; // (mostly Chrome's: they have only just begun)
    let best = -Infinity;
    for (let i = 0; i + 19 <= steps.length; i++) best = Math.max(best, steps.slice(i, i + 19).reduce((a, b) => a + b) / 19);
    return best;
  }
  /** One more frame: is one of your words over, and which one? */
  function decide(f, at) {
    const hit = fitting((m) => m.fit(f), at);
    for (const x of matchers) {
      x.fits.push(x.fit);
      if (!wait && x.fits.length > 7) x.fits.shift(); // (the last 0.3 s)
    }
    if (!wait) {
      if (!hit || !rival(hit, (m) => m.halfway())) return hit && hit.cost <= hit.needs ? hit : null;
      wait = { left: WAIT };
      return null;
    }
    if (--wait.left > 0) return null;
    wait = null;
    const [a, b] = matchers.map((x) => ({ x, fit: Math.min(...x.fits) })).sort((p, q) => p.fit - q.fit);
    for (const x of matchers) x.fits = [];
    if (a.fit * CLEAR <= b.fit && at - a.x.whole < 1) return Object.assign(a.x, { fit: a.fit, cost: a.fit * a.x.needs });
    log('one of your words, but not clear which:', a.x.id, a.fit.toFixed(2), b.x.id, b.fit.toFixed(2));
    return null;
  }
  /** Close to your word, but not close enough. Said once per second at most: the best of it. */
  const misses = []; // diagnostics: [{ at, id, fit }]
  function almost(x) {
    const now = performance.now();
    const fit = x.before / x.once;
    const last = misses[misses.length - 1];
    if (last && last.id === x.id && now - last.at < 1000) last.fit = Math.min(last.fit, fit);
    else misses.push({ at: now, id: x.id, fit });
    if (misses.length > 20) misses.shift();
  }
  /**
   * Which word fits, if any (both at once: the one that fits better), by the average; `cost` <= `needs` says whether
   * every part of it does, too (`whole`: when that was so last). Said again within a few seconds,
   * because it didn't work the first time: then it need not fit quite as well, both times.
   * @param cost (matcher) => how badly it fits  @param at when, in seconds of sound
   */
  function fitting(cost, at) {
    let hit = null;
    const careful = !!(sp.careful && sp.careful());
    for (const x of matchers) {
      const chatting = inChat(x); // (x.from: one frame ago)
      x.m.quarter = x.word.twice ? 1.6 : chatting ? 1.8 : Infinity; // (measured: training/skip_word/README.md)
      x.cost = cost(x.m);
      x.from = origin + (fed - x.m.ago - W.LAG) * FRAME_S;
      x.at = Math.max(x.from, at);
      const { once, twice } = W.limits(x.word.within, !x.word.twice && (careful || chatting)); // (twice is safe enough)
      const since = x.nearly ? at - x.nearly.at : 0;
      x.again = (since > AGAIN[0] && since < AGAIN[1]) || onceIsNotEnough(x);
      Object.assign(x, { once, twice });
      x.needs = x.again ? twice : once;
      x.fit = x.m.mean / x.needs; // (for telling your two words apart: the average alone)
      if (x.cost <= x.needs) x.whole = at;
      if (x.fit <= 1 && (!hit || x.fit < hit.fit)) hit = x;
    }
    if (!hit || performance.now() <= mutedUntil) return null;
    const you = wasYou(at);
    if (you === null || you >= YOU) return hit;
    log(`${WORDS[hit.id].name}: sounded like it, but that was them`, hit.fit.toFixed(2), `${you.toFixed(1)} dB`);
    return null;
  }

  async function work() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length && matchers && !disposed) {
        const block = queue.shift();
        if (block.start) {
          listener.reset();
          for (const x of matchers) {
            x.m.reset();
            x.fits = [];
          }
          wait = null;
          rest = 0;
          fed = 0;
          origin = queue.length ? queue[0].at - queue[0].length / W.RATE : clock;
          continue;
        }
        for (const f of await listener.feed(block)) {
          if (!matchers) break;
          fed++;
          if (rest > 0) {
            rest--;
            continue;
          }
          const hit = decide(f, block.at);
          if (hit && counts(hit)) heard(hit);
          else {
            // the closest sound that did not count (the bottom of a dip, not the way down to a hit)
            for (const x of matchers) {
              if (x.cost > x.before && x.before < (x.word.nearestMiss ?? Infinity)) x.word.nearestMiss = x.before;
              const counted = x.first && x.first.at > block.at - 1; // (once: see counts())
              if (x.cost > x.before && x.before < ALMOST * x.once && !counted) almost(x);
              if (x.cost > x.before && x.before <= x.twice) x.nearly = { at: block.at, cost: x.before };
              x.before = x.cost;
            }
          }
        }
        // (with somebody else talking, or a fan, it never gets quiet: then as soon as the word has begun)
        if (!queue.length && matchers && !wait && performance.now() > mutedUntil && (block.justQuiet || matchers.some((x) => x.m.begun(x.needs || 0)))) {
          const ahead = await listener.peek();
          const hit = matchers && ahead.length ? fitting((m) => m.peek(ahead), block.at) : null;
          if (hit && hit.cost <= hit.needs && !rival(hit, (m) => m.peekedHalf) && counts(hit)) heard(hit);
        }
      }
    } catch (e) {
      console.warn('[GenderFilter] spoken words', e);
      sp.error = e;
      queue = [];
    } finally {
      busy = false;
    }
  }

  /** What nearly counted as one of your words, with how much worse than needed it was (1.0: just enough). */
  sp.almost = () => misses.map((m) => ({ ago: Math.round((performance.now() - m.at) / 1000), word: m.id, fit: +m.fit.toFixed(2) }));

  let wantedAt = -Infinity;
  let starting = false;
  /** Called regularly. Keeps the microphone open for a minute between two strangers. */
  sp.want = function want(on) {
    const now = performance.now();
    if (disposed || sp.teaching) return;
    if (on && anyWord()) wantedAt = now;
    if (!anyWord() || on === null || now - wantedAt > 60000) {
      if (mic && !onTalk) stop();
      else matchers = onSound = null;
      return;
    }
    if (on && matchers) checkMic(now);
    if (clear && mic && matchers) clear.follow(mic, on && CRGA.voice ? CRGA.voice.track : null);
    if (!on || matchers || starting || now < retryAt) return;
    starting = true;
    (async () => {
      await load();
      await openMic(false);
      if (disposed || sp.teaching || !anyWord()) return;
      listen();
    })()
      .catch((e) => {
        retryAt = performance.now() + 5000;
        log('spoken words: not listening:', String((e && e.message) || e));
      })
      .finally(() => (starting = false));
  };
  /** Once the model is there: what each word has to be told apart from (everyday speech, your other word). */
  function prepare() {
    const words = IDS.map((id) => sp.words[id]).filter(Boolean);
    for (const w of words) {
      if (w.within == null) for (const t of w.templates) t.forEach((f) => net.common.mark(f));
      w.nearest ??= W.closest(w.templates, net.speech); // (taught before 23 Dec)
    }
    const apart = words.length > 1 ? W.alike(words[0].templates, words[1].templates) : Infinity;
    for (const w of words) w.within = Math.min(w.nearest, 1.15 * apart); // (more only makes them be mixed up more)
  }
  function listen() {
    prepare();
    listener = new Listener();
    matchers = IDS.filter((id) => sp.words[id]).map((id) => ({ id, word: sp.words[id], m: new W.WordMatcher(sp.words[id].templates), before: Infinity, nearly: null, first: null, from: clock, whole: -Infinity, fits: [] }));
    wait = null;
    queue = [];
    recent = [];
    talking = false;
    noise = QUIET;
    mine = [];
    loudly = [];
    onSound = hear;
    log(`listening for your ${matchers.map((x) => WORDS[x.id].name).join(' and ')}`);
  }
  function stop() {
    matchers = null;
    onSound = null;
    queue = [];
    recent = [];
    closeMic();
  }

  /**
   * Calls back (again and again) while you talk. Opens the microphone for it if it isn't open for
   * your words already, but never asks for permission.
   */
  sp.talk = function talk(fn) {
    if (fn) {
      talkDetector = new CRGA.TalkDetector(W.RATE);
      onTalk = fn;
      if (!mic && !disposed) openMic(false).then(() => !onTalk && !matchers && !sp.teaching && closeMic(), (e) => log('not listening for you:', String((e && e.message) || e)));
    } else if (onTalk) {
      onTalk = null;
      if (!matchers && !sp.teaching && !starting) closeMic();
    }
  };
  /** What was heard just now was not you (her voice from the loudspeakers). */
  sp.notYou = () => talkDetector && talkDetector.ignore();

  // ---------- teaching ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ROOM = 0.8; // s of room sound kept before the word

  /** Waits for one spoken word and returns its sound (0.8 s before, 0.8 s after), or null after a timeout. */
  function record(timeoutMs, cancelled) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let blocks = [];
      let dt = 0.064;
      let started = -1; // index of the first loud block
      let peak = 0;
      let quiet = 0;
      const finish = (v) => {
        onSound = null;
        clearInterval(timer);
        resolve(v);
      };
      const timer = setInterval(() => {
        if (cancelled() || performance.now() - t0 > timeoutMs) finish(null);
      }, 100);
      const room = [];
      onSound = (b) => {
        dt = b.length / W.RATE;
        const level = rms(b);
        blocks.push(b);
        if (started < 0) {
          const sorted = [...room].sort((x, y) => x - y);
          const floor = sorted.length ? sorted[Math.floor(sorted.length * 0.5)] : 0;
          const enough = blocks.length * dt >= ROOM; // hear the room first
          if (enough && level > Math.max(0.008, floor * 4)) started = blocks.length - 1;
          else {
            room.push(level);
            if (room.length > 40) room.shift();
            while (blocks.length * dt > ROOM + 0.2) blocks.shift();
          }
          if (started < 0) return;
        }
        peak = Math.max(peak, level);
        quiet = level < peak * 0.12 ? quiet + dt : 0;
        if (quiet >= 0.8 || (blocks.length - started) * dt > 4) {
          const all = new Float32Array(blocks.reduce((n, x) => n + x.length, 0));
          let o = 0;
          for (const x of blocks) {
            all.set(x, o);
            o += x.length;
          }
          finish(all);
        }
      };
    });
  }

  async function features(sound) {
    const l = new Listener();
    const feats = await l.feed(sound);
    feats.push(...(await l.feed(new Float32Array(W.RATE * 0.6)))); // let the last frames through
    return feats;
  }
  /** Is it something people say in any chat? (Read from your recordings; if that fails: yes, to be on the safe side) */
  async function isEveryday(takes) {
    try {
      const get = (f) => fetch(chrome.runtime.getURL(`models/${f}`));
      const [head, bin, spec] = await Promise.all([get('kws_speech.bin').then((r) => r.arrayBuffer()), get('kws_text.bin').then((r) => r.arrayBuffer()), get('kws_text.json').then((r) => r.json())]);
      const reader = new W.Reader(new W.SpeechHead(head), bin, spec.pieces);
      const texts = [];
      for (const { sound } of takes) {
        const l = new Listener((data, off) => data.slice(off, off + net.spec.dim));
        texts.push(reader.read([...(await l.feed(sound)), ...(await l.feed(new Float32Array(W.RATE * 0.6)))]));
      }
      const yes = W.everyday(texts, spec.everyday);
      log(`reads like ${texts.map((t) => `"${t}"`).join(', ')}: ${yes ? 'an everyday phrase' : 'not an everyday phrase'}`);
      return yes;
    } catch (e) {
      console.warn('[GenderFilter] could not tell whether that is an everyday phrase', e);
      return true;
    }
  }
  sp.isEveryday = async (sounds) => isEveryday(sounds.map((sound) => ({ sound }))); // (for test/sim)
  /** The word in a recording. @returns { part, sound, from, to } */
  async function wordIn(sound) {
    const [from, to] = W.wordRange(sound);
    return { part: (await features(sound)).slice(from, to), sound, from, to };
  }
  /** The same word as it sounds from further away. (One frame longer: the echo.) */
  async function fromAfar({ sound, from, to }, n) {
    const out = [];
    for (const [k, wet] of W.ECHOES.entries()) out.push((await features(W.withEcho(sound, wet, 1 + 10 * n + k))).slice(from, to + 1));
    return out;
  }
  const nearAndFar = async (takes) => [...takes.map((t) => t.part), ...(await Promise.all(takes.map(fromAfar))).flat()];
  /** Your recordings (sound) as what is compared later (also for test/sim/word_delay.mjs). */
  sp.templates = async (sounds) => nearAndFar(await Promise.all(sounds.map(wordIn)));

  let cancelTeach = false;
  sp.cancelTeach = () => (cancelTeach = true);
  /**
   * @param id 'skip' | 'pause'
   * @param say (text, kind) shows an instruction
   * @returns { ok, cancelled?, problem? }
   */
  sp.teach = async function teach({ id = 'skip', say }) {
    if (sp.teaching) return { ok: false, problem: 'already teaching' };
    const { key, name } = WORDS[id];
    const otherId = IDS.find((x) => x !== id);
    sp.teaching = id;
    cancelTeach = false;
    matchers = null;
    onSound = null;
    queue = [];
    const stopped = () => cancelTeach || disposed;
    try {
      say('Getting the microphone ready…');
      try {
        await load();
        await openMic(true);
      } catch (e) {
        return { ok: false, problem: `the microphone or the speech model could not start (${(e && e.message) || e})` };
      }
      if (mic.ctx.state !== 'running') {
        say('Click anywhere on the page once');
        for (let i = 0; i < 200 && mic && mic.ctx.state !== 'running' && !stopped(); i++) await sleep(100);
      }
      const takes = [];
      let note = '';
      for (let tries = 0; takes.length < 3; tries++) {
        if (stopped()) return { ok: false, cancelled: true };
        if (tries >= 9) return { ok: false, problem: 'the recordings were too different. Try a quieter moment, or another word' };
        say(`${note}${takes.length ? 'Say it again' : `Say your ${name} now`}  (${takes.length + 1} of 3)`);
        const sound = await record(20000, stopped);
        if (stopped()) return { ok: false, cancelled: true };
        if (!sound) return { ok: false, problem: 'I heard nothing. Check your microphone' };
        const take = await wordIn(sound);
        const { part } = take;
        log(`${name}: recording`, takes.length + 1, `${(part.length * 0.04).toFixed(2)} s`);
        if (part.length < W.MIN_FRAMES) note = 'Too short: use a longer word or two words. ';
        else if (part.length > W.MAX_FRAMES) note = 'Too long: just the word, please. ';
        else if (takes.length && Math.min(...takes.map((t) => Math.min(W.takesDiffer(t.part, part), W.takesDiffer(part, t.part)))) > 0.36) {
          note = 'That sounded different. ';
          if (takes.length === 1) takes.length = 0; // perhaps the first one was the odd one out
        } else {
          takes.push(take);
          note = 'Got it ✓  ';
        }
      }
      say('Got it ✓  Checking the word…');
      await sleep(30);
      const templates = await nearAndFar(takes);
      if (stopped()) return { ok: false, cancelled: true };
      const other = sp.words[otherId];
      if (other) prepare();
      const r = W.teachWord(templates, net.speech, other && other.templates);
      log(`${name}: nearest everyday speech`, r.nearest.toFixed(3), r.ok ? '' : `refused: ${r.problem}`);
      if (r.problem === 'alike') return { ok: false, problem: `that sounds too much like your ${WORDS[otherId].name}. Pick a different word` };
      if (!r.ok) return { ok: false, problem: 'that sounds too much like normal talking. Pick a more unusual word, e.g. "bubblegum" or "abracadabra"' };
      const everyday = await isEveryday(takes);
      if (stopped()) return { ok: false, cancelled: true };
      // (threshold: only for versions before 23 Dec)
      const taught = { v: 1, at: Date.now(), nearest: r.nearest, everyday, echo: true, threshold: Math.min(0.4, 0.8 * r.nearest), dim: net.spec.features, takes: templates.map(W.packTemplate) };
      await chrome.storage.local.set({ [key]: taught });
      use(id, taught);

      // try it out
      let heard = false;
      const was = sp.onWord;
      sp.onWord = (said) => said === id && (heard = true);
      listen();
      say('Saved ✓  Now test it: say your word');
      for (let i = 0; i < 100 && !heard && !stopped(); i++) await sleep(100);
      sp.onWord = was;
      return { ok: true, tested: heard, twice: sp.words[id].twice };
    } finally {
      sp.teaching = null;
      wantedAt = performance.now();
      if (!matchers) onSound = null;
      say('');
    }
  };

  // ---------- the taught words ----------
  function use(id, saved) {
    sp.words[id] = saved && saved.v === 1 ? { at: saved.at, templates: saved.takes.map((t) => W.unpackTemplate(t, saved.dim)), echo: !!saved.echo, nearest: saved.nearest, twice: saved.twice ?? (id === 'skip' && saved.everyday !== false), within: null, nearestMiss: null, heard: 0 } : null;
    if (!anyWord()) stop();
    else if (matchers && !sp.teaching) listen();
  }
  sp.init = async () => {
    const saved = await chrome.storage.local.get(IDS.map((id) => WORDS[id].key));
    for (const id of IDS) use(id, saved[WORDS[id].key]);
  };
  sp.changed = (id, saved) => sp.teaching !== id && use(id, saved); // another tab or the popup changed it

  /** 'none' | 'teaching' | 'listening' | 'blocked' | 'loading' | 'waiting' | 'error' */
  sp.status = function status(id = 'skip') {
    if (sp.teaching === id) return 'teaching';
    if (!sp.words[id]) return 'none';
    if (matchers && mic) return mic.ctx.state === 'running' ? 'listening' : 'blocked';
    if (starting) return 'loading';
    if (sp.error || sp.micError) return 'error';
    return 'waiting';
  };

  sp.dispose = function dispose() {
    disposed = true;
    cancelTeach = true;
    onTalk = null;
    stop();
    dropCtx();
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
    if (net) {
      const s = net.session;
      net = null;
      setTimeout(() => s.release().catch(() => {}), 500); // after a run that may still be going
    }
  };

  CRGA.spotter = sp;
})();
