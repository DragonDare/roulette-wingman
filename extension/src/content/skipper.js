/*
 * Finds and presses the site's "Next" button.
 *
 *  1. A button you taught it (popup -> "Teach Next button", then click the button once).
 *  2. Otherwise a heuristic: visible clickable elements labelled Next / Skip / New partner ...
 *  3. Optionally also sends a keyboard shortcut (popup setting).
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const host = location.hostname;
  let taught = null; // {selector, text}

  async function reload() {
    const { nextButtons } = await chrome.storage.local.get('nextButtons');
    taught = (nextButtons && nextButtons[host]) || null;
  }
  reload();

  const EXACT = /^(next|skip|next partner|new partner|next person|next stranger|new chat|next chat|start new|далее|следующий|siguiente|suivant|weiter|próximo|proximo|avanti|sonraki|下一个)$/i;
  const PARTIAL = /\b(next|skip)\b/i;
  const NEGATIVE = /\b(stop|report|block|exit|leave|end|ban|close|cancel|settings|login|log in|sign|buy|premium|upgrade|vip)\b/i;
  const CLICKABLE = 'button, [role="button"], a, input[type="button"], input[type="submit"]';
  const CANDIDATES = `${CLICKABLE}, [class*="next" i], [class*="skip" i], [id*="next" i], [id*="skip" i], [data-testid*="next" i], [aria-label*="next" i], [title*="next" i], [aria-label*="skip" i], [title*="skip" i]`;

  const textOf = (el) => (el.innerText || el.value || el.textContent || '').trim().replace(/\s+/g, ' ');
  const attr = (el, a) => el.getAttribute(a) || '';

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity || '1') > 0.05;
  }

  const isOurs = (el) => !!el.closest('[data-crga-ui]');
  const clickableAncestor = (el) => el.closest(CLICKABLE) || el;

  /** It's in the page, but can't be pressed right now: switched off, made invisible, or tiny (while the site is still connecting). */
  const isOff = (el) => el.disabled || attr(el, 'aria-disabled') === 'true' || !isVisible(el);
  // (also when it is tiny: the site lets it grow from nothing. On the real site that made "no Next button found")
  const hasPlace = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };
  /** @param off also count a button that can't be pressed right now */
  function score(el, off) {
    if (isOurs(el) || !(off ? hasPlace(el) : isVisible(el))) return -Infinity;
    const text = textOf(el);
    const label = `${attr(el, 'aria-label')} ${attr(el, 'title')} ${attr(el, 'data-testid')}`.trim();
    const idCls = `${el.id || ''} ${attr(el, 'class')}`;
    let s = 0;
    if (EXACT.test(text)) s += 10;
    else if (text.length <= 30 && PARTIAL.test(text)) s += 6;
    if (EXACT.test(label) || PARTIAL.test(label)) s += 6;
    if (/next|skip/i.test(idCls)) s += 3;
    if (el.matches(CLICKABLE)) s += 2;
    if (NEGATIVE.test(text) || NEGATIVE.test(label)) s -= 20;
    if (!off && isOff(el)) s -= 20;
    if (text.length > 40) s -= 8;
    return s;
  }

  function findHeuristic(off) {
    // Needs real evidence (a "Next"/"Skip" text or label): a class name alone is not enough,
    // so we never click e.g. a promo-carousel arrow.
    let best = null;
    let bestScore = 5;
    let bestArea = Infinity;
    for (const el of document.querySelectorAll(CANDIDATES)) {
      const sc = score(el, off);
      if (sc === -Infinity) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (sc > bestScore || (best && sc === bestScore && area < bestArea)) {
        best = el;
        bestScore = sc;
        bestArea = area;
      }
    }
    return best ? clickableAncestor(best) : null;
  }

  function findTaught() {
    if (!taught) return null;
    try {
      const el = taught.selector && document.querySelector(taught.selector);
      if (el && isVisible(el)) return el;
    } catch (_) {
      /* invalid selector */
    }
    if (taught.text) {
      for (const el of document.querySelectorAll(CLICKABLE)) {
        if (!isOurs(el) && isVisible(el) && textOf(el) === taught.text) return el;
      }
    }
    return null;
  }

  function find() {
    return findTaught() || findHeuristic();
  }

  /** The button is there, but the site has switched it off: it is still connecting. */
  function off() {
    const el = find();
    return el ? isOff(el) : !!findHeuristic(true);
  }

  /** Diagnostics: the button, also when it can't be pressed, and why it can't. */
  function describe() {
    const el = find() || findHeuristic(true);
    if (!el) return null;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { says: (attr(el, 'aria-label') || textOf(el)).slice(0, 40), can: !isOff(el), disabled: !!el.disabled, ariaDisabled: attr(el, 'aria-disabled') || null, opacity: s.opacity, visibility: s.visibility, pointerEvents: s.pointerEvents, size: `${Math.round(r.width)}x${Math.round(r.height)}` };
  }

  /** A full, realistic click sequence (some sites react to pointerdown/mousedown, others to click). */
  function press(el) {
    const r = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      button: 0,
      view: window,
    };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...ptr, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', ptr));
    el.dispatchEvent(new MouseEvent('mouseup', base));
    el.click();
  }

  function sendKey(key) {
    const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
    const opts = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true };
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  /**
   * @param last the button pressed a moment ago, when this is a second try (its text may have changed)
   * @returns {ok:boolean, how:string, el, rect, busy} el / rect: the button and where it was when pressed. busy: it is there,
   *   but the site has switched it off for a moment ("Skip: Connecting"): try again soon
   */
  function skip(settings, last) {
    const el = find() || (last && isVisible(last) ? last : null);
    if (!(settings && settings.skipKey)) {
      const off = el ? isOff(el) : findHeuristic(true);
      if (off) return { ok: false, busy: true, el: null, rect: null, how: 'the Next button is switched off right now' };
    }
    const rect = el ? el.getBoundingClientRect() : null; // before the press: the site may hide it
    if (el) press(el);
    if (settings && settings.skipKey) sendKey(settings.skipKey);
    if (el) return { ok: true, el, rect, how: `clicked "${textOf(el).slice(0, 20) || el.tagName.toLowerCase()}"` };
    if (settings && settings.skipKey) return { ok: true, el: null, rect: null, how: `pressed ${settings.skipKey}` };
    return { ok: false, el: null, rect: null, how: 'no Next button found' };
  }

  // ---------- teach mode ----------
  const stableToken = (t) =>
    !!t && t.length < 40 && !/\d{3,}/.test(t) && !/^(css|sc|jsx|svelte|emotion|chakra|mui|tw|_)[-_]/i.test(t) && !/[a-z0-9]{5,}_[a-z0-9]{4,}/i.test(t);

  const unique = (sel) => {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_) {
      return false;
    }
  };

  function buildSelector(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id && stableToken(el.id) && unique(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-action', 'aria-label', 'title', 'name']) {
      const v = el.getAttribute(a);
      if (v) {
        const sel = `${tag}[${a}="${CSS.escape(v)}"]`;
        if (unique(sel)) return sel;
      }
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      const t = cur.tagName.toLowerCase();
      if (cur !== el && cur.id && stableToken(cur.id)) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        const sel = parts.join(' > ');
        if (unique(sel)) return sel;
        break;
      }
      let part = t;
      const classes = Array.from(cur.classList).filter(stableToken).slice(0, 2);
      if (classes.length) part += classes.map((c) => `.${CSS.escape(c)}`).join('');
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(part);
      const sel = parts.join(' > ');
      if (unique(sel)) return sel;
      cur = parent;
    }
    return parts.join(' > ');
  }

  let teaching = null;
  /** Wait for the user's next click and remember that element as the Next button. */
  function teach() {
    if (teaching) return teaching.promise;
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    const finish = (result) => {
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('keydown', onKey, true);
      teaching = null;
      resolve(result);
    };
    const onClick = async (e) => {
      const target = e.composedPath ? e.composedPath()[0] : e.target;
      if (!(target instanceof Element) || isOurs(target)) return;
      const el = clickableAncestor(target);
      const entry = { selector: buildSelector(el), text: textOf(el).slice(0, 40) };
      taught = entry;
      finish({ ok: true, ...entry }); // before saving, so our own storage event can't cancel us
      const { nextButtons = {} } = await chrome.storage.local.get('nextButtons');
      nextButtons[host] = entry;
      await chrome.storage.local.set({ nextButtons });
    };
    const onKey = (e) => {
      if (e.key === 'Escape') finish({ ok: false, cancelled: true });
    };
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
    teaching = { promise, finish };
    return promise;
  }

  /** Another frame saved the button: stop waiting for a click here. */
  function cancelTeach() {
    if (teaching) teaching.finish({ ok: false, superseded: true });
  }

  async function forget() {
    const { nextButtons = {} } = await chrome.storage.local.get('nextButtons');
    delete nextButtons[host];
    await chrome.storage.local.set({ nextButtons });
    taught = null;
  }

  CRGA.skipper = {
    find,
    off,
    describe,
    skip,
    teach,
    cancelTeach,
    forget,
    reload,
    get taught() {
      return taught;
    },
    get teaching() {
      return !!teaching;
    },
  };
})();
