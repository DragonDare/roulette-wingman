/*
 * "A woman is on screen": a chime and the whole page pulsing green, for someone who is working on
 * another computer and sees this screen only from the corner of their eye.
 *
 *  - Starts when a stranger is confirmed female (main.js), once per stranger.
 *  - Not sure, but probably a woman: the same, but gentle (two soft chimes, over after 8 s).
 *  - The site needs you (nobody comes, Next doesn't work): gentle too, but amber and with a lower chime.
 *  - Stops as soon as you touch this computer or say anything (main.js listens), the stranger
 *    leaves, or after PULSE_MS.
 *  - The tab's title says it too (you may be in another tab), until she leaves or you are there.
 *  - The chime is played by the page (Web Audio), not spoken: Chrome takes the sound it plays itself
 *    out of your microphone (echo cancellation), but not necessarily a voice of the operating system.
 *
 *   const a = CRGA.createAlert({ onStop });
 *   a.start({ text, sound: true, flash: true });   a.stop();   a.dispose();
 *   start({ ..., atLeast: 3000 }) ignores you for the first 3 s (the popup's Test button).
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});

  const PULSE_MS = 20000;
  const GENTLE_MS = 8000;
  // seconds after the start, and how loud: the first one gentle, then more insistent
  const CHIMES = [
    [0, 0.35],
    [4, 0.6],
    [10, 0.9],
  ];
  const GENTLE_CHIMES = [
    [0, 0.3],
    [4, 0.3],
  ];
  const HIGHER = [880, 1318.5]; // the two notes: a woman
  const LOWER = [587.3, 440]; // the site needs you (going down)
  const MOVE_PX = 25; // a nudged desk is not "you are here"

  // One slow pulse per 1.2 s: easy to notice sideways, far below flicker rates that are a risk for
  // people with photosensitive epilepsy (3 per second). The edges stay green between two pulses.
  const CSS_TEXT = `
    :host { all: initial; --c: #22c55e; --glow: rgba(34,197,94,0.75); --text: #15803d; }
    :host([data-crga-alert="site"]) { --c: #f59e0b; --glow: rgba(245,158,11,0.75); --text: #b45309; }
    .glow, .wash { position: fixed; inset: 0; z-index: 2147483640; pointer-events: none; }
    .glow { box-shadow: inset 0 0 0 14px var(--c), inset 0 0 110px 40px var(--glow); }
    .wash { background: var(--c); opacity: 0; animation: crga-wash 1.2s ease-in-out infinite; }
    .text { position: fixed; z-index: 2147483641; left: 50%; top: 24px; transform: translateX(-50%); pointer-events: none;
      padding: 14px 26px; border-radius: 16px; background: var(--text); color: #fff; border: 3px solid #fff; text-align: center;
      font: 800 30px/1.2 system-ui, sans-serif; box-shadow: 0 10px 34px rgba(0,0,0,0.5); max-width: 86vw; }
    .text small { display: block; margin-top: 2px; font-size: 14px; font-weight: 600; opacity: 0.92; }
    @keyframes crga-wash { 0%, 100% { opacity: 0; } 45%, 55% { opacity: 0.5; } }
    @media (prefers-reduced-motion: reduce) { .wash { animation: none; opacity: 0.22; } }
  `;

  function createAlert({ onStop } = {}) {
    let host = null;
    let ctx = null;
    let timers = [];
    let from = null; // where the pointer was first seen during this alert
    let active = false;
    let forSite = false; // it's about the site, not about the stranger on screen
    let deafUntil = 0;
    let title = null; // { ours, was }
    let trial = false; // the popup's Test button: nobody is there

    function setTitle(text) {
      if (title && document.title === title.ours) document.title = title.was;
      title = text && { ours: text, was: document.title };
      if (text) document.title = text;
    }

    /** Two bell notes. Scheduled on the audio clock, so a busy page can't garble it. */
    function chime(volume, notes) {
      if (!ctx || ctx.state !== 'running') return;
      const out = ctx.createGain();
      out.gain.value = volume;
      out.connect(ctx.destination);
      notes.forEach((hz, i) => {
        const at = 0.22 * i;
        // a bell: the tone and its octave, the octave dying away faster
        for (const [k, level, seconds] of [
          [1, 0.6, 1.1],
          [2, 0.25, 0.5],
        ]) {
          const t = ctx.currentTime + 0.02 + at;
          const o = ctx.createOscillator();
          const g = ctx.createGain();
          o.frequency.value = hz * k;
          g.gain.setValueAtTime(0, t);
          g.gain.linearRampToValueAtTime(level, t + 0.012);
          g.gain.exponentialRampToValueAtTime(0.001, t + seconds);
          o.connect(g).connect(out);
          o.start(t);
          o.stop(t + seconds + 0.05);
        }
      });
      setTimeout(() => out.disconnect(), 2000);
    }

    function onInput(e) {
      if (!e.isTrusted || performance.now() < deafUntil) return; // (not trusted: the filter's own clicks)
      if (e.type === 'pointermove') {
        if (!from) from = { x: e.clientX, y: e.clientY };
        if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < MOVE_PX) return;
      }
      stop('you');
    }
    const INPUTS = ['pointerdown', 'pointermove', 'keydown', 'wheel'];

    function start({ text = 'Woman on screen', sound = true, flash = true, atLeast = 0, gentle = false, site = false } = {}) {
      stop('again');
      if (!sound && !flash) return;
      active = true;
      forSite = site;
      from = null;
      trial = atLeast > 0;
      setTitle(`${site ? '⚠' : '♀'} ${text}`);
      deafUntil = performance.now() + atLeast;
      INPUTS.forEach((t) => window.addEventListener(t, onInput, { capture: true, passive: true }));
      if (flash) {
        host = document.createElement('div');
        host.setAttribute('data-crga-ui', '');
        host.setAttribute('data-crga-alert', site ? 'site' : '');
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = `<style>${CSS_TEXT}</style><div class="wash"></div><div class="glow"></div><div class="text"><span></span><small>Say anything or move the mouse to stop</small></div>`;
        root.querySelector('span').textContent = text;
        (document.body || document.documentElement).appendChild(host);
      }
      if (sound) {
        try {
          if (!ctx) ctx = new AudioContext();
          // (only blocked when you have never clicked on the page: the flash still works then)
          const ready = ctx.state === 'running' ? Promise.resolve() : ctx.resume();
          for (const [s, volume] of gentle ? GENTLE_CHIMES : CHIMES) timers.push(setTimeout(() => ready.then(() => active && chime(volume, site ? LOWER : HIGHER)).catch(() => {}), s * 1000));
        } catch (e) {
          console.warn('[GenderFilter] no chime', e);
        }
      }
      timers.push(setTimeout(() => stop('time'), gentle ? GENTLE_MS : PULSE_MS));
    }

    /** @param why 'you' | 'talked' | 'time' | 'gone' | 'again' */
    function stop(why = 'gone') {
      if (why !== 'time' || trial) setTitle(null); // (the chimes are over, but she is still there)
      if (!active) return;
      active = false;
      timers.forEach(clearTimeout);
      timers = [];
      INPUTS.forEach((t) => window.removeEventListener(t, onInput, { capture: true }));
      if (host) host.remove();
      host = null;
      if (onStop) onStop(why);
    }

    function dispose() {
      stop('gone');
      if (ctx) ctx.close().catch(() => {});
      ctx = null;
    }

    return {
      start,
      stop,
      dispose,
      get active() {
        return active;
      },
      get forSite() {
        return active && forSite;
      },
      /** 'running' | 'suspended' (click the page once) | null (no chime asked for yet) */
      get audio() {
        return ctx ? ctx.state : null;
      },
    };
  }

  CRGA.createAlert = createAlert;
})();
