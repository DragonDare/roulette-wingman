/*
 * Taps the stranger's audio track with the Web Audio API (analysis only: nothing is
 * played, recorded or sent anywhere) and hands raw sample frames to the pitch estimator.
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const voice = { ctx: null, source: null, analyser: null, buf: null, trackId: null, track: null, error: null, sink: null };

  // ('suspended', or 'interrupted': the computer slept, a call took the sound)
  function resume() {
    if (voice.ctx && voice.ctx.state !== 'running' && voice.ctx.state !== 'closed') voice.ctx.resume().catch(() => {});
  }
  function ensureContext() {
    if (!voice.ctx) {
      try {
        voice.ctx = new AudioContext();
      } catch (e) {
        voice.error = e;
        return null;
      }
    }
    resume();
    return voice.ctx;
  }

  // Browsers only allow audio processing after you've interacted with the page.
  const unlock = () => resume();
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);

  voice.detach = function detach() {
    try {
      if (voice.source) voice.source.disconnect();
    } catch (_) {
      /* ignore */
    }
    if (voice.sink) {
      voice.sink.pause();
      voice.sink.srcObject = null;
      voice.sink = null;
    }
    voice.source = null;
    voice.analyser = null;
    voice.trackId = null;
    voice.track = null;
  };

  /** @param track a MediaStreamTrack, or an array of them (the first one is analysed) */
  voice.attach = function attach(track) {
    if (Array.isArray(track)) track = track[0] || null;
    if (track && track.id === voice.trackId && track.readyState === 'live') return;
    voice.detach();
    if (!track) return;
    const ctx = ensureContext();
    if (!ctx) return;
    try {
      const stream = new MediaStream([track]);
      // Chrome only decodes WebRTC audio that something is playing. A muted, detached <audio>
      // sink guarantees we receive samples even if the site mutes or routes audio differently.
      voice.sink = new Audio();
      voice.sink.muted = true;
      voice.sink.srcObject = stream;
      voice.sink.play().catch(() => {});
      voice.source = ctx.createMediaStreamSource(stream);
      voice.analyser = ctx.createAnalyser();
      voice.analyser.fftSize = 2048;
      voice.analyser.smoothingTimeConstant = 0;
      voice.source.connect(voice.analyser); // not connected to the speakers: analysis only
      voice.buf = new Float32Array(voice.analyser.fftSize);
      voice.trackId = track.id;
      voice.track = track;
      voice.error = null;
    } catch (e) {
      voice.error = e;
      voice.detach();
    }
  };

  /** Latest ~43 ms of audio, or null when not available. */
  voice.read = function read() {
    if (!voice.analyser || !voice.ctx || voice.ctx.state !== 'running') return null;
    voice.analyser.getFloatTimeDomainData(voice.buf);
    return { samples: voice.buf, sampleRate: voice.ctx.sampleRate };
  };

  /** Release the audio context (an updated version of the extension takes over). */
  voice.close = function close() {
    voice.detach();
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
    if (voice.ctx) voice.ctx.close().catch(() => {});
    voice.ctx = null;
  };

  voice.status = function status() {
    if (!voice.trackId) return 'no-audio';
    if (!voice.ctx || voice.ctx.state !== 'running') return 'blocked';
    return 'ok';
  };

  CRGA.voice = voice;
})();
