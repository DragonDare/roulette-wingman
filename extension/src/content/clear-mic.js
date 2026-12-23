/*
 * Your microphone without the stranger's voice in it, for your spoken words (word-spotter.js), while they talk.
 *
 * Chrome's own echo cancellation swallows much of what you say while they talk. So the microphone is opened a
 * second time, as it is, and the stranger's sound (which we have exactly) is taken out by shared/echo.js. Both come
 * through one worklet, so that they stay in step. Only while they talk, and only for finding your words: teaching
 * them and noticing that you talk stay with Chrome's sound, and so does everything if this doesn't work.
 *
 *   const clear = new CRGA.ClearMic((sound) => ...)   gets 64 ms of sound at a time (all the time: see `active`)
 *   clear.follow(mic, track)      call regularly: mic = { ctx, stream } of the open microphone, track = theirs or null
 *   clear.heard(sound)            what Chrome made of the same moment (to be equally loud)
 *   clear.active                  they talk (or did just now): use this sound instead of Chrome's
 *                                 (each piece of it has .you: how clearly you were talking, per 16 ms, in dB)
 *   clear.close()
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const log = (...a) => console.debug('[GenderFilter]', ...a);

  const THEY_TALK = 0.003; // their sound, as sent, ~ -50 dBFS
  const AFTER_MS = 1500; // the room still echoes, and they often go on
  const LOUDER = [1, 12]; // Chrome makes the microphone's sound louder; this much at most
  const QUIET = [1e-4, 1e-6]; // power: less than this is not you (as Chrome has it, as it is)
  const rms = (x) => {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return Math.sqrt(s / x.length);
  };

  class ClearMic {
    constructor(give) {
      this.give = give;
      this.on = null; // { ctx, stream, source, node, far, trackId }
      this.opening = false;
      this.closed = 0; // (a close() while it is still opening)
      this.retryAt = 0;
      this.error = null;
      this.theyTalkedAt = -Infinity;
      this.blockAt = -Infinity;
      this.gain = 2;
      this.ours = 0; // power of the last ~0.3 s: as it is, and as Chrome has it
      this.chromes = 0;
      this.remover = null;
    }

    follow(mic, track) {
      if (track && track.readyState !== 'live') track = null;
      if (this.on && this.on.ctx !== mic.ctx) this.close();
      if (this.on) return this.listenTo(track);
      if (!track || this.opening || mic.ctx.state !== 'running' || performance.now() < this.retryAt) return;
      this.opening = true;
      this.open(mic)
        .catch((e) => {
          this.error = e;
          this.retryAt = performance.now() + 60000;
          log("your words: Chrome's microphone sound only:", String((e && e.message) || e));
        })
        .finally(() => (this.opening = false));
    }

    async open({ ctx, stream: chromes }) {
      const { closed } = this;
      const { deviceId } = chromes.getAudioTracks()[0].getSettings();
      const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, ...(deviceId && { deviceId: { ideal: deviceId } }) };
      const stream = await navigator.mediaDevices.getUserMedia({ audio });
      if (this.closed !== closed || ctx.state === 'closed') return stream.getTracks().forEach((t) => t.stop());
      const node = new AudioWorkletNode(ctx, 'crga-pair', { numberOfInputs: 2, numberOfOutputs: 0 });
      const source = ctx.createMediaStreamSource(stream);
      source.connect(node, 0, 0);
      this.remover ||= new CRGA.EchoRemover(); // (kept: it is still the same room)
      node.port.onmessage = (e) => this.sound(e.data);
      this.on = { ctx, stream, source, node, far: null, trackId: null };
      this.error = null;
      log("taking the stranger's voice out of your microphone's sound");
    }

    /** The next stranger (or none). */
    listenTo(track) {
      const { on } = this;
      if ((track ? track.id : null) === on.trackId) return;
      if (on.far) on.far.disconnect();
      on.far = track ? on.ctx.createMediaStreamSource(new MediaStream([track])) : null;
      if (on.far) on.far.connect(on.node, 0, 1);
      on.trackId = track ? track.id : null;
    }

    sound({ mic, far }) {
      const now = performance.now();
      const level = rms(mic);
      const theirs = rms(far);
      if (!Number.isFinite(level + theirs)) return; // (a broken piece of sound would stay in the filter for good)
      this.blockAt = now;
      if (theirs > THEY_TALK) this.theyTalkedAt = now;
      this.ours = 0.8 * this.ours + 0.2 * level * level;
      // equally loud as Chrome's: compared while you talk and they don't
      if (now - this.theyTalkedAt > AFTER_MS && this.chromes > QUIET[0] && this.ours > QUIET[1]) {
        this.gain = 0.98 * this.gain + 0.02 * Math.min(LOUDER[1], Math.max(LOUDER[0], Math.sqrt(this.chromes / this.ours)));
      }
      const mine = this.remover.process(far, mic);
      mine.you = this.remover.you;
      for (let i = 0; i < mine.length; i++) mine[i] = Math.max(-1, Math.min(1, mine[i] * this.gain));
      this.give(mine);
    }

    heard(sound) {
      const level = rms(sound);
      this.chromes = 0.8 * this.chromes + 0.2 * level * level;
    }

    get active() {
      const now = performance.now();
      return !!this.on && this.remover.ready && now - this.theyTalkedAt < AFTER_MS && now - this.blockAt < 500 && this.ours > 1e-9;
    }

    /** For the diagnostics */
    status() {
      const { on, remover: r, error } = this;
      return { open: !!on, works: !!on && r.ready, takenOut: r ? Math.round(r.takenOut) : null, louder: +this.gain.toFixed(1), ...(error && { error: error.message || String(error) }) };
    }

    close() {
      this.closed++;
      const { on } = this;
      this.on = null;
      if (!on) return;
      on.node.port.onmessage = null;
      on.node.port.postMessage('stop');
      on.source.disconnect();
      if (on.far) on.far.disconnect();
      on.stream.getTracks().forEach((t) => t.stop());
    }
  }

  CRGA.ClearMic = ClearMic;
})();
