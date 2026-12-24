/*
 * Timers that keep time while nobody sees the page.
 *
 * Chrome runs the timers of a page in a hidden tab or a covered window only once a second. The filter waits for a
 * timer dozens of times in one check (TensorFlow.js asks the graphics card every millisecond whether it is done), so a
 * man took 7 s instead of 1 s there, and a woman's chime came late or never. A worker's timers are not slowed
 * down, and neither is the sound clock, for a site that doesn't allow workers.
 *
 * Replaces setTimeout and setInterval for the extension's own scripts, also for the libraries (a page and its
 * extensions don't share them: the site's timers stay as they are). While the page is visible nothing changes; while it is
 * hidden, whichever comes first counts: Chrome's timer or the helper's call.
 */
(function () {
  const G = globalThis;
  const VERSION = 1; // (count up when this file changes: an update in the open page then replaces it)
  const CRGA = (G.CRGA = G.CRGA || {});
  const was = G.__crgaClock;
  if (was && was.version === VERSION) {
    CRGA.clock = was;
    return;
  }
  if (was) was.stop();

  const real = { setTimeout: G.setTimeout, setInterval: G.setInterval, clearTimeout: G.clearTimeout, clearInterval: G.clearInterval };
  const doc = G.document;
  const now = () => performance.now();
  const jobs = new Map(); // Chrome's number for the timer -> { fn, args, at, every }
  let helper = null; // { kind, ask(id, ms) }: calls due(id) after so many ms
  let stopped = false;

  /** @param called by the helper, not by Chrome's timer */
  function due(id, called) {
    const j = jobs.get(id);
    if (!j) return; // (it was quicker, or cleared)
    if (j.every == null) {
      jobs.delete(id);
      real.clearTimeout.call(G, id);
    } else {
      // (both call; each round counts once)
      if (doc.hidden ? now() < j.at - 1 : called) return;
      j.at = now() + j.every;
      if (doc.hidden) ask(id, j.every);
    }
    j.fn.apply(G, j.args);
  }

  // ---------- who calls while the page is hidden ----------
  function byWorker() {
    const url = URL.createObjectURL(new Blob(['onmessage = (e) => setTimeout(() => postMessage(e.data[0]), e.data[1]);'], { type: 'text/javascript' }));
    const w = new Worker(url);
    w.onmessage = (e) => {
      URL.revokeObjectURL(url);
      due(e.data, true);
    };
    w.onerror = () => {
      // (the site doesn't allow it)
      w.terminate();
      if (!stopped) use(bySound);
    };
    return { kind: 'worker', ask: (id, ms) => w.postMessage([id, ms]), end: () => w.terminate() };
  }
  /** The end of a silent sound of BEAT s, again and again as long as the page is hidden. */
  const BEAT = 0.01;
  function bySound() {
    const ctx = new AudioContext();
    const waiting = new Map(); // id -> when
    let on = false;
    // (put to sleep a moment ago, and needed again before it slept: resume() had no effect then)
    ctx.onstatechange = () => on && ctx.state === 'suspended' && ctx.resume().catch(() => {});
    const beat = () => {
      const s = new ConstantSourceNode(ctx, { offset: 0 });
      s.onended = () => {
        s.disconnect();
        const t = now();
        for (const [id, at] of [...waiting]) {
          if (at > t) continue;
          waiting.delete(id);
          try {
            due(id, true);
          } catch (e) {
            queueMicrotask(() => { throw e; }); // (reported as usual, but the clock goes on)
          }
        }
        if (doc.hidden && !stopped) return beat();
        on = false;
        waiting.clear(); // (visible again: Chrome's own timers do it)
        ctx.suspend().catch(() => {});
      };
      s.connect(ctx.destination);
      s.start();
      s.stop(ctx.currentTime + BEAT);
    };
    const ask = (id, ms) => {
      waiting.set(id, now() + ms);
      if (on) return;
      on = true;
      ctx.resume().catch(() => {});
      beat();
    };
    return { kind: 'sound', ask, end: () => ctx.suspend().catch(() => {}) };
  }
  function use(make) {
    if (helper) helper.end();
    try {
      helper = make();
    } catch (_) {
      if (make === byWorker) return use(bySound);
      helper = { kind: 'none', ask() {}, end() {} };
    }
    everybody();
  }
  function ask(id, ms) {
    if (stopped) return;
    if (helper) helper.ask(id, ms);
    else use(byWorker);
  }
  const everybody = () => {
    for (const [id, j] of jobs) ask(id, Math.max(0, j.at - now()));
  };
  const onChange = () => {
    if (doc.hidden && jobs.size) everybody();
  };

  // ---------- the timers ----------
  G.setTimeout = function setTimeout(fn, ms = 0, ...args) {
    if (typeof fn !== 'function') return real.setTimeout.call(G, fn, ms, ...args);
    const id = real.setTimeout.call(G, () => due(id), ms);
    jobs.set(id, { fn, args, at: now() + (+ms || 0), every: null });
    if (doc.hidden) ask(id, +ms || 0);
    return id;
  };
  G.setInterval = function setInterval(fn, ms = 0, ...args) {
    if (typeof fn !== 'function') return real.setInterval.call(G, fn, ms, ...args);
    const every = Math.max(4, +ms || 0);
    const id = real.setInterval.call(G, () => due(id), every);
    jobs.set(id, { fn, args, at: now() + every, every });
    if (doc.hidden) ask(id, every);
    return id;
  };
  G.clearTimeout = G.clearInterval = function clear(id) {
    jobs.delete(id);
    real.clearTimeout.call(G, id);
  };
  doc.addEventListener('visibilitychange', onChange);

  CRGA.clock = G.__crgaClock = {
    version: VERSION,
    /** 'worker' | 'sound' | 'none' | null (the page was never hidden) */
    get helper() {
      return helper && helper.kind;
    },
    /** A newer version takes over (what is still waiting is called by Chrome's own timers). */
    stop() {
      stopped = true;
      Object.assign(G, real);
      doc.removeEventListener('visibilitychange', onChange);
      if (helper) helper.end();
      helper = null;
    },
  };
})();
