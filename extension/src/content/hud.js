/*
 * On-page status panel + face boxes drawn over the stranger's video.
 * Lives in a closed-off shadow root so the site's CSS can't break it (and vice versa).
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});

  const CSS_TEXT = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .panel {
      --text: #eef1f7; --muted: #a7b0c2; --male: #ff9a9f; --female: #6fe3a1; --unsure: #ffcf70; --line: rgba(255,255,255,0.1);
      position: fixed; z-index: 2147483646; left: 12px; bottom: 12px; width: 210px; overflow: hidden; cursor: move; user-select: none;
      /* (on a Mac: its system font is so wide at this size that the last numbers were cut off) */
      font: 500 10.5px/14px "Helvetica Neue", ui-sans-serif, system-ui, "Segoe UI", Roboto, sans-serif; color: var(--text);
      background: rgba(19, 22, 32, 0.86); border-radius: 9px; box-shadow: 0 0 0 1px var(--line), 0 3px 12px rgba(0,0,0,0.35); backdrop-filter: blur(8px);
      font-variant-numeric: tabular-nums;
    }
    .panel button { all: unset; box-sizing: border-box; cursor: pointer; }
    .panel button:focus-visible { outline: 1.5px solid #8ab4ff; outline-offset: -1px; }
    .panel svg { width: 12px; height: 12px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
    /* the strip on top: what the filter thinks, readable from the side by its colour alone */
    .strip { display: flex; align-items: flex-start; padding: 3px 22px 3px 0; background: rgba(255,255,255,0.07); font-size: 11.5px; line-height: 15px; font-weight: 650; }
    .strip.keep { background: #15764a; }
    .strip.skip { background: #a5323f; }
    .dot { flex: none; width: 7px; height: 15px; padding: 4px 5px 4px 8px; box-sizing: content-box; margin: -4px 0; }
    .dot::before { content: ''; display: block; width: 7px; height: 7px; margin-top: 4px; border-radius: 50%; background: #7b8498; }
    .dot.on::before { background: #2fd673; }
    .dot.busy::before { background: #f7b23b; }
    .dot.err::before { background: #ff5a5f; }
    .strip.keep .dot::before, .strip.skip .dot::before { background: #fff; }
    .status { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .panel .fold { position: absolute; top: 2px; right: 3px; width: 17px; height: 17px; border-radius: 5px; text-align: center; font: 600 13px/16px system-ui, sans-serif; color: rgba(255,255,255,0.75); }
    .mid { display: flex; gap: 6px; padding: 4px 4px 4px 8px; }
    .rows { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .row { display: flex; gap: 5px; min-height: 14px; }
    .row > svg { margin-top: 1px; color: var(--muted); }
    .v { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .v b { font-weight: 700; margin-right: 6px; }
    .m { color: var(--male); } .f { color: var(--female); } .u { color: var(--unsure); } .g { color: #cabdff; }
    .words { display: flex; flex-wrap: wrap; gap: 2px 3px; }
    .panel .say { padding: 0 3px; border-radius: 4px; background: rgba(255,255,255,0.09); font-size: 10px; white-space: nowrap; }
    .say.on span { color: var(--female); }
    .say.warn span { color: var(--unsure); }
    .side { display: flex; flex-direction: column; gap: 3px; width: 46px; flex: none; }
    .panel .btn { flex: 1; display: flex; align-items: center; justify-content: center; min-height: 17px; border-radius: 5px; background: rgba(255,255,255,0.11); font-weight: 600; }
    .panel .btn.keep { color: var(--female); }
    .panel .btn:hover, .panel .say:hover, .panel .fold:hover { background: rgba(255,255,255,0.24); color: #fff; }
    .foot { position: relative; padding: 3px 8px 4px; border-top: 1px solid var(--line); color: var(--muted); }
    .stats { display: grid; grid-template-columns: 1fr repeat(4, auto); column-gap: 6px; font-size: 10px; line-height: 13px; white-space: nowrap; }
    .stats b { font-weight: 700; }
    .stats .n { display: flex; align-items: center; justify-content: flex-end; gap: 3px; }
    .stats svg { width: 11px; height: 11px; }
    .ends { grid-column: 1 / -1; display: flex; justify-content: space-between; align-items: center; gap: 5px; }
    .who { font-weight: 650; }
    .who.filter { color: #9cc4ff; }
    .who.you { color: var(--text); }
    .who.them { color: #ffbb80; }
    /* messages lie on top of the counters for a moment: the panel stays as small as it is */
    .toast { position: absolute; left: 0; right: 0; bottom: 0; min-height: 100%; padding: 4px 8px; display: none; align-items: center; font-weight: 600; line-height: 13px; color: #fff; }
    .toast.show { display: flex; }
    .toast.skip { background: #7c2933; }
    .toast.keep { background: #155c3c; }
    .toast.warn { background: #74500f; }
    .toast.info { background: #26467a; }
    .collapsed { width: auto; display: flex; }
    .collapsed .status, .collapsed .rows, .collapsed .foot { display: none; }
    .collapsed .strip { padding: 0; align-items: center; }
    .collapsed .dot { padding-right: 8px; }
    .collapsed .mid { padding: 3px 22px 3px 4px; }
    .collapsed .side { flex-direction: row; width: auto; }
    .collapsed .btn { padding: 0 6px; }
    .collapsed [data-act=toggle] { min-width: 46px; }
    .room { position: fixed; inset: 0; visibility: hidden; pointer-events: none; }
    .banner { position: fixed; z-index: 2147483647; left: 50%; top: 18px; transform: translateX(-50%);
      background: #2563eb; color: #fff; padding: 10px 16px; border-radius: 10px; font: 600 14px system-ui, sans-serif;
      box-shadow: 0 8px 24px rgba(0,0,0,0.4); display: none; pointer-events: none; }
    .banner.show { display: block; }
    /* "the filter pressed this button" (auto-skips only) */
    .mark { display: none; }
    .mark.show { display: block; }
    .ring, .marktext { position: fixed; z-index: 2147483647; pointer-events: none; }
    .ring { border: 3px solid #3b82f6; background: rgba(59,130,246,0.35);
      box-shadow: 0 0 0 2px #fff, 0 0 24px 8px rgba(59,130,246,0.85); }
    .ring::after { content: ''; position: absolute; inset: -3px; border: 4px solid #3b82f6; border-radius: inherit;
      opacity: 0; animation: crga-pulse 0.7s ease-out 2; }
    @keyframes crga-pulse { from { inset: -3px; opacity: 1; } to { inset: -30px; opacity: 0; } }
    .marktext { left: 0; top: 0; padding: 7px 12px; border-radius: 9px; background: #2563eb; color: #fff; white-space: nowrap;
      font: 650 14px/1.2 system-ui, sans-serif; border: 2px solid #fff; box-shadow: 0 6px 20px rgba(0,0,0,0.45); }
    @media (prefers-reduced-motion: reduce) { .ring::after { animation: none; } }
    /* who ended the last chat: one line on the top edge of the stranger's video, clear of the next face */
    .ended { position: fixed; z-index: 2147483647; left: 50%; top: 70px; transform: translateX(-50%); display: none;
      pointer-events: none; padding: 5px 14px; border-radius: 10px; border: 2px solid #fff; color: #fff; white-space: nowrap;
      font: 700 16px/1.25 system-ui, sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,0.5); }
    .ended.show { display: block; }
    .ended small { font-weight: 600; font-size: 13px; opacity: 0.92; margin-left: 8px; }
    .ended.filter { background: #2563eb; }
    .ended.you { background: #475569; }
    .ended.them { background: #c2410c; }
    canvas.boxes { position: fixed; z-index: 2147483645; pointer-events: none; left: 0; top: 0; }
  `;

  // Mac keyboards: Chrome's Alt is the Option key
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const KEY = (k) => (MAC ? `⌥ Option+Shift+${k}` : `Alt+Shift+${k}`);

  const icon = (d) => `<svg viewBox="0 0 16 16">${d}</svg>`;
  const ICON = {
    face: icon('<circle cx="8" cy="8" r="6.5"/><path d="M5.5 9.8c1.3 1.7 3.7 1.7 5 0M5.8 6.2v.3M10.2 6.2v.3"/>'),
    voice: icon('<path d="M1.5 7v2M4.7 4.5v7M8 2v12M11.3 5v6M14.5 7v2"/>'),
    last: icon('<path d="M2.5 3.2 9.5 8l-7 4.8zM13 3v10"/>'),
    word: icon('<rect x="5.6" y="1.2" width="4.8" height="8.2" rx="2.4"/><path d="M2.8 7.5a5.2 5.2 0 0 0 10.4 0M8 12.7v2.1"/>'),
    group: icon('<circle cx="5.6" cy="5" r="2.6"/><path d="M1 13.5c0-5 9.2-5 9.2 0M10.6 2.6a2.6 2.6 0 0 1 0 4.8M12.4 9.9c1.6.5 2.6 1.7 2.6 3.6"/>'),
  };

  function createHud({ onToggle, onSkipNow, onKeep, onTeachWord }) {
    const host = document.createElement('div');
    host.setAttribute('data-crga-ui', '');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${CSS_TEXT}</style>
      <canvas class="boxes"></canvas>
      <div class="banner"></div>
      <div class="mark"><div class="ring"></div><div class="marktext"></div></div>
      <div class="ended"></div>
      <div class="ended note"></div>
      <div class="room"></div>
      <div class="panel">
        <div class="strip"><span class="dot"></span><span class="status" data-f="status">Starting…</span></div>
        <button class="fold" data-act="collapse" title="Collapse">–</button>
        <div class="mid">
          <div class="rows">
            <div class="row" title="Face">${ICON.face}<span class="v" data-f="face">–</span></div>
            <div class="row" title="Voice">${ICON.voice}<span class="v" data-f="voice">–</span></div>
            <div class="row" title="Who ended the last chat">${ICON.last}<span class="v" data-f="last">–</span></div>
            <div class="row">${ICON.word}<span class="words"><button class="say" data-act="word">skip<span data-f="word"></span></button><button class="say" data-act="pauseword">pause<span data-f="pauseword"></span></button></span></div>
          </div>
          <div class="side">
            <button class="btn keep" data-act="keep" title="Keep this person: never skip them automatically (${KEY('K')})">Keep</button>
            <button class="btn" data-act="skip" title="Skip this person now">Skip</button>
            <button class="btn" data-act="toggle" title="Pause the filter for this person (${KEY('G')}). It goes on again by itself with the next one.">Pause</button>
          </div>
        </div>
        <div class="foot"><div class="stats" data-f="stats"></div><div class="toast"></div></div>
      </div>`;
    const $ = (s) => root.querySelector(s);
    const panel = $('.panel');
    const dot = $('.dot');
    const strip = $('.strip');
    const room = $('.room'); // as big as the window (without its scrollbars)
    const fields = { face: $('[data-f=face]'), voice: $('[data-f=voice]'), status: $('[data-f=status]'), last: $('[data-f=last]'), stats: $('[data-f=stats]') };
    const wordFields = { skip: $('[data-f=word]'), pause: $('[data-f=pauseword]') };
    const toast = $('.toast');
    const banner = $('.banner');
    const mark = $('.mark');
    const ring = $('.ring');
    const markText = $('.marktext');
    const ended = $('.ended');
    const note = $('.note');
    const boxes = $('canvas.boxes');
    const bctx = boxes.getContext('2d');
    const toggleBtn = $('[data-act=toggle]');
    const wordBtns = { skip: $('[data-act=word]'), pause: $('[data-act=pauseword]') };
    const collapseBtn = $('[data-act=collapse]');

    let mounted = false;
    let visible = true;
    const mount = () => {
      if (mounted) return;
      (document.body || document.documentElement).appendChild(host);
      mounted = true;
      putPanel();
    };

    // Where you dragged the panel to: how far from the nearest corner of the window ({x: {side, gap}, y: ...}), so
    // that it stays in that corner when it's collapsed or the window changes. null: bottom left.
    let spot = null;
    const nearest = (r, w, h) => ({
      x: r.left + r.width / 2 <= w / 2 ? { side: 'left', gap: r.left } : { side: 'right', gap: w - r.right },
      y: r.top + r.height / 2 <= h / 2 ? { side: 'top', gap: r.top } : { side: 'bottom', gap: h - r.bottom },
    });
    /** Put it there, all of it inside the window (which may be smaller now, or the panel bigger: expanded). */
    const putPanel = () => {
      if (!spot) return;
      const r = panel.getBoundingClientRect();
      const w = room.getBoundingClientRect();
      const gap = (at, size, all) => `${Math.round(Math.max(0, Math.min(at.gap, all - size)))}px`;
      Object.assign(panel.style, { left: 'auto', right: 'auto', top: 'auto', bottom: 'auto' });
      panel.style[spot.x.side] = gap(spot.x, r.width, w.width);
      panel.style[spot.y.side] = gap(spot.y, r.height, w.height);
    };
    window.addEventListener('resize', putPanel);

    // restore position / collapsed state
    const setCollapsed = (on) => {
      panel.classList.toggle('collapsed', on);
      collapseBtn.textContent = on ? '+' : '–';
      collapseBtn.title = on ? 'Show everything' : 'Collapse';
      putPanel();
    };
    chrome.storage.local.get('hud').then(({ hud }) => {
      if (!hud) return;
      if (hud.x && hud.y) spot = { x: hud.x, y: hud.y };
      else if (hud.left != null) {
        // stored by a version whose panel was bigger: the corner it was in then
        const [w, h] = hud.collapsed ? [282, 38] : [286, 267];
        const all = room.getBoundingClientRect();
        spot = nearest(new DOMRect(hud.left, hud.top, w, h), all.width, all.height);
      }
      setCollapsed(!!hud.collapsed);
    });
    const savePos = () => {
      chrome.storage.local.set({ hud: { ...spot, collapsed: panel.classList.contains('collapsed') } });
    };

    root.addEventListener('click', (e) => {
      const act = e.target.closest && e.target.closest('[data-act]')?.getAttribute('data-act');
      if (act === 'toggle') onToggle();
      if (act === 'skip') onSkipNow();
      if (act === 'keep') onKeep();
      if (act === 'word') onTeachWord('skip');
      if (act === 'pauseword') onTeachWord('pause');
      if (act === 'collapse') {
        setCollapsed(!panel.classList.contains('collapsed'));
        savePos();
      }
    });

    // drag it anywhere, except by its buttons (while dragging it may hang over the edge)
    panel.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      let moved = false;
      const move = (ev) => {
        const dx = ev.clientX - e.clientX;
        const dy = ev.clientY - e.clientY;
        if (!moved && Math.hypot(dx, dy) < 3) return; // (a click)
        moved = true;
        const all = room.getBoundingClientRect();
        const left = Math.max(0, Math.min(all.width - 60, r.left + dx));
        const top = Math.max(0, Math.min(all.height - 30, r.top + dy));
        Object.assign(panel.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });
        spot = nearest(new DOMRect(left, top, r.width, r.height), all.width, all.height);
      };
      const up = () => {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        window.removeEventListener('pointercancel', up, true);
        if (moved) savePos();
      };
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', up, true);
      window.addEventListener('pointercancel', up, true);
    });

    let toastTimer = null;
    function flash(text, kind = 'info', ms = 2500) {
      toast.textContent = text;
      toast.className = `toast show ${kind}`;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => (toast.className = 'toast'), ms);
    }

    function showBanner(text) {
      banner.textContent = text || '';
      banner.classList.toggle('show', !!text);
    }

    let markFrame = 0;
    function clearMark() {
      cancelAnimationFrame(markFrame);
      mark.classList.remove('show');
    }
    /**
     * Light up the site's Next button: "the filter pressed this, not you or the stranger".
     * Drawn over the page (the site's own button isn't touched), and follows the button if it moves.
     * @param el the button, or null when only a key was sent (then just the text, bottom centre)
     * @param rect where the button was when it was pressed
     */
    function markPress(el, rect, text, ms = 2200) {
      clearMark();
      markText.textContent = text;
      ring.style.display = rect ? '' : 'none';
      const radius = el ? getComputedStyle(el).borderTopLeftRadius : '0px';
      ring.style.borderRadius = radius.endsWith('%') ? radius : `calc(${radius} + 6px)`;
      void mark.offsetWidth; // restart the pulse when two skips follow each other quickly
      mark.classList.add('show');
      const tw = markText.offsetWidth;
      const th = markText.offsetHeight;
      let left = ms;
      let last = performance.now();
      let at = rect || new DOMRect(innerWidth / 2, innerHeight - 10, 0, 0);
      const place = () => {
        // a page that stalls (busy computer, models loading) must not use up the light unseen
        const t = performance.now();
        left -= Math.min(100, t - last);
        last = t;
        if (left <= 0) return clearMark();
        // the site may hide or replace its button while it looks for the next person: stay put then
        const now = el && el.isConnected ? el.getBoundingClientRect() : null;
        if (now && now.width >= 4 && now.height >= 4) at = now;
        Object.assign(ring.style, { left: `${at.left - 6}px`, top: `${at.top - 6}px`, width: `${at.width + 12}px`, height: `${at.height + 12}px` });
        const above = at.top - th - 16;
        const x = Math.max(6, Math.min(innerWidth - tw - 6, at.left + at.width / 2 - tw / 2));
        const y = Math.max(6, Math.min(innerHeight - th - 6, above >= 6 ? above : at.bottom + 16));
        markText.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
        markFrame = requestAnimationFrame(place);
      };
      place();
    }

    const line = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
    /** One line at the top of the stranger's video (el: .ended or .note). */
    function showLine(el, kind, text, why, rect) {
      el.replaceChildren(line('span', text), ...(why ? [line('small', why)] : []));
      el.className = `${el === note ? 'ended note' : 'ended'} show ${kind}`;
      const r = rect && rect.width >= 80 ? rect : null;
      el.style.left = r ? `${Math.round(r.left + r.width / 2)}px` : '';
      el.style.top = r ? `${Math.round(Math.max(6, r.top - 18))}px` : '';
    }

    const ENDED = { filter: 'Filter skipped them', you: 'You skipped them', them: 'They skipped you' };
    let endedTimer = null;
    /**
     * Say who ended the last chat: at the top of the stranger's video for a moment, and in the panel's
     * row for it until the next one.
     * @param who 'filter' | 'you' | 'them'
     * @param why e.g. "face hidden, hair/body looks male (83%)", or ''
     * @param short the same in fewer words, for the panel
     * @param rect where the stranger's video is (null: top centre of the page)
     * @param own your own words for it ('': the usual ones)
     */
    function showEnded(who, why, rect, short = why, own = '', ms = 3000) {
      hideNote();
      const says = own || ENDED[who];
      showLine(ended, who, says, why, rect);
      clearTimeout(endedTimer);
      endedTimer = setTimeout(hideEnded, ms);
      const b = line('span', short ? `${who}: ` : says);
      b.className = `who ${who}`;
      fields.last.replaceChildren(b, ...(short ? [short] : []));
      fields.last.title = `Last chat: ${ENDED[who]}${why ? `, ${why}` : who === 'them' ? ' (they pressed Next or lost their connection: the two look the same from here)' : ''}`;
    }

    function hideEnded() {
      ended.className = 'ended';
    }

    let noteTimer = null;
    /** Something you asked for has happened (e.g. "Filter paused for this person"). */
    function showNote(text, why, rect, ms = 3000) {
      hideEnded();
      showLine(note, 'you', text, why, rect);
      clearTimeout(noteTimer);
      noteTimer = setTimeout(hideNote, ms);
    }
    function hideNote() {
      note.className = 'ended note';
    }

    function setVisible(v) {
      visible = v;
      panel.style.display = v ? '' : 'none';
      if (v) putPanel();
    }

    const pct = (p) => `${Math.round(p * 100)}%`;
    const FACES_SHOWN = 3; // (that's what fits; all of them in the tooltip)
    function facesHtml(faces, rule) {
      const one = (f) => {
        const pm = CRGA.maleScore(f);
        const cls = pm >= rule.male ? 'm' : 1 - pm >= rule.female ? 'f' : 'u';
        return `<b class="${cls}">${f.gender === 'male' ? '♂' : '♀'} ${pct(f.prob)}</b>`;
      };
      return faces.slice(0, FACES_SHOWN).map(one).join('') + (faces.length > FACES_SHOWN ? `+${faces.length - FACES_SHOWN}` : '');
    }

    // The panel is drawn about 10 times a second, and mostly nothing has changed: only touch what has
    // (the page would be laid out again each time, next to a live video).
    const shown = new Map(); // element -> { property: value }
    function set(el, prop, value) {
      let was = shown.get(el);
      if (!was) shown.set(el, (was = {}));
      if (was[prop] === value) return;
      was[prop] = value;
      el[prop] = value;
    }
    /** view: see main.js buildView(). What is cut short in the panel is there in full in the tooltips. */
    function render(view) {
      const tips = view.tips || {};
      set(dot, 'className', `dot ${view.dot || ''}`);
      set(dot, 'title', `Gender Filter${view.build ? `, build ${view.build}` : ''}`);
      set(strip, 'className', `strip ${view.statusKind || ''}`);
      set(fields.status, 'textContent', view.status || '');
      set(strip, 'title', tips.status || view.status || '');
      set(toggleBtn, 'textContent', view.enabled ? 'Pause' : 'Resume');
      const faces = view.faces || [];
      const b = view.body;
      set(fields.face, 'innerHTML', !view.faces ? '–' : facesHtml(faces, view.rule) || `${view.faceNote || 'no face'}${b ? ` &nbsp;<span class="${b.kind}">${b.text}</span>` : ''}`);
      set(fields.face, 'title', faces.length ? `Face: ${faces.map((f) => `${f.gender} ${pct(f.prob)}`).join(', ')}` : tips.face || '');
      set(fields.voice, 'textContent', view.voice || '–');
      set(fields.voice, 'title', `Voice: ${tips.voice || view.voice || '–'}`);
      for (const [id, name, does] of [['skip', 'Skip word', 'the person is skipped'], ['pause', 'Pause word', 'the filter leaves this person alone, until the next one']]) {
        const w = view.words && view.words[id];
        if (!w) continue;
        set(wordFields[id], 'textContent', w.mark);
        set(wordBtns[id], 'className', `say ${w.kind || ''}`);
        set(wordBtns[id], 'title', `${name}: ${w.text}. Say it and ${does}, hands free. Click to ${w.click || 'teach another word'}.`);
      }
      const num = (n) => (n >= 10000 ? `${Math.floor(n / 1000)}k` : n || 0); // (in full in the tooltip)
      const row = (label, c, title) =>
        `<span title="${title}">${label}</span>` +
        `<span class="n m" title="Males: ${c.males || 0}">♂ <b>${num(c.males)}</b></span>` +
        `<span class="n f" title="Females: ${c.females || 0}">♀ <b>${num(c.females)}</b></span>` +
        `<span class="n" title="Unclear: ${c.unclear || 0} left before a face or voice was detected">? <b>${num(c.unclear)}</b></span>` +
        `<span class="n g" title="Not alone: ${c.groups || 0} (group chats, or 2+ people in one video)">${ICON.group}<b>${num(c.groups)}</b></span>`;
      set(
        fields.stats,
        'innerHTML',
        row('Session', view.session || {}, 'Since this page was opened') + row('Total', view.stats || {}, 'All time. Reset from the extension popup') +
        (view.ends
          ? `<span class="ends" title="Who ended the chats since this page was opened">${ICON.last}<span class="who filter">filter ${view.ends.filter}</span><span class="who you">you ${view.ends.you}</span><span class="who them">them ${view.ends.them}</span></span>`
          : ''),
      );
    }

    // ---- face boxes over the video ----
    function contentRect(video) {
      const r = video.getBoundingClientRect();
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const fit = getComputedStyle(video).objectFit || 'contain';
      let sx = r.width / vw;
      let sy = r.height / vh;
      if (fit === 'contain') sx = sy = Math.min(sx, sy);
      else if (fit === 'scale-down') sx = sy = Math.min(1, sx, sy);
      else if (fit === 'cover') sx = sy = Math.max(sx, sy);
      else if (fit === 'none') sx = sy = 1;
      const w = vw * sx;
      const h = vh * sy;
      const t = getComputedStyle(video).transform;
      const mirrored = /^matrix\(\s*-/.test(t || '');
      return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, sx, sy, w, mirrored, clip: r };
    }

    let drawn = false; // (it covers the whole window: don't make the browser redraw it for nothing)
    function clearBoxes() {
      if (!drawn) return;
      drawn = false;
      bctx.clearRect(0, 0, boxes.width, boxes.height);
    }

    /** @param list [{video, res}] one entry per stranger video that was analysed */
    const SURELY_A_FACE = 0.6; // so sure must the detector have been once (artwork and patterns are mostly below)
    function drawBoxes(list, rule) {
      // (only around people, who have moved by themselves: not around a poster or a painting, nor what may be one, nor what
      // doesn't count)
      const people = (res) => {
        const least = (f) => (f.lowLight ? Math.min(rule.minScore, rule.lowLightMinScore ?? rule.minScore) : rule.minScore);
        return res ? res.faces.filter((f) => f.score >= least(f) && Math.min(f.width, f.height) >= rule.minSize && CRGA.isAlive(f) && (f.lowLight || !f.who || f.who.best >= SURELY_A_FACE)) : [];
      };
      list = (list || []).map(({ video, res }) => ({ video, res: res && { ...res, faces: people(res) } }));
      if (!list.some(({ res }) => res && res.faces.length)) return clearBoxes();
      drawn = true;
      const dpr = window.devicePixelRatio || 1;
      if (boxes.width !== Math.round(innerWidth * dpr) || boxes.height !== Math.round(innerHeight * dpr)) {
        boxes.width = Math.round(innerWidth * dpr);
        boxes.height = Math.round(innerHeight * dpr);
        boxes.style.width = `${innerWidth}px`;
        boxes.style.height = `${innerHeight}px`;
      }
      bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      bctx.clearRect(0, 0, innerWidth, innerHeight);
      for (const { video, res } of list) drawVideoBoxes(video, res, rule);
    }

    function drawVideoBoxes(video, result, rule) {
      if (!result || !result.faces.length || !video.videoWidth) return;
      const cr = contentRect(video);
      bctx.save();
      bctx.beginPath();
      bctx.rect(cr.clip.left, cr.clip.top, cr.clip.width, cr.clip.height);
      bctx.clip();
      bctx.lineWidth = 2;
      bctx.font = '600 12px system-ui, sans-serif';
      for (const f of result.faces) {
        const x0 = f.x / result.scale;
        const y0 = f.y / result.scale;
        const w = (f.width / result.scale) * cr.sx;
        const h = (f.height / result.scale) * cr.sy;
        let x = cr.left + x0 * cr.sx;
        if (cr.mirrored) x = cr.left + cr.w - x0 * cr.sx - w;
        const y = cr.top + y0 * cr.sy;
        const pm = CRGA.maleScore(f);
        const color = pm >= rule.male ? '#ef4444' : 1 - pm >= rule.female ? '#22c55e' : '#f59e0b';
        bctx.strokeStyle = color;
        bctx.strokeRect(x, y, w, h);
        const label = `${f.gender === 'male' ? 'M' : 'F'} ${pct(f.prob)}`;
        const tw = bctx.measureText(label).width + 8;
        // keep the label inside the visible video even when the face box is bigger than the frame
        const lx = Math.min(Math.max(x - 1, cr.clip.left), cr.clip.right - tw);
        const ly = Math.max(y - 18, cr.clip.top);
        bctx.fillStyle = color;
        bctx.fillRect(lx, ly, tw, 18);
        bctx.fillStyle = '#fff';
        bctx.fillText(label, lx + 4, ly + 13);
      }
      bctx.restore();
    }

    /** Remove the panel for good (an updated version of the extension takes over). */
    function destroy() {
      clearTimeout(toastTimer);
      clearTimeout(endedTimer);
      clearTimeout(noteTimer);
      clearMark();
      window.removeEventListener('resize', putPanel);
      host.remove();
      mounted = false;
    }

    return { mount, render, flash, showBanner, markPress, clearMark, showEnded, hideEnded, showNote, hideNote, setVisible, drawBoxes, clearBoxes, destroy, get mounted() { return mounted; }, get visible() { return visible; } };
  }

  CRGA.createHud = createHud;
})();
