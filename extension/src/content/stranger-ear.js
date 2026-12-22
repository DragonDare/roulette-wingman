/*
 * Is the stranger talking? Only while no face is on screen, for one question: is somebody there?
 * (Male or female is decided by the pitch: shared/pitch.js.)
 *
 * The pitch alone can't tell in a loud room: 28 % of the women talking over a fan and typing (3-13 dB
 * softer than they are) were skipped as "nobody there", and music kept empty chats alive for half a minute. The
 * speech model of your spoken words knows what speech is, in any language, whatever is behind it:
 * 1 % of those women, and only ones who hadn't said a word yet (test/sim/talking.mjs).
 * People talking in the background are speech too: it can't tell those from her.
 *
 *   CRGA.ear.want(track | null)   call regularly: listen to this one (null: not now)
 *   CRGA.ear.heardAt              when speech was last heard (performance.now())
 *   CRGA.ear.since                when it began to listen
 *   CRGA.ear.working()            is it hearing anything at all? (if not: go by the pitch)
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const W = CRGA.word;
  const log = (...a) => console.debug('[GenderFilter]', ...a);

  const LIMIT = 0.3; // P(speech sound). One such moment is enough: a single "hi" often has only one or two
  const SOFT = 0.002; // ~ -54 dBFS: softer than this is a TV in the next room
  const LINGER_MS = 5000; // keep listening for so long when a face is seen now and then
  const BEHIND_S = 2; // more sound than this waiting (busy computer): leave out the old part

  const ear = { heardAt: -Infinity, since: -Infinity, ms: 0, error: null };
  let head = null;
  let ctx = null;
  let ready = null; // the audio part is set up (promise)
  let on = null; // { track, source, node, sink, listener, queue, busy }
  let starting = false;
  let retryAt = 0;
  let wantedAt = -Infinity;
  let ranAt = -Infinity;
  let loudAt = -Infinity;
  let disposed = false;

  const rms = (x) => {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return Math.sqrt(s / x.length);
  };

  async function start(track) {
    if (!head) head = new W.SpeechHead(await (await fetch(chrome.runtime.getURL('models/kws_speech.bin'))).arrayBuffer());
    const listener = await CRGA.spotter.listener((data, off) => head.speech(data, off));
    if (disposed) return;
    ctx ||= new AudioContext({ sampleRate: W.RATE });
    ready ||= ctx.audioWorklet.addModule(chrome.runtime.getURL('models/mic-worklet.js'));
    await ready;
    if (disposed || track.readyState !== 'live') return;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    const me = { track, listener, queue: [], busy: false };
    const stream = new MediaStream([track]);
    // (Chrome only decodes a stranger's sound that something is playing)
    me.sink = new Audio();
    me.sink.muted = true;
    me.sink.srcObject = stream;
    me.sink.play().catch(() => {});
    me.source = ctx.createMediaStreamSource(stream);
    me.node = new AudioWorkletNode(ctx, 'crga-mic', { numberOfOutputs: 0 });
    me.node.port.onmessage = (e) => {
      if (on !== me) return;
      if (rms(e.data) >= SOFT) loudAt = performance.now();
      me.queue.push(e.data);
      work(me);
    };
    me.source.connect(me.node);
    on = me;
    ear.since = performance.now();
    ear.error = null;
  }

  function stop() {
    if (!on) return;
    on.node.port.onmessage = null;
    on.node.port.postMessage('stop');
    on.source.disconnect();
    on.sink.pause();
    on.sink.srcObject = null;
    on = null;
    ranAt = -Infinity;
  }

  async function work(me) {
    if (me.busy) return;
    me.busy = true;
    try {
      while (on === me && me.queue.length) {
        const s = me.queue[0].length / W.RATE;
        if (me.queue.length * s > BEHIND_S) {
          me.queue = me.queue.slice(-Math.round(0.5 / s));
          me.listener.reset();
        }
        const t0 = performance.now();
        const said = await me.listener.feed(me.queue.shift());
        if (on !== me) return;
        ranAt = performance.now();
        if (said.length) ear.ms = 0.9 * ear.ms + 0.1 * (ranAt - t0);
        if (said.some((p) => p > LIMIT) && ranAt - loudAt < 1000) ear.heardAt = ranAt;
      }
    } catch (e) {
      if (disposed) return;
      failed(e);
      if (on === me) stop();
    } finally {
      me.busy = false;
    }
  }
  function failed(e) {
    ear.error = e;
    retryAt = performance.now() + 30000;
    console.warn("[GenderFilter] can't listen for speech, going by the pitch of the voice", e);
  }

  ear.want = function want(track) {
    const now = performance.now();
    if (track) wantedAt = now;
    if (on && (on.track.readyState !== 'live' || (track && track.id !== on.track.id) || now - wantedAt > LINGER_MS)) stop();
    if (on && ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {}); // (blocked until you click on the page; or the computer slept)
    if (!track || on || starting || disposed || now < retryAt || track.readyState !== 'live') return;
    starting = true;
    start(track)
      .then(() => on && log('listening whether they talk'), (e) => !disposed && failed(e))
      .finally(() => (starting = false));
  };
  ear.working = () => !!on && ctx.state === 'running' && performance.now() - ranAt < 1500;

  ear.dispose = function dispose() {
    disposed = true;
    stop();
    if (ctx) ctx.close().catch(() => {});
    ctx = null;
  };

  CRGA.ear = ear;
})();
