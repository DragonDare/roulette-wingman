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
      position: fixed; z-index: 2147483646; left: 16px; bottom: 16px; width: 286px;
      font: 12px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #e8eaf0; background: rgba(17, 20, 28, 0.92); border: 1px solid rgba(255,255,255,0.08);
      border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.45); backdrop-filter: blur(6px);
      user-select: none; overflow: hidden;
    }
    .head { display: flex; align-items: center; gap: 6px; padding: 8px 10px; cursor: move;
      background: rgba(255,255,255,0.04); border-bottom: 1px solid rgba(255,255,255,0.06); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #6b7280; flex: none; }
    .dot.on { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
    .dot.busy { background: #f59e0b; }
    .dot.err { background: #ef4444; }
    .title { font-weight: 650; letter-spacing: 0.2px; flex: 1; white-space: nowrap; }
    .btn { all: unset; cursor: pointer; padding: 2px 7px; border-radius: 6px; color: #cbd5e1;
      background: rgba(255,255,255,0.07); font-size: 11px; }
    .btn:hover { background: rgba(255,255,255,0.15); color: #fff; }
    .btn.keep { color: #86efac; }
    .btn.keep:hover { background: rgba(34,197,94,0.25); }
    .body { padding: 8px 10px 10px; display: grid; grid-template-columns: 64px 1fr; gap: 4px 8px; }
    .k { color: #8b93a7; }
    .v { color: #e8eaf0; min-height: 16px; }
    .word { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .word .on { color: #86efac; }
    .word .btn { white-space: nowrap; }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; }
    .chip { padding: 0 6px; border-radius: 9px; font-size: 11px; font-weight: 600; }
    .chip.m { background: rgba(239,68,68,0.18); color: #fca5a5; }
    .chip.f { background: rgba(34,197,94,0.18); color: #86efac; }
    .chip.u { background: rgba(245,158,11,0.18); color: #fcd34d; }
    .verdict.keep { color: #86efac; font-weight: 650; }
    .verdict.skip { color: #fca5a5; font-weight: 650; }
    .stats { grid-column: 1 / -1; margin-top: 4px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.06);
      color: #8b93a7; font-size: 11px; display: grid; grid-template-columns: 1fr auto auto auto auto; gap: 2px 10px;
      font-variant-numeric: tabular-nums; }
    .stats b { font-weight: 700; font-size: 12px; }
    .stats .sm { color: #fca5a5; }
    .stats .sf { color: #86efac; }
    .stats .su { color: #8b93a7; }
    .stats .sm b { color: #fecaca; }
    .stats .sf b { color: #bbf7d0; }
    .stats .su b { color: #cbd5e1; }
    .stats .sg { color: #c4b5fd; }
    .stats .sg b { color: #ddd6fe; }
    .toast { margin: 0 10px 10px; padding: 6px 8px; border-radius: 8px; font-weight: 600; display: none; }
    .toast.show { display: block; }
    .toast.skip { background: rgba(239,68,68,0.2); color: #fecaca; }
    .toast.keep { background: rgba(34,197,94,0.18); color: #bbf7d0; }
    .toast.warn { background: rgba(245,158,11,0.2); color: #fde68a; }
    .toast.info { background: rgba(59,130,246,0.2); color: #bfdbfe; }
    .collapsed .body, .collapsed .toast { display: none; }
    .collapsed { width: auto; }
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
    .who { font-weight: 650; }
    .who.filter { color: #93c5fd; }
    .who.you { color: #cbd5e1; }
    .who.them { color: #fdba74; }
    .stats .ends { grid-column: 1 / -1; }
    canvas.boxes { position: fixed; z-index: 2147483645; pointer-events: none; left: 0; top: 0; }
  `;

  // Mac keyboards: Chrome's Alt is the Option key
  const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const KEY = (k) => (MAC ? `⌥ Option+Shift+${k}` : `Alt+Shift+${k}`);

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
      <div class="panel">
        <div class="head">
          <span class="dot"></span><span class="title">Gender Filter</span>
          <button class="btn keep" data-act="keep" title="Keep this person: never skip them automatically (${KEY('K')})">Keep</button>
          <button class="btn" data-act="skip" title="Skip this person now">Skip</button>
          <button class="btn" data-act="toggle" title="Pause the filter for this person (${KEY('G')}). It goes on again by itself with the next one.">Pause</button>
          <button class="btn" data-act="collapse" title="Collapse">–</button>
        </div>
        <div class="body">
          <span class="k">Face</span><span class="v" data-f="face">–</span>
          <span class="k">Voice</span><span class="v" data-f="voice">–</span>
          <span class="k">Skip word</span><span class="v word"><span data-f="word">–</span><button class="btn" data-act="word" title="Your skip word: say it and the person is skipped, hands free">Teach</button></span>
          <span class="k">Pause word</span><span class="v word"><span data-f="pauseword">–</span><button class="btn" data-act="pauseword" title="Your pause word: say it and the filter leaves this person alone, hands free. It goes on again by itself with the next one.">Teach</button></span>
          <span class="k">Status</span><span class="v verdict" data-f="status">Starting…</span>
          <span class="k">Last</span><span class="v" data-f="last">–</span>
          <div class="stats" data-f="stats"></div>
        </div>
        <div class="toast"></div>
      </div>`;
    const $ = (s) => root.querySelector(s);
    const panel = $('.panel');
    const dot = $('.dot');
    const fields = { face: $('[data-f=face]'), voice: $('[data-f=voice]'), word: $('[data-f=word]'), pauseword: $('[data-f=pauseword]'), status: $('[data-f=status]'), last: $('[data-f=last]'), stats: $('[data-f=stats]') };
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

    let dragged = null; // {left, top} you dragged the panel to; null: it stays in the bottom left corner
    /** Put it there, all of it inside the window (which may be smaller now, or the panel taller: expanded). */
    const putPanel = (w, h) => {
      if (!dragged) return;
      const r = panel.getBoundingClientRect();
      w ??= Math.ceil(r.width);
      h ??= Math.ceil(r.height);
      panel.style.left = `${Math.max(0, Math.min(innerWidth - w, dragged.left))}px`;
      panel.style.top = `${Math.max(0, Math.min(innerHeight - h, dragged.top))}px`;
      panel.style.bottom = 'auto';
    };
    const onResize = () => putPanel();
    window.addEventListener('resize', onResize);

    // restore position / collapsed state
    chrome.storage.local.get('hud').then(({ hud }) => {
      if (!hud) return;
      if (hud.left != null) dragged = { left: hud.left, top: hud.top };
      if (hud.collapsed) {
        panel.classList.add('collapsed');
        collapseBtn.textContent = '+';
      }
      putPanel();
    });
    const savePos = () => {
      chrome.storage.local.set({ hud: { ...dragged, collapsed: panel.classList.contains('collapsed') } });
    };

    root.addEventListener('click', (e) => {
      const act = e.target && e.target.getAttribute && e.target.getAttribute('data-act');
      if (act === 'toggle') onToggle();
      if (act === 'skip') onSkipNow();
      if (act === 'keep') onKeep();
      if (act === 'word') onTeachWord('skip');
      if (act === 'pauseword') onTeachWord('pause');
      if (act === 'collapse') {
        panel.classList.toggle('collapsed');
        collapseBtn.textContent = panel.classList.contains('collapsed') ? '+' : '–';
        putPanel();
        savePos();
      }
    });

    // drag by header
    $('.head').addEventListener('pointerdown', (e) => {
      if (e.target.closest('.btn')) return;
      const r = panel.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      const move = (ev) => {
        dragged = { left: ev.clientX - dx, top: ev.clientY - dy };
        putPanel(60, 30); // (while dragging it may hang over the edge)
      };
      const up = () => {
        window.removeEventListener('pointermove', move, true);
        window.removeEventListener('pointerup', up, true);
        savePos();
      };
      window.addEventListener('pointermove', move, true);
      window.addEventListener('pointerup', up, true);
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
     * "Last" row until the next one.
     * @param who 'filter' | 'you' | 'them'
     * @param why e.g. "male face (92%)", or ''
     * @param rect where the stranger's video is (null: top centre of the page)
     */
    function showEnded(who, why, rect, ms = 3000) {
      hideNote();
      showLine(ended, who, ENDED[who], why, rect);
      clearTimeout(endedTimer);
      endedTimer = setTimeout(hideEnded, ms);
      const b = line('span', ENDED[who]);
      b.className = `who ${who}`;
      fields.last.replaceChildren(b, ...(why ? [` · ${why}`] : []));
      fields.last.title = who === 'them' ? 'They pressed Next or lost their connection: the two look the same from here' : '';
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
    }

    const pct = (p) => `${Math.round(p * 100)}%`;
    function chipsHtml(faces, rule) {
      if (!faces.length) return '';
      return `<span class="chips">${faces
        .map((f) => {
          const pm = CRGA.maleScore(f);
          const cls = pm >= rule.male ? 'm' : 1 - pm >= rule.female ? 'f' : 'u';
          const label = f.gender === 'male' ? '♂' : '♀';
          return `<span class="chip ${cls}">${label} ${pct(f.prob)}</span>`;
        })
        .join('')}</span>`;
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
    /** view: see main.js buildView() */
    function render(view) {
      set(dot, 'className', `dot ${view.dot || ''}`);
      set(dot, 'title', view.build ? `build ${view.build}` : '');
      set(toggleBtn, 'textContent', view.enabled ? 'Pause' : 'Resume');
      set(fields.face, 'innerHTML', view.faces ? chipsHtml(view.faces, view.rule) || `<span class="k">${view.faceNote || 'no face'}</span>` : '–');
      set(fields.voice, 'textContent', view.voice || '–');
      for (const [id, f] of [['skip', fields.word], ['pause', fields.pauseword]]) {
        const w = view.words && view.words[id];
        if (!w) continue;
        set(f, 'textContent', w.text);
        set(f, 'className', w.on ? 'on' : '');
        set(wordBtns[id], 'textContent', w.button);
      }
      set(fields.status, 'textContent', view.status || '');
      set(fields.status, 'className', `v verdict ${view.statusKind || ''}`);
      const row = (label, c, title) =>
        `<span class="sl" title="${title}">${label}</span>` +
        `<span class="sm" title="Males">♂ <b>${c.males || 0}</b></span>` +
        `<span class="sf" title="Females">♀ <b>${c.females || 0}</b></span>` +
        `<span class="su" title="Unclear: left before a face or voice was detected">? <b>${c.unclear || 0}</b></span>` +
        `<span class="sg" title="Group chats (3+ people), always skipped">👥 <b>${c.groups || 0}</b></span>`;
      set(
        fields.stats,
        'innerHTML',
        row('This session', view.session || {}, 'Since this page was opened') + row('All time', view.stats || {}, 'Reset from the extension popup') +
        (view.ends
          ? `<span class="ends" title="Who ended the chats since this page was opened">Skipped by: <span class="who filter">filter ${view.ends.filter}</span> · <span class="who you">you ${view.ends.you}</span> · <span class="who them">them ${view.ends.them}</span></span>`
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
    function drawBoxes(list, rule) {
      if (!(list || []).some(({ res }) => res && res.faces.length)) return clearBoxes();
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
      for (const { video, res } of list || []) drawVideoBoxes(video, res, rule);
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
        const minScore = f.lowLight ? Math.min(rule.minScore, rule.lowLightMinScore ?? rule.minScore) : rule.minScore;
        const usable = f.score >= minScore && Math.min(f.width, f.height) >= rule.minSize;
        bctx.setLineDash(usable ? [] : [4, 4]);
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
      window.removeEventListener('resize', onResize);
      host.remove();
      mounted = false;
    }

    return { mount, render, flash, showBanner, markPress, clearMark, showEnded, hideEnded, showNote, hideNote, setVisible, drawBoxes, clearBoxes, destroy, get mounted() { return mounted; }, get visible() { return visible; } };
  }

  CRGA.createHud = createHud;
})();
