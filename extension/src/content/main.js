/*
 * Orchestrator: watches the strangers' video + audio, asks PartnerJudge what to do,
 * presses Next when a male (or a group chat) is detected, and keeps the on-page panel up to date.
 */
(async function main() {
  const CRGA = globalThis.CRGA;
  if (!CRGA) return;
  // An older copy of this script (from before an extension update) may still be running in this
  // world: stop it before starting.
  const swappedIn = typeof window.__crgaDispose === 'function';
  if (swappedIn) {
    try {
      window.__crgaDispose();
    } catch (_) {
      /* ignore */
    }
  }
  // Keep our own references: a later update re-defines the CRGA.* modules.
  const { face, voice, media, skipper, spotter } = CRGA;
  const bodyNet = CRGA.bodyNet;
  const ear = CRGA.ear;
  const BUILD = CRGA.BUILD;
  const isTop = window.top === window;
  const log = (...a) => console.debug('[GenderFilter]', ...a);
  // Troubleshooting: run  localStorage.crgaDebug = 1  in the site's console, reload => per-frame logs.
  let debug = false;
  try {
    debug = !!localStorage.getItem('crgaDebug');
  } catch (_) {
    /* storage blocked */
  }

  // Register our stop handle NOW, before the first await: a newer copy injected while this one
  // is still starting must be able to stop it (otherwise both run and every skip is doubled).
  let disposed = false;
  let cleanup = null;
  const stopThis = () => (cleanup ? cleanup() : (disposed = true));
  window.__crgaDispose = stopThis;
  const alive = () => {
    try {
      return !disposed && !!(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  };

  // An update swapped in while you're talking to someone: a pause, and her protection, carry over.
  let carried = window.__crgaCarry && Date.now() - window.__crgaCarry.at < 30000 ? window.__crgaCarry : null;
  window.__crgaCarry = null;

  let settings = await CRGA.loadSettings();
  let stats = await CRGA.loadStats();
  if (disposed) return; // replaced by a newer copy while loading
  // Off, but not by the popup's switch: a pause from before (older versions kept it until you pressed
  // Resume). It was for one person.
  const oldPause = !settings.enabled && !settings.offAt;
  if (oldPause) {
    settings.enabled = true;
    if (isTop) CRGA.saveSettings({ enabled: true });
  }
  const judge = new CRGA.PartnerJudge(settings);
  const estimator = new CRGA.VoiceGenderEstimator(settings);
  const groups = new CRGA.GroupWatch();

  const state = {
    phase: 'waiting', // waiting | loading | active | cooldown | error
    partnerKey: null,
    skippedKey: null, // key of the stranger(s) we just skipped
    videoRect: null, // where the stranger's video is on the page
    lastInput: { next: -Infinity, other: -Infinity }, // when you last pressed something on the site
    touchedAt: -Infinity, // when you last clicked or typed anything here
    nobodySince: null, // when the last stranger went, while nobody has come after them
    talkedBefore: 0, // for how long you had talked (all together) before they came
    saidOnceAt: -Infinity, // your skip word was heard once in a conversation: waiting for the second time
    askedYou: false, // you were called over because the site needs you (once, until somebody new comes)
    asked: null, // diagnostics: that call, and what you have pressed since { c, at, pressed }
    waited: null, // diagnostics: for so many s nobody was here before they came
    calledAfter: null, // diagnostics: so many s after they came you were called over
    noPicture: false, // connected, but their video hasn't delivered a picture yet
    connectingAt: -Infinity, // when the site was last still connecting them (the Next button switched off, no picture)
    unwatched: false, // the filter was paused: who ended that chat is unknown
    met: false, // ... and you came: silence doesn't count against them any more
    alerted: false, // you were already called over for this stranger ('maybe': gently, not sure about her yet)
    splitSeen: 0, // frames in a row in which one video showed two people's videos put together
    press: null, // the last press on Next, until we know whether it worked
    again: false, // the filter is still trying to skip the stranger it already skipped (and counted)
    cooldownUntil: 0,
    lastSkipAt: -Infinity,
    lookFrom: 0, // no face is judged before this
    lastResult: null,
    remotes: [],
    first: [], // tracks of who was here when this chat started
    leaving: '', // key of the stranger before this one, who was skipped or left: may still be on their way out
    partnerSince: 0, // when the current stranger appeared
    decidedAt: 0, // when the filter was sure (diagnostics)
    lastVoiceAt: -Infinity, // last time we heard them speak (or, once they have, you)
    pause: (carried && carried.pause) || (oldPause && swappedIn ? { key: null } : null), // { key }: paused for this stranger (key null: for the next one)
    error: null,
  };

  // ---------- counters ----------
  // `stats` = all-time totals (shared by all tabs), `session` = since this page was opened.
  const session = { males: 0, females: 0, unclear: 0, groups: 0 };
  const encounters = new CRGA.EncounterTracker();
  let pending = {}; // deltas not yet written to storage
  let statsTimer = null;
  function addStat(kind, delta = 1) {
    pending[kind] = (pending[kind] || 0) + delta;
    stats = { ...stats, [kind]: Math.max(0, (stats[kind] || 0) + delta) };
    clearTimeout(statsTimer);
    statsTimer = setTimeout(flushStats, 300);
  }
  // One write at a time: addStats reads the stored totals, adds, and writes them back, so two
  // overlapping flushes (slow storage on a busy computer) would lose one of the increments.
  let flushChain = Promise.resolve();
  function flushStats() {
    flushChain = flushChain
      .then(async () => {
        if (!alive()) return;
        const deltas = pending;
        pending = {};
        if (Object.keys(deltas).length) stats = { ...(await CRGA.addStats(deltas)) };
      })
      .catch((e) => console.warn('[GenderFilter] could not save the counters', e))
      .then(() => !disposed && render());
    return flushChain;
  }
  /** Apply EncounterTracker changes to the session and all-time counters. */
  const countLog = []; // diagnostics: "new stranger" and counter changes, in order
  function count(changes) {
    if (changes.length) countLog.push(changes.map((c) => `${c.kind}${c.delta > 0 ? '+' : '-'}`).join(' '));
    if (countLog.length > 120) countLog.shift();
    for (const { kind, delta } of changes) {
      session[kind] = Math.max(0, (session[kind] || 0) + delta);
      addStat(kind, delta);
    }
  }

  // ---------- who ended the chat: the filter, you, or them ----------
  const { whoEnded } = CRGA;
  const ends = { filter: 0, you: 0, them: 0 }; // since this page was opened
  const endLog = []; // diagnostics
  /** @param by 'filter' | 'you' (we just pressed Next for that reason) or null: the stranger is gone, find out */
  function chatEnded(by, why = '', short = why) {
    const who = whoEnded(by, state.lastInput, performance.now());
    state.lastInput = { next: -Infinity, other: -Infinity }; // that press is used up: not for the next stranger
    ends[who]++;
    endLog.push(why ? `${who}: ${why}` : who);
    if (endLog.length > 30) endLog.shift();
    const own = who === 'them' && judge.seemedFemale ? String(settings.leftText || '').trim() : '';
    hud.showEnded(who, why, state.videoRect, short, own);
    log('chat ended by', who, why);
    noteChat(who, why);
    // A woman skipped you. (Not if it is only a guess that she is one, or she may be a child; and not when
    // the next one is there already: they would hear it.)
    if (who === 'them' && settings.sayWhenLeft && judge.femaleConfirmed && /^(face|voice)$/.test(judge.femaleBy) && !judge.looksYoung && !state.remotes.length) {
      const voiceName = line.say({ volume: settings.sayVolume, onEnd: (how) => log('line:', how) });
      log('line:', voiceName ? `"${CRGA.LINE}" (${voiceName})` : 'no voice on this computer');
    }
  }
  const line = CRGA.createLine();

  // The last chats, for "Copy diagnostics": who ended each one, why, and what the models said about the
  // face in its last frames. Numbers only, no pictures. Kept in this browser (also after the page
  // is reloaded), so that a wrong skip can still be explained later.
  const CHATS_KEPT = 500;
  const CHATS_SHOWN = 60;
  const OLDER_SHOWN = 80;
  let recentChats = [];
  let chatsTimer = null;
  const recentLoaded = chrome.storage.local.get('recentChats').then(
    (r) => (recentChats = [...(r.recentChats || []), ...recentChats].slice(-CHATS_KEPT)),
    () => {},
  );
  function noteChat(who, why) {
    const n = (x) => (x == null ? '-' : Math.round(x * 100));
    const c = { at: Date.now(), s: Math.round((performance.now() - state.partnerSince) / 100) / 10, who };
    if (why) c.why = why;
    // (where the time went: their first picture came late, or the Next button couldn't be pressed yet)
    const after = (t) => Math.round((t - state.partnerSince) / 100) / 10;
    if (after(judge.firstFrameAt) >= 0.6) c.firstLook = after(judge.firstFrameAt);
    if (who === 'filter' && c.s - after(state.decidedAt) >= 0.2) c.sure = after(state.decidedAt);
    if (judge.femaleConfirmed) c.female = judge.femaleBy; // 'face' | 'voice' | 'you' (pressed Keep)
    if (state.waited >= 1) c.waited = Math.round(state.waited * 10) / 10; // (s, before they came: nobody was here)
    if (state.alerted) c.called = `${state.alerted === true ? 'yes' : state.alerted}${state.calledAfter != null ? `, after ${state.calledAfter} s` : ''}`;
    if (bodyNet && !bodyNet.ready) c.secondModel = 'not loaded';
    // per frame, per face: male % shown (face model / second model), size, how sure it is a face
    if (judge.history.length) c.faces = judge.history.slice(-6).map((h) => h.faces.map((f) => `${n(f.male)} (${n(f.net)}/${n(f.clip)}) ${f.px}px s${n(f.score)}${f.dim ? ' dim' : ''}`).join(' + '));
    if (judge.youngLooks.length) c.young = Math.round(judge.youngScore * 100) / 100; // (from 0.5 on: skipped)
    if (judge.youngScore > -0.75) c.youngLooks = judge.youngLooks.map((y) => Math.round(y * 10) / 10); // (look by look)
    if (judge.someone.length) c.body = judge.someone.map((p) => `${n(p.man)}/${n(p.woman)}/${n(p.none)}`); // (man / woman / nobody, %)
    if (judge.sceneLog.length) c.others = judge.sceneLog.map((s) => `${s.z.toFixed(1)}${s.room == null ? '' : `/${s.room.toFixed(1)}`}${s.open ? '?' : ''}${s.covered ? 'p' : ''}${s.moves ? 'B' : s.behind ? 'b' : ''}${s.face ? '' : 'x'}${s.locked ? '*' : ''}`).join(' '); // (the whole picture: > 0: rather somebody next to them than not / anybody else in the room, also further back. ?: a second face was there that might be a photo. p: one that is a photo, painted over. b: a much smaller face, somebody further back or a small photo, B: that moves by itself. x: no face at all. *: she was protected already)
    const real = judge.lastFaces.filter((f) => f.who && f.who.asked).map((f) => f.who.real.toFixed(1));
    if (real.length) c.real = real.join(' + '); // (a close look at the faces of the last check: > 0: rather a real one than one on a picture)
    if (judge.crowd.length) c.crowd = judge.crowd; // (frames with two or more faces: how many people that made, and why)
    if (judge.pictures.length) c.pictures = judge.pictures; // (taken for a poster, a photo or a painting: male %, size, how sure it is a face)
    if (state.lastVoiceAt > -Infinity) c.talked = `${Math.round((performance.now() - state.lastVoiceAt) / 1000)} s before the end${ear.heardAt > state.partnerSince ? '' : ' (pitch only)'}`;
    if (groups.since != null) c.groupAfterMs = Math.round(performance.now() - groups.since); // since their second video came
    if (judge.voiceVerdict) c.voice = `${judge.voiceVerdict.gender}${hz(judge.voiceVerdict)}${judge.voiceVerdict.z ? `, model ${judge.voiceVerdict.z.toFixed(1)}` : ' (pitch only)'}`;
    else if (ear.voice && ear.voice.heard >= 1) c.voice = `undecided, model ${ear.voice.z.toFixed(1)}, heard ${(ear.voice.heard / 25).toFixed(1)} s${hz({ f0: estimator.medianF0() })}`;
    if (judge.voiceHeld) c.voiceHeld = `male${hz(judge.voiceHeld)}, but looked female (${judge.lookedFemale ? 'face' : 'hair/body'})`;
    remember(c);
  }
  function remember(c) {
    recentChats.push(c);
    if (recentChats.length > CHATS_KEPT) recentChats.shift();
    clearTimeout(chatsTimer);
    chatsTimer = setTimeout(saveChats, 2000);
  }
  const saveChats = () => recentLoaded.then(() => chatsTimer && chrome.storage.local.set({ recentChats })).then(() => (chatsTimer = null)).catch(() => {});
  /** Your own clicks and keys on the site (ours are not "trusted" events, so they don't count). */
  function onYourInput(e) {
    if (!e.isTrusted || disposed) return;
    state.touchedAt = performance.now();
    const path = e.composedPath ? e.composedPath() : [e.target];
    if (state.asked) notePressed(e, path);
    if (path.some((el) => el instanceof Element && el.hasAttribute('data-crga-ui'))) return; // our panel
    if (e.type === 'keydown') {
      // typing a message isn't skipping; Escape can be, also from the chat box
      const typing = path.some((el) => el instanceof Element && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable));
      if (e.repeat || (typing && e.key !== 'Escape') || /^(Shift|Control|Alt|Meta|Tab|CapsLock)$/.test(e.key)) return;
      state.lastInput.other = performance.now();
      return;
    }
    const next = skipper.find();
    if (next && path.includes(next)) state.lastInput.next = performance.now();
    else if (path.some((el) => el instanceof Element && el.matches('button, [role="button"], a, input[type="button"], input[type="submit"]'))) state.lastInput.other = performance.now();
  }
  /** You were called because the site needs you: did it, and for what? (diagnostics; never what you type) */
  function notePressed(e, path) {
    const el = path.find((x) => x instanceof Element && x.matches('button, [role="button"], a, [data-crga-ui]'));
    const what = e.type === 'keydown' ? (e.key.length > 1 ? e.key : 'a key') : !el ? 'the page' : el.hasAttribute('data-crga-ui') ? 'our panel' : nameOf(el).slice(0, 30);
    const { pressed } = state.asked;
    if (pressed.length < 6 && pressed[pressed.length - 1] !== what) pressed.push(what);
  }
  window.addEventListener('pointerdown', onYourInput, true);
  window.addEventListener('keydown', onYourInput, true);

  // ---------- a woman is on screen: call you over ----------
  const alarm = CRGA.createAlert({
    onStop: (why) => {
      spotter.talk(null);
      if (state.alerted && (why === 'you' || why === 'talked')) state.alerted = state.met = true; // you know: no second call
      log('alert stopped:', why);
    },
  });
  // Say anything and it stops. Not at once (someone may be talking in your room just then: one chime
  // and flash always come through), and not for her voice coming out of your loudspeakers.
  const TALK_AFTER_MS = 1200;
  const ECHO_MS = 300;
  let theyTalkedAt = -Infinity; // last time the stranger was talking (during an alert)
  function listenForYou() {
    const since = performance.now();
    spotter.talk(() => {
      const now = performance.now();
      if (now - since < TALK_AFTER_MS) return;
      if (now - theyTalkedAt < ECHO_MS) spotter.notYou();
      else alarm.stop('talked');
    });
  }
  /**
   * The filter can't go on by itself: call you over, once. You may be at another computer, and
   * otherwise only think that no women are online.
   */
  function siteNeedsYou(why, text) {
    if (state.askedYou) return;
    state.askedYou = true;
    log('needs you:', why);
    const c = { at: Date.now(), needsYou: why, next: skipper.describe(), says: siteSays(), buttons: visibleButtons() };
    remember(c);
    state.asked = { c, at: performance.now(), pressed: [] };
    if (alarm.active || settings.alertSite === false || (!settings.alertSound && !settings.alertFlash)) return;
    hud.hideEnded();
    alarm.start({ text, sound: settings.alertSound, flash: settings.alertFlash, gentle: true, site: true });
    listenForYou();
  }
  const SEARCHING_TIMES = 5; // so many times longer when the site says that it is searching
  /** Nobody is here. For so long, and without you having done anything (like pressing Stop), that something is wrong? */
  function checkNobody() {
    const now = performance.now();
    if (state.nobodySince == null || now - state.nobodySince < settings.nobodyMs) return;
    if (state.touchedAt > state.nobodySince - 3000 || state.askedYou) return;
    // (The site is busy finding somebody, there's nothing for you to do. The button says so, "Skip: Searching for a partner", or it only
    // says "Skip" and is switched off: twice in one night the filter called for that, and the next one came by themselves 6 and
    // 42 s later. Late at night, or with a country chosen, that takes minutes)
    const searching = skipper.off() || visibleButtons().some((b) => /^(skip|next)\b.*\b(search|look|find|connect|wait)/i.test(b));
    const patience = settings.nobodyMs * (searching ? SEARCHING_TIMES : 1);
    if (now - state.nobodySince < patience) return;
    const s = Math.round(patience / 1000);
    const long = s === 60 ? 'a minute' : s % 60 ? `${s} s` : `${s / 60} minutes`;
    siteNeedsYou(`nobody for ${s} s`, searching ? `Nobody for ${long}: the site is still searching` : `Nobody for ${long}: does the site need you?`);
  }
  /**
   * Somebody the filter can't decide about (a dark camera with people talking in the background, a face
   * between the two) may be there for a long time without you knowing. Not if you are with them already.
   */
  function checkUndecided() {
    const now = performance.now();
    if (now - state.partnerSince < settings.undecidedMs || judge.locked || judge.decided || state.alerted) return;
    if (state.touchedAt > state.partnerSince || now - spotter.youTalkedAt < 20000) return;
    siteNeedsYou(`undecided for ${Math.round(settings.undecidedMs / 1000)} s`, judge.looksYoung ? 'Looks young: check their age' : "Can't decide about this one: have a look");
  }
  /** @param reason 'female-face' | 'female-voice'; or, a gentle call, 'maybe' (undecided, but probably a woman) | 'maybe-hidden' (the same, without a face) | 'young' (the same, and maybe under age) */
  function callYou(reason) {
    const maybe = /^maybe|^young/.test(reason);
    if (state.alerted === true || (maybe && state.alerted) || groupOnScreen() || !judge.alone()) return; // (a group is about to be skipped, also two women)
    if (!state.alerted) state.calledAfter = Math.round((performance.now() - state.partnerSince) / 100) / 10;
    state.alerted = maybe ? 'maybe' : true;
    if (!settings.alertSound && !settings.alertFlash) return;
    judge.called = true; // (you are on your way: nobody further back in the room ends it now)
    log('alert:', reason);
    hud.hideEnded(); // about the last stranger: not on top of this
    const text = reason === 'young' ? 'Looks young: check their age' : reason === 'maybe-hidden' ? 'Maybe a woman, no face to be seen: have a look' : maybe ? 'Maybe a woman: have a look' : reason === 'female-voice' ? "Woman's voice (camera dark or no face)" : 'Woman on screen';
    alarm.start({ text, sound: settings.alertSound, flash: settings.alertFlash, gentle: maybe });
    listenForYou();
  }

  // ---------- HUD ----------
  document.querySelectorAll('[data-crga-ui]').forEach((el) => el.remove()); // leftovers of an old version
  const hud = CRGA.createHud({
    onToggle: () => togglePause(),
    onSkipNow: () => manualSkip(),
    onKeep: () => manualKeep(),
    onTeachWord: (id) => teachWord(id),
  });
  hud.setVisible(settings.showHud);
  if (isTop) hud.mount();

  const pct = (p) => `${Math.round(p * 100)}%`;
  function buildView() {
    const now = performance.now();
    const rule = {
      male: judge.activeRule().threshold,
      female: settings.femaleThreshold,
      minScore: settings.minDetectionScore,
      lowLightMinScore: settings.lowLightMinDetectionScore,
      minSize: settings.minFaceSize,
    };
    const v = { enabled: filterOn(), stats, session, ends, rule, build: BUILD, words: { skip: wordView('skip'), pause: wordView('pause') } };
    if (!settings.enabled) return { ...v, dot: '', status: `Off. Resume or ${/Mac/.test(navigator.platform) ? '⌥⇧G' : 'Alt+Shift+G'}`, tips: { status: `Off until you turn it on again: Resume, or ${/Mac/.test(navigator.platform) ? '⌥ Option' : 'Alt'}+Shift+G` } };
    if (state.pause) {
      const here = state.pause.key && state.partnerKey;
      return {
        ...v,
        dot: '',
        status: here ? 'Paused for this person' : state.pause.key ? 'Paused until the next one' : 'Paused for the next person',
        tips: { status: here || state.pause.key ? 'Paused. The filter goes on again by itself with the next person.' : 'Paused for the next person, then the filter goes on again by itself.' },
      };
    }
    if (state.phase === 'error') return { ...v, dot: 'err', status: `Error: ${state.error}`, statusKind: 'skip' };
    if (state.phase === 'loading') return { ...v, dot: 'busy', status: 'Loading face model…' };
    if (state.phase === 'waiting') return { ...v, dot: 'on', status: 'Waiting for a video chat…' };
    if (state.phase === 'cooldown') return { ...v, dot: 'busy', status: 'Skipped. Next one coming…', statusKind: 'skip', faces: [] };

    const res = state.lastResult;
    const locked = judge.locked && !judge.decided;
    const faces = res && !locked ? res.faces.filter((f) => CRGA.isSomebody(f, now)) : [];
    const tips = {};
    const faceNote = locked ? 'protected ✓' : res && res.none ? 'no picture yet' : res && res.dark ? 'camera dark' : res && res.faces.some(CRGA.isPicture) ? 'only a picture' : 'no face';
    if (locked) tips.face = 'Protected: her face is not checked any more';
    const seen = state.lastBody;
    let body = null;
    if (!locked && seen && !judge.faceDecides(now) && now - seen.at < 3000) {
      if (seen.man >= seen.woman && seen.man >= seen.none) body = { kind: 'm', text: `body ♂ ${pct(seen.man)}` };
      else if (seen.woman >= seen.none) body = { kind: 'f', text: `body ♀ ${pct(seen.woman)}` };
      else body = { kind: '', text: 'nobody seen' };
      tips.face = `Face: ${faceNote}. Hair, clothes and body: man ${pct(seen.man)}, woman ${pct(seen.woman)}, nobody ${pct(seen.none)}`;
    }
    const left = judge.idleRemaining(now, quietFrom(), state.lastVoiceAt);
    const counting = left != null && canHear();
    const talked = state.lastVoiceAt > -Infinity;

    let voiceText;
    const vs = voice.status();
    if (!settings.voiceEnabled) voiceText = 'off';
    else if (judge.voiceVerdict) voiceText = `${judge.voiceVerdict.gender}${hz(judge.voiceVerdict)}`;
    else if (judge.faceVisible(now) && judge.shouldListenToVoice(now)) {
      voiceText = 'listening, face unclear';
      tips.voice = "Nothing can be told from the face: a voice that is clearly a man's decides";
    } else if (judge.femaleBy === 'face' || judge.faceVisible(now)) voiceText = 'not needed, face seen';
    else if (judge.voiceHeld) {
      voiceText = 'male? Looks female';
      tips.voice = `The voice sounds male${hz(judge.voiceHeld)}, but they look female: listening on`;
    } else if (vs === 'no-audio') voiceText = 'no sound from them';
    else if (vs === 'blocked') {
      voiceText = 'click the page once';
      tips.voice = 'Click anywhere on the page once: Chrome only lets the filter listen after that';
    } else if (estimator.voicedSeconds > 0) voiceText = `${estimator.voicedSeconds.toFixed(1)} s heard, ~${Math.round(estimator.medianF0())} Hz`;
    else voiceText = now - state.lastVoiceAt < 1500 ? 'they are talking…' : !counting ? 'listening…' : talked ? 'stays if either talks' : 'stays if they talk';

    let status;
    let statusKind = '';
    if (groupOnScreen() && !judge.keptByUser) {
      status = `Group of ${Math.max(2, state.remotes.length) + 1}: skipping…`;
      statusKind = 'skip';
    } else {
      switch (judge.summary(now)) {
        case 'kept-by-user':
          status = 'Kept by you ✓';
          tips.status = 'Kept by you: never skipped automatically';
          statusKind = 'keep';
          break;
        case 'female-face':
          status = 'Female: staying ✓';
          tips.status = locked ? 'Female: never skipped automatically' : 'Female: staying, and watching for men';
          statusKind = 'keep';
          break;
        case 'female-voice':
          status = 'Female voice: staying ✓';
          tips.status = locked ? 'Female voice: never skipped automatically' : 'Female voice: staying, and watching for faces';
          statusKind = 'keep';
          break;
        case 'looks-young':
          status = 'Looks young: check age';
          tips.status = 'Looks young: check their age yourself. You are with them, so they are not skipped automatically';
          break;
        case 'checking-face':
          status = judge.looksYoung ? 'Looks young: check age' : judge.leansFemale ? 'Looks female, making sure…' : 'Checking face…';
          if (judge.looksYoung) tips.status = 'Looks young, but not clearly under age: not skipped for it. Check their age yourself: skip, or go on talking';
          break;
        case 'skip':
          status = { young: 'Looks under age: skipping…', 'not-alone': 'Not alone: skipping…', idle: 'Nobody there: skipping…' }[judge.decided.reason] || 'Male: skipping…';
          statusKind = 'skip';
          break;
        default: {
          const bp = judge.bodyProgress();
          if (bp.male > 0) {
            status = `Looks like a man (${bp.male}/${bp.needed})…`;
            tips.status = `No face, but hair, clothes or body look like a man's: ${bp.male} of ${bp.needed} looks`;
            statusKind = 'skip';
          } else if (performance.now() - state.connectingAt < 1000) status = 'Still connecting…';
          else if (counting) {
            const s = Math.ceil(left / 1000);
            status = `No face, ${talked ? 'quiet' : 'silent'}: skip in ${s} s`;
            tips.status = talked ? `No face, quiet now. Skipping in ${s} s unless one of you talks` : `No face, silent. Skipping in ${s} s unless they talk`;
          }
          else status = settings.voiceEnabled ? 'No face. Listening…' : 'No face. Waiting.';
        }
      }
    }
    return { ...v, dot: 'on', faces, faceNote, body, voice: voiceText, status, statusKind, tips };
  }
  const render = () => {
    if (!disposed && hud.mounted) hud.render(buildView());
  };

  // ---------- pause: for one person, then the filter goes on again by itself ----------
  // (Off for good is the switch in the popup: settings.enabled.)
  function filterOn() {
    return settings.enabled && !state.pause;
  }
  /** Is a stranger on screen right now (not one that is being skipped already)? */
  const someoneHere = () => !!state.partnerKey && !state.skippedKey && state.remotes.length > 0 && state.remotes.every((r) => r.track.readyState === 'live');
  const samePeople = (a, b) => a.split('+').some((id) => b.split('+').includes(id));
  /** Has the stranger we know about gone in this very moment? (The checks notice it only when they're done.) */
  const justLeft = (key) => !!key && !samePeople(key, media.findRemoteVideos().map((r) => r.track.id).join('+'));
  function pause(why = '') {
    const here = someoneHere();
    state.pause = { key: here ? state.partnerKey : null };
    if (judge.decided) judge.reset(); // (a skip that was waiting for its turn)
    if (here) state.alerted = true; // you are with them already
    estimator.resetUtterance();
    ear.forget();
    state.lastResult = null;
    groups.reset();
    state.splitSeen = 0;
    alarm.stop('you');
    hud.clearBoxes();
    if (here) hud.showNote('Filter paused for this person', why, state.videoRect);
    hud.flash(here ? 'Paused for this person. The filter goes on again with the next one.' : 'Paused for the next person, then the filter goes on again. (Off for good: the switch in the popup.)', 'info', here ? 3000 : 5000);
    log('paused for', here ? 'this person' : 'the next person', why);
    render();
  }
  function resume(nextPerson) {
    if (!state.pause) return;
    state.pause = null;
    hud.hideNote();
    log('filter on again:', nextPerson ? 'next person' : 'you');
    if (!nextPerson) {
      // the same person: what was known about them still counts, the waiting times start again
      state.partnerSince = performance.now();
      if (state.lastVoiceAt > -Infinity) state.lastVoiceAt = performance.now();
    }
    hud.flash(nextPerson ? 'Next person: the filter is on again' : 'Filter on', 'info', 2000);
    render();
  }
  /** The panel's Pause / Resume button, and the keyboard shortcut. */
  function togglePause() {
    if (!settings.enabled) CRGA.saveSettings({ enabled: true, offAt: 0 });
    else if (state.pause) resume(false);
    else pause();
  }
  /** Called with whoever is on screen now: is the pause over? */
  function checkPause(key) {
    const p = state.pause;
    if (p.key == null) {
      // (pressed while nobody was there; the one just skipped may still be on their way out)
      if (key !== state.skippedKey) p.key = key;
    } else if (samePeople(p.key, key)) p.key = key; // the same chat (also when somebody joins or leaves it)
    else resume(true);
  }
  /** You said your pause word. */
  function wordPause() {
    if (!settings.enabled || settings.wordEnabled === false) return;
    if (!someoneHere()) hud.flash('Heard your pause word, but nobody is here right now', 'info', 2500);
    else if (!state.pause) pause('you said your pause word');
    else hud.showNote('Filter paused for this person', 'already', state.videoRect);
  }

  // ---------- spoken words ----------
  function wordView(id) {
    const st = spotter.status(id);
    // mark: what follows "skip" / "pause" on the panel. text: the same in full, for the tooltip
    if (st === 'teaching') return { mark: ': cancel', kind: 'warn', text: 'teaching…', click: 'cancel' };
    if (st === 'none') return { mark: ': teach', text: 'not set', click: 'teach it' };
    if (settings.wordEnabled === false) return { mark: ': off', text: 'off (switch in the popup)' };
    if (st === 'listening' && id === 'skip' && performance.now() - state.saidOnceAt < ONCE_MS) return { mark: ': again', kind: 'warn', text: 'heard once. Say it once more to skip' };
    if (st === 'listening' && spotter.words[id].twice) return { mark: ' ✓', kind: 'on', text: 'listening. People say this one a lot: with a woman on screen, or once you are talking with someone, say it twice in a row' };
    if (st === 'listening') return { mark: ' ✓', kind: 'on', text: spotter.words[id].echo ? 'listening' : 'listening. Teach it once more: then it is heard much better from further away' };
    if (st === 'blocked') return { mark: ': click page', kind: 'warn', text: 'click anywhere on the page once, then it listens' };
    if (st === 'loading') return { mark: ' …', text: 'starting…' };
    if (st === 'error') return { mark: ': no mic', kind: 'warn', text: 'microphone problem' };
    return { mark: ' ✓', text: 'set' };
  }
  const WORD_MS = 600; // saying a word and hearing it takes longer than that
  const ONCE_MS = 6000; // so long the panel says that it waits for the second time
  /** You said your skip word: skip whoever is there (also someone protected: it's you deciding). */
  function wordSkip() {
    if (!settings.enabled || settings.wordEnabled === false || !state.partnerKey || !state.remotes.length) return;
    const now = performance.now();
    if (now - state.lastSkipAt < 1000) return; // already on the way to the next person
    // it was meant for the one who left by themselves while you were saying it
    if (now - state.partnerSince < WORD_MS || justLeft(state.partnerKey)) return void log('skip word: they had just left');
    manualSkip('you said your skip word');
  }
  async function teachWord(id = 'skip') {
    if (spotter.teaching) {
      spotter.cancelTeach();
      return;
    }
    const esc = (e) => e.key === 'Escape' && spotter.cancelTeach();
    window.addEventListener('keydown', esc, true);
    hud.mount();
    const r = await spotter.teach({
      id,
      say: (text) => {
        hud.showBanner(text);
        render();
      },
    });
    window.removeEventListener('keydown', esc, true);
    if (disposed) return;
    const name = id === 'pause' ? 'Pause word' : 'Skip word';
    if (r.ok) hud.flash(r.tested ? (id === 'pause' ? 'Pause word works ✓ Say it to pause the filter for the person on screen.' : r.twice ? "Skip word works ✓ People say this one a lot in a chat. So with a woman on screen, or once you're talking with someone, say it twice in a row." : 'Skip word works ✓ Say it any time to skip.') : `${name} saved, but I didn't hear the test. Try it in a chat, or teach it again.`, r.tested ? 'keep' : 'warn', r.twice ? 9000 : 6000);
    else if (r.cancelled) hud.flash('Teaching cancelled', 'info', 2000);
    else hud.flash(`${name} not saved: ${r.problem}.`, 'warn', 9000);
    render();
  }
  spotter.onWord = (id) => (id === 'pause' ? wordPause() : wordSkip());
  // (somebody who is, or may be, a woman: something that only sounds like your word must not end it)
  spotter.careful = () => !!state.partnerKey && (judge.locked || judge.femaleConfirmed || judge.lookedFemale || judge.bodyFemale || judge.maybeFemaleVoice);
  // (in a conversation nobody is to be skipped by mistake, and an everyday phrase says nothing if it is said once)
  spotter.chatting = (ago) => !!state.partnerKey && CRGA.word.inChat(spotter.talkedMs(ago) - state.talkedBefore);
  spotter.onOnce = (id) => {
    if (id !== 'skip' || !settings.enabled || settings.wordEnabled === false || !state.remotes.length) return;
    state.saidOnceAt = performance.now();
    hud.flash('Your skip word? Say it again to skip them.', 'info', 3000);
    render();
  };
  spotter.init().then(render, (e) => console.warn('[GenderFilter] spoken words', e));

  // ---------- group chats ----------
  const groupOnScreen = () => settings.skipGroups && (groups.since != null || state.splitSeen > 0);
  /** One video that is two people's videos put together, with a face in each half? */
  function twoInOne(video, res) {
    const faces = CRGA.movingFaces(judge.usableFaces(res.faces));
    if (faces.length < 2 || !video.videoWidth) return false;
    const axis = media.splitScreen(video);
    if (!axis) return false;
    const middle = ((axis === 'x' ? video.videoWidth : video.videoHeight) * res.scale) / 2;
    const at = faces.map((f) => (axis === 'x' ? f.x + f.width / 2 : f.y + f.height / 2));
    return at.some((v) => v < middle) && at.some((v) => v > middle);
  }
  const SPLIT_FRAMES = 3;
  const TOGETHER_INTERVAL_MS = 100;
  const WHO_INTERVAL_MS = 150;
  const framesOf = (v) => (v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : 0);
  const WITH_THEM_MS = 4000; // so long after they came, your talking is for them
  function skipGroup(people) {
    encounters.markSeen();
    judge.decided = { action: 'skip', reason: 'group', people };
    handleDecision(judge.decided);
  }

  // ---------- did the press work? ----------
  // The site may want a second press ("Really?"), or miss one: if the same person is still there,
  // moving, a second later, press again (at most twice).
  const PRESS_CHECK_MS = 1000;
  // A site that always wants two: once two skips in a row took exactly two presses, the second one comes
  // after QUICK_CHECK_MS, if the button then says the same as it did those times. If not (or they are
  // gone), the usual check decides. Every 8th skip looks the slow way again.
  const QUICK_CHECK_MS = 300;
  const wantsTwo = { times: 0, asks: null, skips: 0 };
  const buttonSays = (el) => (el && el.isConnected ? `${el.textContent} ${el.getAttribute('aria-label') || ''}`.trim().slice(0, 60) : '');
  const pressLog = []; // diagnostics
  /** @param asked what the button said when this second press turned out to be needed */
  function pressed(r, by, tries = 1, asked = null) {
    const remote = state.remotes[0];
    const p = { at: performance.now(), by, tries, asked, el: r.el, how: r.how, track: remote && remote.track.id, ids: state.remotes.map((x) => x.track.id), video: remote && remote.video, sig: remote && media.signature(remote.video) };
    state.press = p;
    pressLog.push({ by, how: r.how });
    if (pressLog.length > 20) pressLog.shift();
    p.log = pressLog[pressLog.length - 1];
    if (!p.track) return;
    const frames = () => framesOf(p.video);
    const check = (ms, act) => {
      const first = Math.max(50, ms - 400);
      let before = 0;
      const look = () => {
        if (!alive() || p.done) return;
        // the same video, still moving, and still the same room and person in it?
        const all = media.findRemoteVideos();
        // somebody new is there: it worked, and the old one is only still on the way out
        if (all.some((x) => !p.ids.includes(x.track.id))) return act(false);
        const now = all.find((x) => x.track.id === p.track);
        // (both pictures black: can't tell. You asked for it: press again. The filter looks again anyway.)
        const sig = now && media.signature(now.video);
        const same = p.sig && sig ? CRGA.sameScene(p.sig, sig) : false;
        act(!!now && !now.track.muted && frames() > before && (same === true || (same === null && by !== 'filter')));
      };
      // (the second timer starts when the first is done: both late on a busy page, there would be no time between them)
      setTimeout(() => {
        before = frames();
        setTimeout(look, ms - first);
      }, first);
    };
    const again = (asks) => {
      p.done = true;
      const r2 = skipper.skip(settings, p.el);
      log('still there: pressed again', r2.how);
      if (!r2.ok) return;
      if (by !== 'you') hud.markPress(r2.el, r2.rect, 'Pressed Next again: still there');
      state.lastSkipAt = performance.now();
      state.cooldownUntil = state.lastSkipAt + settings.postSkipCooldownMs;
      pressed(r2, by, tries + 1, asks);
    };
    if (tries === 1 && wantsTwo.times >= 2 && ++wantsTwo.skips % 8 !== 0) {
      check(QUICK_CHECK_MS, (there) => {
        const says = buttonSays(p.el);
        p.log.after300ms = !there ? 'gone' : says !== wantsTwo.asks ? `button says "${says}"` : 'still there';
        if (p.log.after300ms !== 'still there' || state.press !== p || !filterOn()) return;
        again(wantsTwo.asks);
      });
    }
    check(PRESS_CHECK_MS, (there) => {
      p.log.after1s = there ? 'still there' : 'gone';
      if (!there) {
        // (noted even if the next person has been skipped meanwhile: that can take less than a second)
        wantsTwo.times = tries === 2 ? (asked === wantsTwo.asks ? wantsTwo.times + 1 : 1) : 0;
        wantsTwo.asks = asked;
      }
      if (!there || state.press !== p || !filterOn()) return;
      p.log.buttons = visibleButtons().slice(0, 25);
      if (tries >= 3) {
        hud.flash(`Pressed Next ${tries} times, but they are still there. Is it the right button? Popup → "Show".`, 'warn', 6000);
        if (by !== 'you') siteNeedsYou('Next has no effect', 'Next has no effect: have a look');
        return;
      }
      again(buttonSays(p.el));
    });
  }

  // ---------- decisions ----------
  /** Is the stranger's audio being analysed (or do they have none)? Otherwise silence proves nothing. */
  function canHear() {
    const vs = voice.status();
    return vs === 'ok' || vs === 'no-audio';
  }

  /**
   * From when on silence counts against somebody: from when they came, or, if the speech model that listens for them took long
   * to get ready (the first time it has to be loaded), from when it began. A woman talking over noise was skipped as
   * "nobody there" in a test, because nobody had listened yet.
   */
  const LATE_MS = 1000;
  const LATEST_MS = 5000;
  function quietFrom() {
    const from = Math.max(state.partnerSince, state.connectingAt);
    if (state.met) return performance.now(); // (you are with them)
    if (!settings.voiceEnabled || ear.error || voice.status() !== 'ok') return from;
    const late = (ear.starting() ? performance.now() : ear.since) - from;
    return late > LATE_MS ? from + Math.min(late, LATEST_MS) : from;
  }

  function newPartner(key) {
    line.stop(); // (they must not hear it)
    // someone joining or leaving a group chat: still the same chat, not a new stranger
    const before = String(state.partnerKey || '').split('+');
    const ids = key.split('+');
    const stillHere = ids.some((id) => state.first.includes(id));
    // another video beside theirs for only a moment, and now nobody from the start of this chat is left:
    // that was the switch to the next stranger, not somebody leaving a group
    const aSwitch = !stillHere && groups.since != null && performance.now() - groups.since < settings.groupConfirmMs;
    const sameChat = !state.skippedKey && !!state.partnerKey && ids.some((id) => before.includes(id)) && !aSwitch;
    // you kept her, or she was confirmed, and somebody else's video came or went: that stays so
    const lock = sameChat && judge.locked && stillHere ? { by: judge.femaleBy, kept: judge.keptByUser } : null;
    const called = sameChat && stillHere && judge.called; // (the same for the call you got for her)
    if (!sameChat) state.first = ids;
    // the previous stranger left by themselves (or you pressed Next): a light still on from the
    // skip before that must not look like the filter skipped them too
    if (!state.skippedKey) {
      hud.clearMark();
      if (state.partnerKey && !state.unwatched && !sameChat) chatEnded(null);
    }
    if (!sameChat) {
      alarm.stop('gone');
      state.alerted = state.met = false;
      state.askedYou = false;
      state.calledAfter = null;
      const now = performance.now();
      state.waited = state.nobodySince == null ? null : (now - state.nobodySince) / 1000;
      if (state.asked) Object.assign(state.asked.c, { nextAfterS: Math.round((now - state.asked.at) / 1000), youPressed: state.asked.pressed }); // (nothing pressed: it went on by itself)
      state.asked = null;
    }
    if (!sameChat) state.leaving = state.partnerKey || '';
    if (!sameChat) Object.assign(state, { talkedBefore: spotter.youTalkedMs, saidOnceAt: -Infinity });
    state.nobodySince = null;
    state.unwatched = false;
    state.splitSeen = 0;
    state.noPicture = false;
    state.noNextSince = null;
    state.again = false;
    state.partnerKey = key;
    state.partnerSince = performance.now();
    if (!sameChat) state.lookFrom = state.partnerSince + FIRST_LOOK_MS;
    if (!sameChat) face.forget();
    state.lastVoiceAt = -Infinity;
    state.skippedKey = null;
    judge.reset();
    forgetVoice();
    if (lock) judge.restoreLock(lock);
    judge.called = called;
    if (carried && carried.key === key) {
      if (carried.lock) {
        judge.restoreLock(carried.lock);
        state.alerted = true;
      }
      // (you are with them, or were called over: somebody who shows up further back doesn't end that, also right after an update)
      if (carried.withYou) judge.meet(false);
      judge.called = !!carried.called;
    }
    carried = null;
    state.lastResult = null;
    state.lastBody = null;
    lastBodyAt = -Infinity;
    hud.clearBoxes();
    if (sameChat) encounters.rename(key);
    else count(encounters.start(key));
    countLog.push(`${sameChat ? 'joined/left' : 'new'}:${String(key).slice(-6)}`);
    // a new stranger arrived: end the post-skip cooldown almost immediately
    state.cooldownUntil = Math.min(state.cooldownUntil, performance.now() + 250);
    log('new partner', key);
  }

  function handleDecision(d) {
    if (!d) return;
    if (d.action === 'keep') {
      count(encounters.classify('female'));
      // (the green strip on top says it; here only what your press has done)
      if (d.reason === 'user') hud.flash('Kept: this person won\'t be skipped automatically', 'keep', 2500);
      else callYou(d.reason);
      log('keep', d.reason);
      return;
    }
    if (d.action === 'skip') {
      state.decidedAt = performance.now();
      // a man in a group chat: a group chat (he is often recognised before the group rule's time is up)
      if (/^male-/.test(d.reason) && groupOnScreen()) Object.assign(d, { reason: 'group', people: Math.max(2, state.remotes.length) + 1 });
      // counted even if the click fails; an idle skip stays "unclear"
      if (d.reason !== 'idle') count(encounters.classify(d.reason === 'group' || d.reason === 'not-alone' ? 'group' : 'male'));
      doSkip(d);
    }
  }

  const MIN_SKIP_GAP_MS = 600; // give the site a moment between two Next clicks
  const BUSY_MS = 8000; // so long the Next button may be switched off before you are called
  function doSkip(d, key = state.partnerKey) {
    const now = performance.now();
    const wait = state.lastSkipAt + MIN_SKIP_GAP_MS - now;
    if (wait > 0) {
      // Too soon after the previous click: retry shortly, but only if it's still the same stranger
      // and the decision still stands.
      setTimeout(() => {
        if (alive() && state.partnerKey === key && judge.decided === d && filterOn()) doSkip(d, key);
      }, wait + 20);
      return;
    }
    if (justLeft(key)) {
      // They left by themselves (or you pressed Next) while they were being looked at: pressing now
      // would skip whoever comes next. (1 of 250 strangers in the soak test.)
      log('gone before the press');
      judge.decided = null; // (if they are back after all, they are judged as before)
      return;
    }
    const r = skipper.skip(settings);
    if (!r.ok) state.nextOff = { at: Date.now(), why: r.how, ...skipper.describe() }; // (diagnostics)
    if (r.ok) state.noNextSince = null;
    if (!r.ok && d.reason === 'idle' && (r.busy || now - (state.noNextSince ??= now) < BUSY_MS)) {
      // Still connecting: nobody can have been silent yet. (And pressing as soon as it's possible would skip them unseen, in
      // the very moment in which they appear)
      judge.decided = null;
      if (r.busy) state.connectingAt = now;
      return;
    }
    if (!r.ok && now - (d.at ??= now) < BUSY_MS) {
      // (called "Skip: Connecting" on the real site, or not to be found while it moves: a moment later it can be pressed)
      setTimeout(() => alive() && state.partnerKey === key && judge.decided === d && filterOn() && doSkip(d, key), 150);
      return;
    }
    state.lastSkipAt = now;
    const why =
      d.reason === 'group'
        ? `group chat (${d.people} people)`
        : d.reason === 'not-alone'
          ? d.room
            ? 'not alone (somebody else is in the room)'
            : d.hidden
            ? 'not alone (somebody is next to them)'
            : `not alone (${d.people} people in their video)`
        : d.reason === 'young'
          ? 'looks under age'
        : d.reason === 'idle'
          ? `no face and silent for ${d.seconds} s`
          : d.reason === 'male-voice'
            ? `male voice${hz(d)}${d.looks ? ', looks like a man too' : ''}`
            : d.reason === 'male-body'
              ? `face hidden, hair/body looks male (${pct(d.confidence)})`
              : `male face (${pct(d.confidence)})`;
    const short = { group: `group of ${d.people}`, 'not-alone': d.hidden ? 'not alone' : `not alone (${d.people})`, idle: `silent for ${d.seconds} s`, 'male-body': `male body (${pct(d.confidence)})` }[d.reason] || why;
    log('skip', JSON.stringify({ reason: d.reason, confidence: d.confidence, f0: d.f0, people: d.people }), r.how);
    if (r.ok) {
      if (!alarm.forSite) alarm.stop('gone');
      pressed(r, 'filter');
      if (!state.again) addStat({ group: 'skippedGroup', 'not-alone': 'skippedGroup', idle: 'skippedIdle', 'male-voice': 'skippedVoice', 'male-body': 'skippedBody', young: 'skippedYoung' }[d.reason] || 'skippedFace');
      // only here, never for a manual skip: lit up = the filter did it; not lit = you or they did
      hud.markPress(r.el, r.rect, `Auto-skipped: ${why}`);
      if (!state.again) chatEnded('filter', why, short);
      state.skippedKey = state.partnerKey;
    } else {
      hud.flash(`Wanted to skip (${why}) but no Next button found. Open the extension popup → "Teach Next button".`, 'warn', 5000);
      if (r.busy) siteNeedsYou('Next switched off', "Next can't be pressed: have a look");
      else siteNeedsYou('no Next button', "Can't find the Next button: have a look");
    }
    state.phase = 'cooldown';
    state.cooldownUntil = now + settings.postSkipCooldownMs;
    groups.reset();
    state.splitSeen = 0;
    judge.reset();
    forgetVoice();
    state.lastResult = null;
    hud.clearBoxes();
    render();
  }

  /** Keep button / Alt+Shift+K: never auto-skip the current stranger. */
  function manualKeep() {
    // only while the current stranger is still there (not in the gap between two strangers)
    if (!state.partnerKey || !state.remotes.length || state.remotes.some((r) => r.track.readyState !== 'live')) {
      hud.flash('Nobody to keep right now', 'info', 1500);
      return { ok: false };
    }
    const d = judge.keepByUser();
    if (d) handleDecision(d);
    else hud.flash('Too late: already skipping', 'warn', 1500);
    render();
    return { ok: !!d };
  }

  /** For the diagnostics: how long after the press they were gone, and the next person was there. */
  function notePressTime(what) {
    const p = state.press;
    if (p && p.log && p.log[what] == null && performance.now() - p.at < 30000) p.log[what] = Math.round(performance.now() - p.at);
  }
  /** @param why set when you asked for it by voice (then the Next button lights up, as an answer) */
  function manualSkip(why, since = performance.now()) {
    hud.clearMark(); // this one is yours, not the filter's
    const r = skipper.skip(settings);
    if (r.busy && performance.now() - since < 3000) {
      const key = state.partnerKey;
      setTimeout(() => alive() && key && state.partnerKey === key && !state.skippedKey && manualSkip(why, since), 100);
      return { ok: true, how: 'waiting until the Next button can be pressed' };
    }
    if (r.ok && why) hud.markPress(r.el, r.rect, `Skipped: ${why}`);
    if (!r.ok) hud.flash(r.busy ? "The site is still connecting: Next can't be pressed yet" : 'No Next button found. Use "Teach Next button" in the popup.', 'warn');
    if (r.ok) {
      state.pause = null; // it was for this person
      hud.hideNote();
      alarm.stop('you');
      pressed(r, why ? 'word' : 'you');
      if (state.partnerKey && !state.skippedKey) chatEnded('you', why ? 'skip word' : '');
      state.skippedKey = state.partnerKey;
      state.lastSkipAt = performance.now();
      state.cooldownUntil = state.lastSkipAt + settings.postSkipCooldownMs;
      groups.reset();
      state.splitSeen = 0;
      judge.reset();
      forgetVoice();
      state.lastResult = null;
      hud.clearBoxes();
    }
    return { ok: r.ok, how: r.how }; // sent to the popup: no page elements
  }

  // ---------- face loop ----------
  // A video that has stalled (poor connection; often just after the start) shows the same picture again
  // and again. The rules count checks ("2 of 3 say male") and take each for a new look at the person:
  // an unchanged picture counts again only after STILL_MS.
  const STILL_MS = 1000;
  const lastPicture = {}; // what was checked last, per kind of check: { key, sig, at }
  function samePictureAgain(check, video, key, stillMs = STILL_MS) {
    const sig = media.signature(video);
    const last = lastPicture[check];
    const now = performance.now();
    if (sig && last && last.key === key && now - last.at < stillMs && last.sig.every((v, i) => v === sig[i])) return true;
    lastPicture[check] = sig && { key, sig, at: now };
    return false;
  }
  // the first pictures of a new connection are poor: wait for a few, but not for long
  const FIRST_LOOK_MS = 250;
  const FIRST_LOOK_PICTURES = 4;
  const FIRST_LOOK_LATEST_MS = 500; // (after that)
  const NO_PICTURE_MS = 3000; // a video usually starts within a second or two
  let errorsInARow = 0;
  let modelLoads = 0;
  let faceLoading = null;
  let preloadFailed = false; // (then it's tried again, and reported, when somebody is there)
  /** Loads the face models (once at a time), then the body model in the background. */
  function loadFace() {
    faceLoading ||= face
      .load(settings.detector, settings.genderModel)
      .then(() => {
        // ("ready" once per copy of the extension: the E2E test counts it to catch double copies)
        started.faceModelsAt ??= performance.now();
        log(modelLoads++ ? 'face model reloaded, backend:' : 'face model ready, backend:', face.backend, '· gender model:', face.usingModel, '· detector:', face.detectorUsed);
        setTimeout(() => !disposed && bodyModelReady(), 300);
      })
      .finally(() => (faceLoading = null));
    return faceLoading;
  }
  /** Free all models (GPU memory) so they load again on the next frame. */
  function resetModels(dropBody) {
    state.lastBody = null;
    try {
      if (bodyNet) bodyNet.dispose();
      face.dispose();
    } catch (_) {
      /* ignore */
    }
    if (dropBody) bodyDisabled = true;
    else {
      bodyAttempts = 0;
      bodyRetryAt = 0;
    }
  }
  async function faceTick() {
    if (!alive()) return dispose();
    let delay = settings.analysisIntervalMs;
    let failed = false;
    try {
      if (!settings.enabled) {
        spotter.want(null);
        voice.detach();
        hud.clearBoxes();
        if (!state.unwatched) alarm.stop('gone'); // (once: the popup's Test button works while paused)
        state.unwatched = true;
        state.pause = null;
        state.nobodySince = null;
        delay = 500;
        return;
      }
      const remotes = media.findRemoteVideos();
      state.remotes = remotes;
      noteLayout();
      const key = remotes.map((r) => r.track.id).sort().join('+');
      if (state.pause && key) checkPause(key);
      if (!remotes.length) {
        if (state.partnerKey) log('partner video gone');
        if (state.partnerKey) notePressTime('goneMs');
        if (state.partnerKey && !state.skippedKey) {
          hud.clearMark(); // they left by themselves (or you pressed Next)
          if (!state.unwatched) chatEnded(null);
        }
        state.unwatched = false;
        if (state.partnerKey) {
          alarm.stop('gone'); // (once: the Test button works with nobody there)
          state.nobodySince = performance.now();
        }
        checkNobody();
        count(encounters.end());
        state.partnerKey = null;
        groups.reset();
        state.phase = 'waiting';
        spotter.want(settings.wordEnabled === false ? null : false);
        voice.detach();
        hud.clearBoxes();
        delay = media.state.localIds.size ? 150 : 600; // (somebody may come any moment)
        // your camera is on: somebody is about to come. Be ready by then.
        if (media.state.localIds.size && !modelLoads && !faceLoading && !preloadFailed) loadFace().catch((e) => ((preloadFailed = true), log('loading ahead failed:', String((e && e.message) || e))));
        return;
      }
      hud.mount();
      state.videoRect = remotes[0].video.getBoundingClientRect();
      spotter.want(settings.wordEnabled === false ? null : true);

      if (face.ready && face.gpuLost()) {
        // laptop woke from sleep / graphics switched: all models are gone with the old context
        console.warn('[GenderFilter] graphics context lost: reloading the models');
        resetModels(false);
      }
      if (!face.matches(settings.detector, settings.genderModel)) {
        state.phase = 'loading';
        render();
        while (!face.matches(settings.detector, settings.genderModel) && !disposed) await loadFace();
      }

      if (key !== state.partnerKey) {
        if (state.partnerKey) notePressTime('goneMs');
        notePressTime('nextMs');
        newPartner(key);
      }
      if (state.pause) {
        // nothing is looked at or listened to, except for your spoken words
        voice.detach();
        hud.clearBoxes();
        state.phase = 'active';
        delay = 300;
        return;
      }
      voice.attach(settings.voiceEnabled ? remotes.map((r) => media.findRemoteAudioTrack(r)).filter(Boolean) : []);

      // ---- group chat: 2+ strangers on screen ---- (also while the pictures of the new ones settle)
      if (settings.skipGroups && remotes.length >= 2 && state.skippedKey !== key) {
        const t = performance.now();
        if (groups.since == null) log('group chat detected:', remotes.length, 'strangers');
        // (nobody is hurried away from a confirmed woman, or right after you clicked something, like Next)
        const slow = judge.locked || t - state.touchedAt < 3000;
        const videos = remotes.map((r) => ({ id: r.track.id, frames: framesOf(r.video), leaving: slow || state.leaving.split('+').includes(r.track.id) }));
        if (groups.look(videos, t, settings.groupConfirmMs) && !judge.decided && !judge.keptByUser) {
          state.phase = 'active';
          skipGroup(remotes.length + 1);
          return;
        }
        if (groups.waiting(t) && !judge.locked && !judge.decided) {
          state.phase = 'active';
          delay = 100; // (their faces don't matter: this is decided in a moment)
          return;
        }
      } else groups.reset();

      if (performance.now() < state.cooldownUntil) {
        state.phase = 'cooldown';
        delay = 100;
        return;
      }
      if (state.skippedKey === key) {
        // The same video track after our skip. Same person and room: the press didn't work, try
        // again (without counting them twice). Otherwise the site reuses the track for a new stranger.
        state.skippedKey = null;
        state.partnerSince = performance.now();
        state.lastVoiceAt = -Infinity;
        const was = state.press && state.press.sig;
        const is = media.signature(remotes[0].video);
        state.again = !!was && !!is && CRGA.sameScene(was, is) === true;
        if (state.again) log('skipped, but still there');
        else {
          state.alerted = state.met = false;
          state.waited = state.calledAfter = null;
          face.forget();
          state.talkedBefore = spotter.youTalkedMs;
          count(encounters.end());
          count(encounters.start(key));
        }
      }
      state.phase = 'active';
      judge.ageCheck = canTellAge();
      judge.sceneCheck = bodyModelReady() && !!bodyNet.scene;
      // (not in the first seconds: what you say then is hardly for them, and a child must not stay because you are on the phone)
      const talking = performance.now() - state.partnerSince > WITH_THEM_MS && CRGA.word.inChat(spotter.youTalkedMs - state.talkedBefore);
      if (state.met || talking) judge.meet(talking);
      checkUndecided();
      const early = performance.now() - state.lookFrom;
      if (!judge.locked && (early < 0 || (early < FIRST_LOOK_LATEST_MS && framesOf(remotes[0].video) < FIRST_LOOK_PICTURES))) {
        delay = 80;
        return;
      }

      // ---- protected (confirmed female, or you pressed Keep): nothing left to decide ----
      // No boxes over her face, and no face analysis (saves GPU / battery). Group chats and a
      // new stranger are still noticed above.
      if (judge.locked) {
        hud.clearBoxes();
        delay = 400;
        // somebody joined later, in the same video? (a friend next to her, or a second video put
        // into hers; the faces are looked at about twice a second, while you talk to her. Somebody
        // further back in her room doesn't count any more now)
        const video = remotes[0].video;
        const split = settings.skipGroups && remotes.length === 1 && media.splitScreen(video);
        if (!judge.keptByUser && remotes.length === 1 && (split || settings.onlyAlone !== false || judge.ageOpen) && video.videoWidth) {
          delay = 500;
          // (her gender is settled: only how many people there are matters now, and her age if she was
          // protected without her face, or before the second model was there)
          face.tiebreak = judge.ageOpen && bodyModelReady() ? bodyNet : null;
          const res = await face.analyze(video);
          if (state.partnerKey !== key || !filterOn() || !alive() || judge.decided) return;
          if (res) for (const f of res.faces) f.video = 0;
          state.splitSeen = split && res && twoInOne(video, res) ? state.splitSeen + 1 : 0;
          if (state.splitSeen >= SPLIT_FRAMES) return skipGroup(3);
          if (res && !res.dark) handleDecision(judge.addFaceFrame(res.faces, performance.now()));
          if (judge.decided) return;
          // another face: a friend who has joined her, or a poster that seems to move? The whole picture has a say in that
          if (res && !res.dark && judge.sceneWanted(performance.now())) {
            const s = await sceneLook(video, res);
            if (state.partnerKey !== key || !filterOn() || !alive() || judge.decided || face.gpuLost()) return;
            if (s) handleDecision(judge.addScene(s.several, performance.now(), othersIn(res)));
          }
        } else state.splitSeen = 0;
        // (called over a little later: while a second person was on screen it looked like a group)
        if (state.alerted !== true && !judge.keptByUser && judge.femaleBy !== 'talk' && !judge.decided) callYou(judge.femaleBy === 'voice' ? 'female-voice' : 'female-face');
        return;
      }

      // ---- faces: analyse every stranger's video (up to 3) ----
      const analysed = [];
      let extra = 0; // ms for the looks beyond the face check: they are made in the pause between two checks
      // unsure faces get a second opinion from CLIP (head + shoulders), once it's loaded. Not while
      // several people are in the video: they are skipped whoever they are (onlyAlone), and with
      // 3-5 faces the second looks made each check up to twice as slow.
      const crowd = settings.onlyAlone !== false && !judge.keptByUser && judge.people.length > 0 && judge.people[judge.people.length - 1] >= 2;
      face.tiebreak = bodyModelReady() && !crowd ? bodyNet : null;
      face.ageOnly = settings.faceTiebreak === false;
      face.mainOnly = settings.onlyAlone !== false && !!bodyNet && !!bodyNet.scene;
      // (with nobody's face in it, a still picture is a dark or empty room: nothing to wait for)
      if (remotes.length === 1 && remotes[0].video.videoWidth && samePictureAgain('face', remotes[0].video, key) && state.lastResult && state.lastResult.faces.length) {
        delay = 70;
        return;
      }
      // (not the one before them, who is still on the way out: his face would get her skipped)
      const gone = (r) => remotes.length > 1 && (state.leaving.split('+').includes(r.track.id) || groups.still(r.track.id, performance.now()));
      const here = remotes.filter((r) => !gone(r));
      for (const r of (here.length ? here : remotes).slice(0, 3)) {
        if (r.video.readyState < 2 || !r.video.videoWidth) continue;
        const res = await face.analyze(r.video);
        const from = performance.now();
        if (res) await askAboutFaces(r.video, res);
        extra += performance.now() - from;
        if (res) analysed.push({ video: r.video, res });
      }
      if (face.ready && face.gpuLost()) {
        delay = 0; // (lost during this check: what came out means nothing. The next one loads the models again)
        return;
      }
      if (!analysed.length) {
        delay = 150;
        // Connected, but no picture arrives: the same as a dark camera. Listen to them, and nobody
        // there if they say nothing either.
        const t = performance.now();
        if (remotes.some((r) => r.video.videoWidth) || t - state.partnerSince < NO_PICTURE_MS) return;
        delay = 400;
        state.noPicture = true;
        state.lastResult = { dark: true, none: true, lowLight: false, brightness: null, faces: [], ms: 0 };
        if (skipper.off()) {
          state.connectingAt = t;
          return;
        }
        judge.addFaceFrame([], t, 0);
        handleDecision(judge.checkIdle(t, quietFrom(), state.lastVoiceAt, canHear()));
        return;
      }
      if (state.noPicture) {
        state.noPicture = false;
        judge.firstFrameAt = performance.now(); // (the time without a picture doesn't count against them)
      }
      if (state.partnerKey !== key || performance.now() < state.cooldownUntil || !filterOn() || !alive()) return;
      const merged = {
        dark: analysed.every((a) => a.res.dark),
        lowLight: analysed.some((a) => a.res.lowLight),
        brightness: analysed[0].res.brightness,
        faces: analysed.flatMap((a, video) => a.res.faces.map((f) => Object.assign(f, { video }))),
        ms: analysed.reduce((s, a) => s + a.res.ms, 0),
      };
      state.lastResult = merged;
      encounters.markSeen();
      if (debug) {
        const f = merged.faces.map(
          (x) => `${x.gender[0]}${Math.round(x.prob * 100)}${x.pClip != null ? ` (face ${Math.round(x.pNet * 100)}%m, clip ${Math.round(x.pClip * 100)}%m)` : ''}${x.young != null ? ` young ${x.young.toFixed(1)}` : ''} s${Math.round(x.score * 100)} ${Math.round(x.width)}px`,
        );
        log('frame', merged.dark ? 'dark' : f.join(' | ') || 'no face', `${Math.round(merged.ms)}ms`, `${analysed.length} video(s)`, `light ${merged.brightness}${merged.lowLight ? ' (boosted)' : ''}`);
      }
      // two strangers in one video (side by side, or one above the other)
      // (one of them holds still for a moment: a step back, not from the start again. A poster never gets anywhere)
      state.splitSeen = settings.skipGroups && remotes.length === 1 && analysed.length === 1 ? (twoInOne(analysed[0].video, analysed[0].res) ? state.splitSeen + 1 : Math.max(0, state.splitSeen - 1)) : 0;
      if (state.splitSeen >= SPLIT_FRAMES && !judge.decided) {
        skipGroup(3);
        return;
      }
      const t = performance.now();
      const d = judge.addFaceFrame(merged.faces, t);
      const [people, maybePeople] = [judge.people.at(-1), judge.maybePeople.at(-1)];
      // somebody or a picture on the wall? The next look will tell, or the one after it
      if (judge.waiting(t)) delay = Math.min(delay, WHO_INTERVAL_MS);
      // two people together: the next looks come sooner (as many as before are needed)
      if (state.splitSeen > 0 || (settings.onlyAlone !== false && maybePeople >= 2 && (people >= 2 || !judge.alone()))) delay = Math.min(delay, TOGETHER_INTERVAL_MS);
      if (settings.showBoxes) hud.drawBoxes(analysed, buildView().rule);
      else hud.clearBoxes();
      handleDecision(d);
      if (!d && merged.faces.length && judge.maybeFemale) callYou(judge.looksYoung ? 'young' : 'maybe');
      // somebody else in the room who has no face to count (turned away, half out of the picture, further back), or may be a photo on
      // the wall? Two friends who both hide their faces?
      const lookAround = async () => {
        if (remotes.length !== 1 || analysed.length !== 1 || !judge.sceneWanted(t)) return;
        const { video, res } = analysed[0];
        const from = performance.now();
        const others = othersIn(res);
        const s = await sceneLook(video, res);
        extra += performance.now() - from;
        if (!s || face.gpuLost() || state.partnerKey !== key || judge.decided || !filterOn() || !alive()) return;
        handleDecision(judge.addScene(s.several, performance.now(), { ...others, room: s.room }));
        if (judge.several() > 0 || (judge.roomCounts && judge.room() > 0)) delay = Math.min(delay, WHO_INTERVAL_MS); // (maybe: the next look will tell more)
      };
      if (!d && !merged.dark) await lookAround();
      // no face visible: does the body / clothing look male? (CLIP, a few times a second)
      if (!d && !judge.decided && !judge.locked && !judge.faceDecides(t) && !merged.dark) {
        const p = await bodyCheck(analysed[0].video, analysed[0].res);
        if (p && !face.gpuLost() && state.partnerKey === key && !judge.decided && filterOn() && alive()) handleDecision(judge.addBodyFrame(p, performance.now()));
        // (not at once: her face or voice may still show up)
        if (!judge.decided && !judge.locked && judge.maybeWoman && performance.now() - state.partnerSince > HIDDEN_CALL_MS) callYou('maybe-hidden');
      }
      // nothing on camera and nothing heard for 5 s (12 s once they have talked) => skip
      if (!d && !judge.decided && filterOn()) handleDecision(judge.checkIdle(performance.now(), quietFrom(), state.lastVoiceAt, canHear()));
      delay = Math.max(Math.min(delay, 40), delay - extra);
      // camera dark: no need to burn CPU at full rate
      if (merged.dark) delay = Math.max(delay, 400);
    } catch (e) {
      if (disposed) return; // (an update threw the models away in the middle of this check)
      console.warn('[GenderFilter]', e);
      failed = true;
      errorsInARow++;
      if (errorsInARow >= 8 && face.ready) {
        // The GPU keeps failing (e.g. WebGL context lost, out of memory): free the big body model
        // and reload the face models from scratch.
        console.warn('[GenderFilter] repeated errors: reloading the models');
        errorsInARow = 0;
        resetModels(true);
      }
      if (!face.ready) {
        // the model failed to load: show it in the panel and retry later
        state.phase = 'error';
        state.error = (e && e.message) || String(e);
        delay = 5000;
      } else {
        delay = 1000; // a single bad frame: just try again
      }
    } finally {
      if (!failed) errorsInARow = 0; // only failures IN A ROW count
      if (!disposed) {
        render();
        tickTimer = setTimeout(nextTick, delay);
      }
    }
  }
  let tickTimer = null; // (null while a check is going on)
  const nextTick = () => {
    tickTimer = null;
    faceTick();
  };
  /** Somebody's video has just arrived: don't wait for the next check (up to 0.5 s after a confirmed woman). */
  media.state.onRemote = () => {
    if (tickTimer == null || disposed || state.phase === 'error') return;
    clearTimeout(tickTimer);
    tickTimer = setTimeout(nextTick, 40);
  };

  // ---------- the start (diagnostics): did the page stand still while everything was loaded? ----------
  const START_MS = 60000;
  const started = { loadedAt: performance.now(), faceModelsAt: null, bodyModelAt: null, stoodStill: [] };
  if (isTop && !swappedIn) {
    let last = performance.now();
    const beat = () => {
      const now = performance.now();
      const away = performance.getEntriesByType('visibility-state').some((e) => e.startTime > last); // (hidden meanwhile: nothing is drawn then)
      if (now - last > 250 && !away && started.stoodStill.length < 25) started.stoodStill.push(`${(last / 1000).toFixed(1)} s: ${Math.round(now - last)} ms`);
      last = now;
      if (!disposed && now - started.loadedAt < START_MS) requestAnimationFrame(beat);
    };
    requestAnimationFrame(beat);
  }

  // ---------- body check (CLIP image model, only while no face is visible) ----------
  const BODY_INTERVAL_MS = 500;
  const HIDDEN_CALL_MS = 3500;
  let lastBodyAt = -Infinity;
  let bodyRetryAt = 0;
  let bodyAttempts = 0;
  let bodyDisabled = false; // dropped after repeated GPU trouble (frees ~350 MB)
  /** The last model, for strangers without a face (one after the other: the page stays smooth). */
  const listenSoon = () => setTimeout(() => !disposed && settings.voiceEnabled && ear.prepare().catch((e) => log('speech model:', String(e))), 500);
  /** Loads the body model in the background (the first time it's wanted); null until ready. */
  function bodyModelReady() {
    if (!bodyNet || bodyDisabled || !bodyNet.usable()) return false;
    if (bodyNet.ready) return true;
    if (performance.now() >= bodyRetryAt && bodyAttempts < 2) {
      bodyAttempts++;
      bodyRetryAt = performance.now() + 60000; // a second try a minute later, then give up
      bodyNet.load().then(
        () => {
          started.bodyModelAt ??= performance.now();
          log('body model ready');
          listenSoon();
        },
        (e) => {
          console.warn('[GenderFilter] body model failed to load', e);
          listenSoon();
        },
      );
    }
    return false;
  }
  /** Can the second model tell whether somebody looks under age, now or as soon as it's loaded? (Nobody is protected before that.) */
  const canTellAge = () => !!bodyNet && !bodyDisabled && bodyNet.usable() && face.usingModel === 'crga' && (bodyNet.ready ? !!(bodyNet.face && bodyNet.face.young) : !bodyNet.error);
  /**
   * The people on their posters, in the video's own pixels: the looks at the whole picture leave them out.
   * @param list the faces. How many people are there? For that only those that stand still (CRGA.paintedOver): if the second model takes a face
   *   for a picture, and that is painted over before it is asked again, it only hears its own answer
   */
  const onTheWall = (res, list = res.faces.filter(CRGA.isPicture)) => list.map((f) => ({ x: f.x / res.scale, y: f.y / res.scale, width: f.width / res.scale, height: f.height / res.scale }));
  /** Real faces, or on pictures? The second model looks at those whose movement doesn't say so yet. */
  async function askAboutFaces(video, res) {
    if (!bodyModelReady() || !bodyNet.scene || bodyNet.faceMs > SLOW_LOOK_MS) return;
    const faces = judge.usableFaces(res.faces);
    const ask = async (f) => {
      const r = await bodyNet.faceReal(video, { x: f.x / res.scale, y: f.y / res.scale, width: f.width / res.scale, height: f.height / res.scale });
      if (r == null) return;
      f.who.seen(r);
      if (debug) log('real, or a picture?', r.toFixed(1), `${Math.round(f.width)} px`);
    };
    for (const f of CRGA.openFaces(faces, judge.wholePicture(performance.now()) ?? -Infinity)) await ask(f);
    CRGA.mostReal(faces);
  }
  const othersIn = (res) => CRGA.othersIn(res.faces, judge.usableFaces(res.faces));
  /** Somebody next to the one whose face is seen? ({ several, real }: odds; null: not this time) */
  async function sceneLook(video, res) {
    // (a slow computer: every other look, once there are enough of them for her to be announced)
    // (or it looks like somebody else in the room: then every one of them)
    const room = judge.roomCounts && judge.room() > 0;
    if (bodyNet.faceMs > SLOW_LOOK_MS && judge.scene.length >= 3 && !room && (state.sceneTurn = !state.sceneTurn)) return null;
    const s = await bodyNet.sceneLook(video, onTheWall(res, CRGA.paintedOver(res.faces, judge.usableFaces(res.faces), judge.locked)));
    if (debug && s) log('whole picture: several people?', s.several.toFixed(1), 'anybody else in the room?', s.room == null ? '-' : s.room.toFixed(1));
    return s;
  }
  const SLOW_LOOK_MS = 120;
  async function bodyCheck(video, res) {
    if (settings.bodyCheck === false || !bodyModelReady()) return null;
    const now = performance.now();
    // on a slow computer, check less often (the face detector still gets ~1/3 of the time)
    const every = Math.max(BODY_INTERVAL_MS, 1.5 * ((state.lastBody && state.lastBody.ms) || 0));
    if (now - lastBodyAt < every) return null;
    if (samePictureAgain('body', video, state.partnerKey, 2 * STILL_MS)) return null;
    lastBodyAt = now;
    const p = await bodyNet.classify(video, onTheWall(res));
    state.lastBody = { ...p, at: performance.now() };
    if (debug) log('body', `man ${pct(p.man)} woman ${pct(p.woman)} nobody ${pct(p.none)} ${p.ms}ms`);
    return p;
  }

  // ---------- voice loop (only while no face is visible) ----------
  /** " 130 Hz", if the pitch is known */
  function hz(v) {
    return v.f0 ? ` ${Math.round(v.f0)} Hz` : '';
  }
  function forgetVoice() {
    estimator.reset();
    ear.forget();
  }
  // Your own voice may come back out of their loudspeakers. Whoever began talking has the turn, until you are quiet for a moment
  const TURN_MS = 700;
  let yourTurn = false;
  let lastVoiceTick = performance.now();
  let aliveCheck = 0;
  const voiceTimer = setInterval(() => {
    if (++aliveCheck % 25 === 0 && !alive()) return dispose();
    const now = performance.now();
    const dt = Math.min(0.1, (now - lastVoiceTick) / 1000);
    lastVoiceTick = now;
    if (alarm.active) {
      const f = voice.read();
      if (f && CRGA.pitch.voiced(f.samples, f.sampleRate)) theyTalkedAt = now;
    }
    if (!filterOn() || !settings.voiceEnabled || !state.partnerKey || state.phase !== 'active') return ear.want(null);
    const listen = judge.shouldListenToVoice(now);
    const keep = !listen && judge.keepVoice(now); // a face is there, but it doesn't decide anything
    ear.want(listen || keep ? voice.track : null);
    // before the first looks at them: collect what they say already (it only counts if there is no face)
    const soon = judge.framesAnalyzed < 2 && !judge.faceVisible(now) && !judge.locked && !judge.decided;
    if (!listen && !soon && !keep) {
      if (estimator.heardSome) estimator.resetUtterance(); // only voice heard while no face counts
      ear.forget();
      return;
    }
    const frame = voice.read();
    if (!frame) return;
    if (now - spotter.youTalkedAt > TURN_MS) yourTurn = false;
    else if (spotter.youTalkedAt - theyTalkedAt > ECHO_MS) yourTurn = true;
    const talkBefore = estimator.talkSeconds;
    let verdict = estimator.push(frame.samples, frame.sampleRate, dt);
    if (estimator.pitched) theyTalkedAt = now;
    if (ear.voice && ear.working()) {
      // the voice model hears more than the pitch: it decides (the limit in the popup moves it a little)
      const lean = (settings.voiceThresholdHz - CRGA.DEFAULT_SETTINGS.voiceThresholdHz) / 10;
      verdict = CRGA.voiceSays(ear.voice, { f0: estimator.medianF0(), lean });
      judge.maybeFemaleVoice = CRGA.maybeWoman(ear.voice, lean);
      if (!verdict && !yourTurn && !keep) handleDecision(judge.addVoiceLean({ z: ear.voice.z + lean, seconds: ear.voice.heard / 25, f0: estimator.medianF0() }, now));
    } else if (ear.coming()) verdict = null; // (in a moment)
    else if (estimator.maybeFemale) judge.maybeFemaleVoice = true;
    // they are talking: not idle
    state.lastVoiceAt = CRGA.talkedAt(state.lastVoiceAt, now, estimator.talkSeconds > talkBefore, { working: ear.working(), since: ear.since, heardAt: ear.heardAt }, state.partnerSince);
    // your turn: they are listening, not gone (heard only while the microphone is open for your
    // spoken words; not their own voice coming out of your loudspeakers)
    const you = spotter.youTalkedAt;
    if (state.lastVoiceAt > -Infinity && you > state.lastVoiceAt && you - theyTalkedAt > ECHO_MS) state.lastVoiceAt = you;
    if (yourTurn && judge.faceVisible(now)) {
      // (a face is there, only unclear: she must not be skipped for your voice)
      forgetVoice();
      verdict = null;
    }
    if (keep) verdict = null; // (only once the face is gone)
    if (verdict) {
      const again = !!judge.voiceHeld;
      const d = judge.addVoiceVerdict(verdict, now);
      if (d || !again) log('voice verdict', verdict, judge.voiceHeld && !d ? 'not counted: looks female' : '');
      handleDecision(d);
    }
  }, 40);

  // ---------- auto-update (developer builds) ----------
  // When new code lands in the extension folder (e.g. `git pull` on the Mac), build.json on disk
  // no longer matches the build this script was loaded from: ask the background to reload the
  // extension. The background then re-injects the new version into this tab (no page reload).
  let updateTimer = null;
  if (isTop && BUILD) {
    let asked = false;
    let seen = null; // the new build, seen for the first time
    updateTimer = setInterval(async () => {
      if (!alive()) return dispose();
      try {
        const r = await fetch(chrome.runtime.getURL('build.json'), { cache: 'no-store' });
        const j = await r.json();
        if (j.build && j.build !== BUILD && !asked) {
          // git writes one file after the other, and build.json among the first: the others need a moment
          if (seen !== j.build) return void (seen = j.build);
          asked = true;
          log(`new version on disk (${j.build}), updating`);
          hud.flash('Updating extension…', 'info', 3000);
          chrome.runtime.sendMessage({ type: 'crga-update', build: j.build, core: j.core });
        }
      } catch (_) {
        /* no build.json (release build): nothing to do */
      }
    }, 3000);
  }

  function forgetExtension() {
    try {
      chrome.storage.onChanged.removeListener(onStored);
      chrome.runtime.onMessage.removeListener(onMsg);
    } catch (_) {
      /* the extension was reloaded or removed: they are gone already */
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    window.__crgaCarry = { at: Date.now(), key: state.partnerKey, pause: state.pause, withYou: judge.withYou && !judge.decided, called: judge.called && !judge.decided, lock: judge.locked && !judge.decided ? { by: judge.femaleBy, kept: judge.keptByUser } : null };
    window.removeEventListener('pointerdown', onYourInput, true);
    window.removeEventListener('keydown', onYourInput, true);
    clearTimeout(tickTimer);
    // (one listener left behind keeps this whole version in memory, ~90 MB, until the page is reloaded)
    media.dispose();
    forgetExtension();
    clearInterval(voiceTimer);
    clearInterval(updateTimer);
    clearTimeout(statsTimer);
    clearTimeout(chatsTimer);
    if (chatsTimer) saveChats();
    flushStats(); // counts not yet saved (a newer copy takes over: it reads them from storage)
    voice.detach();
    voice.close();
    ear.dispose();
    spotter.dispose();
    alarm.dispose();
    line.stop();
    try {
      if (bodyNet) bodyNet.dispose(); // also cancels a body-model load still in flight
    } catch (_) {
      /* ignore */
    }
    face.dispose();
    hud.destroy();
    if (window.__crgaDispose === stopThis) window.__crgaDispose = null;
    console.debug('[GenderFilter] old version stopped');
  }
  cleanup = dispose;

  // ---------- settings / storage sync ----------
  const onStored = (changes, area) => {
    if (disposed) return;
    if (area === 'sync' && changes.settings) {
      const prevEnabled = settings.enabled;
      const offAt = settings.offAt;
      settings = CRGA.migrateSettings(changes.settings.newValue);
      // Switched off, but not in the popup: that was the keyboard shortcut (the background only
      // knows on / off). It means the same as the panel's Pause / Resume button.
      const shortcut = prevEnabled && !settings.enabled && settings.offAt === offAt;
      if (shortcut) {
        settings.enabled = true;
        if (isTop) CRGA.saveSettings({ enabled: true });
      }
      judge.configure(settings);
      estimator.configure(settings);
      hud.setVisible(settings.showHud);
      if (!settings.showBoxes) hud.clearBoxes();
      if (prevEnabled !== settings.enabled) {
        hud.flash(settings.enabled ? 'Filter ON' : 'Filter off until you turn it on again', 'info', 1500);
        judge.reset();
        forgetVoice();
        state.partnerSince = performance.now();
      }
      if (shortcut) togglePause();
      render();
    }
    if (area === 'local' && changes.stats) {
      // another tab or the popup changed the totals; keep our not-yet-saved counts on top
      const next = CRGA.migrateStats(changes.stats.newValue);
      for (const [k, d] of Object.entries(pending)) next[k] = Math.max(0, (next[k] || 0) + d);
      stats = next;
      render();
    }
    for (const [id, w] of Object.entries(spotter.WORDS)) {
      if (area !== 'local' || !changes[w.key]) continue;
      spotter.changed(id, changes[w.key].newValue);
      render();
    }
    if (area === 'local' && changes.nextButtons) {
      skipper.reload();
      skipper.cancelTeach();
    }
  };
  chrome.storage.onChanged.addListener(onStored);

  // ---------- messages from the popup ----------
  // The different ways the page has looked so far (which videos, how big; no pictures), for "Copy
  // diagnostics": what does a group chat look like on the real site?
  const layouts = new Map();
  let layoutNow = null;
  let lastLayoutAt = -Infinity;
  function noteLayout() {
    const now = performance.now();
    if (now - lastLayoutAt < 400) return;
    const ms = Math.min(2000, now - lastLayoutAt);
    lastLayoutAt = now;
    const key = media.layout().join(' + ') || 'no video';
    let l = layouts.get(key);
    if (!l) {
      if (layouts.size >= 25) layouts.delete([...layouts.entries()].sort((a, b) => a[1].seconds - b[1].seconds)[0][0]);
      layouts.set(key, (l = { times: 0, seconds: 0, strangers: 0, faces: 0 }));
    }
    if (layoutNow !== key) l.times++;
    layoutNow = key;
    l.seconds += ms / 1000;
    l.strangers = Math.max(l.strangers, state.remotes.length);
    l.faces = Math.max(l.faces, state.lastResult ? judge.usableFaces(state.lastResult.faces).length : 0);
  }
  const oneLine = (text) => text.trim().replace(/\s+/g, ' ');
  const nameOf = (el) => oneLine(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || `<${el.tagName.toLowerCase()} class="${(el.getAttribute('class') || '').slice(0, 40)}">`).slice(0, 40);
  function visibleButtons() {
    return Array.from(document.querySelectorAll('button, [role="button"], a'))
      .filter((el) => !el.closest('[data-crga-ui]') && el.getBoundingClientRect().width > 0)
      .map(nameOf)
      .slice(0, 40);
  }
  /** What the site itself says is going on: an open dialog, or a line like "Searching...". (Diagnostics; nothing else on the page is read) */
  const STATUS = /^(searching|connecting|reconnecting|looking for|finding|waiting for|loading|no ?one|nobody|offline|error|paused|something went wrong)\b/i;
  function siteSays() {
    const shown = (sel) => Array.from(document.querySelectorAll(sel)).filter((el) => el.getBoundingClientRect().width > 0);
    const dialogs = shown('[role="dialog"], [role="alertdialog"], [role="alert"], dialog[open]').map((el) => oneLine(el.innerText));
    const lines = shown('div, span, p').filter((el) => !el.firstElementChild && STATUS.test(oneLine(el.textContent))).map((el) => oneLine(el.textContent));
    return [...new Set([...dialogs, ...lines])].filter(Boolean).map((t) => t.slice(0, 120)).slice(0, 5);
  }
  const ago = (at) => {
    const s = Math.round((Date.now() - at) / 1000);
    const min = Math.round(s / 60);
    return s < 120 ? `${s} s` : min < 120 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`; // (to the minute: "the woman just before I wrote to you")
  };
  function diagnostics() {
    const btn = skipper.find();
    const buttons = visibleButtons();
    return {
      version: chrome.runtime.getManifest().version,
      build: BUILD || null,
      page: location.host + location.pathname,
      frame: isTop ? 'top' : 'sub',
      browser: navigator.userAgent,
      phase: state.phase,
      backend: face.backend,
      graphics: face.graphics(),
      // (seconds after the page was opened)
      start: { ...Object.fromEntries(['loadedAt', 'faceModelsAt', 'bodyModelAt'].map((k) => [k, started[k] && Math.round(started[k] / 100) / 10])), stoodStill: started.stoodStill, steps: CRGA.steps.filter(([, what], i, all) => what !== (all[i + 1] || [])[1]).map(([t, what]) => `${(t / 1000).toFixed(1)} ${what}`) },
      genderModel: face.usingModel,
      detector: face.detectorUsed || face.detector,
      inferenceMs: Math.round(face.lastMs || 0),
      ...(() => {
        try {
          const m = face.memory();
          return { tfTensors: m.numTensors, tfMB: Math.round(m.numBytes / 1e6) };
        } catch (_) {
          return { tfTensors: null, tfMB: null };
        }
      })(),
      bodyModel: !bodyNet
        ? 'missing'
        : bodyNet.ready
          ? 'ready'
          : bodyDisabled
            ? 'turned off after graphics errors'
            : !bodyNet.usable()
              ? 'off (no GPU / WebGL)'
              : bodyNet.error
                ? `error: ${bodyNet.error.message || bodyNet.error}`
                : 'not loaded',
      bodyPrecision: bodyNet && bodyNet.ready ? bodyNet.precision() : null, // ('half': 16-bit numbers on the graphics card)
      faceDoubleCheckMs: bodyNet && bodyNet.faceMs ? Math.round(bodyNet.faceMs) : null,
      sceneModel: bodyNet && bodyNet.scene ? (bodyNet.room ? 'ready' : 'ready, without the room') : 'not loaded', // ("is somebody else there?")
      lastBody: state.lastBody ? { man: pct(state.lastBody.man), woman: pct(state.lastBody.woman), nobody: pct(state.lastBody.none), ms: state.lastBody.ms } : null,
      paused: state.pause ? (state.pause.key ? 'for this person' : 'for the next person') : null,
      words: {
        // (nearestMiss: the closest sound so far that did not count)
        ...Object.fromEntries(Object.entries(spotter.words).map(([id, w]) => [id, { state: spotter.status(id), ...(w && { twice: w.twice, ...(w.within != null && { needs: CRGA.word.limits(w.within, false), needsWithHer: CRGA.word.limits(w.within, true) }), withEcho: w.echo, nearestMiss: w.nearestMiss, heard: w.heard, heardAfterMs: w.afterMs }) }])),
        said: spotter.said(), // (each time one was heard; "once": in a conversation, waiting for the second time)
        youTalkedS: Math.round((spotter.youTalkedMs - state.talkedBefore) / 1000), // (with whoever is on screen)
        almost: spotter.almost(), // (a repeated entry here: your word is said, but not recognised)
        whileTheyTalk: spotter.clear ? spotter.clear.status() : null, // (your microphone without their voice: clear-mic.js)
        ms: Math.round(spotter.ms),
        error: [spotter.error, spotter.micError].filter(Boolean).map((e) => e.message || String(e)).join('; ') || null,
      },
      ear: { working: ear.working(), heardSecondsAgo: ear.heardAt > 0 ? Math.round((performance.now() - ear.heardAt) / 1000) : null, ms: Math.round(ear.ms), error: ear.error ? ear.error.message || String(ear.error) : null },
      strangerVideos: state.remotes.length,
      countLog: countLog.slice(-60),
      endedBy: { ...ends, last: endLog.slice(-15) },
      alert: { on: alarm.active, sound: alarm.audio },
      hidden: document.hidden, // (the tab, or its window is covered)
      clock: CRGA.clock ? CRGA.clock.helper : null, // who keeps time then (null: it was never hidden)
      pressLog: pressLog.slice(-10),
      recentChats: recentChats.slice(-CHATS_SHOWN).map(({ at, ...c }) => ({ ago: ago(at), ...c })),
      olderChats: recentChats.slice(0, -CHATS_SHOWN).filter(CRGA.worthALook).slice(-OLDER_SHOWN).map(({ at, ...c }) => ({ ago: ago(at), ...c })),
      layouts: [...layouts.entries()].map(([page, l]) => ({ page, times: l.times, seconds: Math.round(l.seconds), strangersFound: l.strangers, mostFaces: l.faces })),
      webrtcTracksSeen: media.state.remoteIds.size,
      cameraTracksSeen: media.state.localIds.size,
      mediaElements: media.describe(),
      lastFaces: state.lastResult ? state.lastResult.faces.map((f) => `${f.gender} ${Math.round(f.prob * 100)}% det${Math.round(f.score * 100)} ${Math.round(f.width)}px${f.lowLight ? ' lowlight' : ''}${f.pClip != null ? ` (face model ${Math.round(f.pNet * 100)}% male, CLIP ${Math.round(f.pClip * 100)}% male)` : ''}`) : [],
      lastBrightness: state.lastResult ? state.lastResult.brightness : null,
      nextButton: btn ? { text: (btn.innerText || '').trim().slice(0, 30), tag: btn.tagName.toLowerCase() } : null,
      nextButtonState: skipper.describe(),
      nextButtonOff: state.nextOff ? { ...state.nextOff, at: undefined, ago: ago(state.nextOff.at) } : null, // the last time it couldn't be pressed
      taughtNextButton: skipper.taught,
      visibleButtons: buttons,
      settings,
    };
  }

  const onMsg = (msg, _sender, sendResponse) => {
    if (disposed || !msg || typeof msg.type !== 'string' || !msg.type.startsWith('crga-')) return false;
    const hasVideo = state.remotes.length > 0;
    if (!isTop && !hasVideo && msg.type !== 'crga-teach') return false; // let the frame with the video answer

    if (msg.type === 'crga-status') {
      const btn = skipper.find();
      sendResponse({
        hasVideo,
        phase: state.phase,
        backend: face.backend,
        build: BUILD || null,
        inferenceMs: Math.round(face.lastMs || 0),
        nextButtonFound: !!btn,
        nextButtonText: btn ? (btn.innerText || btn.getAttribute('aria-label') || btn.tagName).trim().slice(0, 30) : null,
        taught: skipper.taught,
        paused: !!state.pause,
      });
      return false;
    }
    if (msg.type === 'crga-teach-word') {
      if (!isTop) return false;
      if (!spotter.teaching) teachWord(msg.word === 'pause' ? 'pause' : 'skip');
      sendResponse({ started: true });
      return false;
    }
    if (msg.type === 'crga-test-alert') {
      if (!isTop) return false;
      alarm.start({ text: 'Woman on screen (test)', sound: settings.alertSound, flash: settings.alertFlash, atLeast: 3000 });
      listenForYou();
      setTimeout(() => sendResponse({ audio: alarm.audio }), 500); // 'suspended': the page was never clicked
      return true;
    }
    if (msg.type === 'crga-debug-lose-context') {
      // test hook: what happens when the laptop sleeps / the GPU resets
      let ok = false;
      try {
        ok = face.debugLoseContext(msg.midway);
      } catch (_) {
        /* not on WebGL */
      }
      sendResponse({ ok });
      return false;
    }
    if (msg.type === 'crga-debug-reset-models') {
      // test hook: the same recovery as after repeated GPU errors (models reload on the next frame)
      resetModels(false);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'crga-diagnostics') {
      sendResponse(diagnostics());
      return false;
    }
    if (msg.type === 'crga-keep') {
      if (!hasVideo) return false; // the frame showing the stranger answers
      sendResponse(manualKeep());
      return false;
    }
    if (msg.type === 'crga-skip-now') {
      sendResponse(manualSkip());
      return false;
    }
    if (msg.type === 'crga-highlight-next') {
      const el = skipper.find();
      if (el) {
        const prev = el.style.outline;
        el.style.outline = '3px solid #2563eb';
        el.scrollIntoView({ block: 'nearest' });
        setTimeout(() => (el.style.outline = prev), 2500);
      }
      hud.mount();
      hud.flash(el ? 'This is the Next button I will press (blue outline).' : 'No Next button found. Use "Teach Next button".', el ? 'info' : 'warn', 3000);
      sendResponse({ found: !!el });
      return false;
    }
    if (msg.type === 'crga-forget-next') {
      skipper.forget().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'crga-teach') {
      if (isTop) {
        hud.mount();
        hud.showBanner('Click the site\'s "Next" button now (Esc to cancel)');
      }
      skipper.teach().then((r) => {
        hud.showBanner('');
        if (r.ok) hud.flash(`Next button saved: "${r.text || r.selector}"`, 'keep', 3500);
        else if (r.cancelled && isTop) hud.flash('Teaching cancelled', 'warn', 2000);
      });
      if (isTop) sendResponse({ started: true });
      return false;
    }
    return false;
  };
  chrome.runtime.onMessage.addListener(onMsg);

  log('loaded', BUILD ? `build ${BUILD}` : '', 'in', isTop ? 'top frame' : 'sub-frame', location.href);
  faceTick();
})();
