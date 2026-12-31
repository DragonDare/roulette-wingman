/*
 * PartnerJudge: decides, for the current stranger, whether to skip or keep.
 *
 * Rules (agreed with the user):
 *  - Whoever is in front of the camera has a confidently male face => skip ("balanced": 2 of the last 3 frames with a
 *    face). The face model itself must call it male: hair and clothes alone (second model) don't.
 *  - Posters, photos and paintings on the wall are nobody (motion.js: they move only when the camera does).
 *  - Camera shows no face => do nothing automatically. Listen instead: if the first
 *    voice heard is male => skip immediately; if it's female => keep. If they look like a woman
 *    (the face seen before, or hair and clothes), a male voice must be deeper and heard for longer.
 *  - Voice only counts while no face is visible; when a face is visible, the face decides. Unless it stays
 *    unclear and doesn't look female: then a voice that is surely a man's => skip.
 *  - No face visible but the body clearly looks male (CLIP body check: banyan / vest / shirtless
 *    ...; 3 of the last 4 checks >= 80 %) => skip.
 *  - Nothing on camera AND nothing heard for skipIdleMs (5 s) => skip (decided in main.js). Once
 *    they have talked, only after skipIdleTalkedMs (12 s) of silence from both of you: a woman who
 *    pauses, or listens to you, is not "nobody there". 30 s if it sounded like a woman, but not
 *    clearly enough (a loud room) to protect her, or if hair, forehead or clothes look more like a woman's
 *    than a man's. Also 12 s if a face was seen that looked female.
 *  - Two or more people in the stranger's own video (friends on one sofa) => skip ("not alone"):
 *    the user only wants to talk to women on their own. Also when a friend joins later (with more
 *    evidence then). Setting onlyAlone.
 *  - Looks like a child, boy or girl => skip ("looks under age"): Chatroulette is for adults, and to the
 *    other checks a boy or girl often looks like a woman. Who looks young, but not clearly under age, is
 *    neither skipped nor protected: you are called over to check their age.
 *  - You can press Keep (panel / Alt+Shift+K) at any time: that stranger is never auto-skipped.
 *  - Once a stranger is confirmed female (face or voice), they are never skipped automatically
 *    (lockAfterFemale, the default: the user skips by hand if a man shows up later).
 *    With lockAfterFemale off, faces are still watched and a man appearing later is skipped
 *    (with stricter evidence).
 *
 * Pure logic, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});
  const STRICTNESS = CRGA.STRICTNESS || {
    instant: { window: 1, needed: 1 },
    balanced: { window: 3, needed: 2 },
    careful: { window: 6, needed: 5 },
  };
  const AFTER_FEMALE = CRGA.AFTER_FEMALE_RULE || { window: 6, needed: 5, minThreshold: 0.85 };
  // Confirming a woman protects her for good, so it takes frames that leave no doubt: the face model
  // AND the second look at hair and shoulders (CLIP) both say female. Curly- or long-haired
  // clean-shaven men often fool one of the two, rarely both. If they don't agree, only a long run of
  // female frames confirms (`slowFrames`, 6-8 s); until then a man still gets skipped.
  // Limits measured with training/face_head.py + test/sim/female_lock.mjs.
  const FEMALE_CONFIRM = { frames: 3, noMaleWithin: 8, slowFrames: 24, sure: { both: 0.15, net: 0.4, clip: 0.3, netAlone: 0.1 } };
  // Skipping someone for a male face: the face model itself must say so too. The blend of the two models
  // can reach 75-90 % although the face model can't tell (40-60 %), because the second one is very sure
  // about hair and clothes: that hit women with short hair. And while the second model isn't there (the
  // first seconds after loading the page), the face model alone must be surer than usual.
  // Pretend videos of 558 women (test/sim/female_lock.mjs), wrongly skipped: 11 -> 5, without the second
  // model 25 -> 4. Of 505 men 13 fewer are skipped (31 while the second model is missing), none slower.
  const MALE_SURE = { net: 0.6, netAlone: 0.85 };
  // The face model can't tell, or is fooled, and the second one says man look after look: then it decides after all, but only if it
  // is this sure on average over `looks` looks, and the face model doesn't say woman (`net`). On the real site such men stayed
  // (face model 20-42 %, second model 93-99 %). Pretend videos of people who weren't used for fitting: of the 93 men (of 1531) who
  // stayed, 30 go now, and no woman (of 1338, 204 with short hair) who didn't go before. With 90 % it would be 3-4 women.
  const SECOND_SURE = { looks: 6, clip: 0.95, net: 0.2 };
  // Still undecided after this many frames (~4 s), but on average they look female: worth calling the user
  // over, who decides. Nobody is protected or skipped for it. Pretend videos (test/sim/female_lock.mjs):
  // 9.5 % of the women are undecided for that long, half of them for good; this calls for 8 of those
  // 9.5 % (Indian women 6 of 7 %) and for 2 % of the men (Indian men: none of 199).
  const MAYBE = { frames: 12, male: 0.4 };
  // A face that looked female on average, seen clearly in at least two frames, and now out of sight
  // (she looks down, away, leans back) before she could be confirmed: hair or clothes alone don't get
  // her skipped then, and silence only after skipIdleTalkedMs. In the first two frames that is so for
  // 97 % of the women and 3 % of the men (Indian men: 1 %).
  const LOOKED_FEMALE_FRAMES = 2;
  // Body check (no face visible): skip when `needed` of the last `window` checks say male.
  const BODY = { window: 4, needed: 3, presentMin: 0.6 };
  // Somebody is there (hardly "nobody": under `none`), and hair, forehead or clothes look more like a woman's than a man's, on
  // average over the last `window` checks: maybe a woman. You are called over gently, and silence only counts after
  // MAYBE_FEMALE_IDLE_MS. On the real site a woman who showed only her forehead was skipped as "no face and silent": 10-17 %
  // man, but not the 60 % woman that presentMin wants. Single looks at people who weren't used for fitting, only the hair and
  // forehead visible: true for 73 % of the women (60 % woman: 43 %), 18 % of the men, and 4 % of pictures without anybody.
  const SOMEONE = { window: 6, looks: 3, none: 0.3 };
  // A faint "face" that stays undecided (a chest or a shirt print the detector takes for a face)
  // must not keep the body check from looking: after this many such frames in a row it may, and
  // until then it only pauses the body check (a clearly detected face starts it over). Only a faint
  // face that looks clearly female (under minMale) still has the say. The banyan picture's false
  // face reads 34-48 % male, a hidden-face woman's 7-19 %; the t-shirt man's face (detected at
  // 0.52-0.65) 57-67 %. Real women's faces are that faint and over 25 % male in 4 of 469 test frames,
  // and the body check called none of them male (max 25 %; test/sim/ghost_replay.mjs).
  const GHOST = { frames: 3, maxScore: 0.7, minMale: 0.25 };
  // A male voice, but the face seen a moment ago looked female, or the body check sees a woman: her low
  // voice, a television, someone else in the room? Then only this counts as a man: a median pitch of at
  // most `hz` over at least `seconds` of voice. Talks by 20 women and 20 men (LibriSpeech): that is so for
  // none of the women (the usual rule: 3 %) and 64 % of the men (92 %), who go ~7 s later.
  // The body check sees a woman in 42-85 % of the women with a hidden face and in 0-4 % of the men.
  // When the voice model decides (voice-net.js), it must be surer than usual (`z`), and the pitch must not be
  // high: true for none of 800 women and 46 % of the men (the pitch alone: 0.6 and 38 %; test/sim/voice.mjs).
  const VOICE_AGAINST_LOOKS = { hz: 140, seconds: 1.5, model: { z: 4, hz: 165 } };
  // No face, the voice leans to a man's, and so do hair and clothes, but neither is sure enough alone (z 2.5; 3 of 4 checks >= 80 %):
  // together they are. On the real site a man talked for 12 s with 53-89 % man and no answer from the voice model. Single looks at
  // people who weren't used for fitting: 70 % man for 2.3 % of the women and 52 % of the men; and both models give odds, which add up.
  const TOGETHER = { z: 1, seconds: 1, hz: 180, man: 0.7 };
  // The voice model can't tell, however long they talk, but leans to a man, and the voice stays this deep: a man. A median pitch of up
  // to 140 Hz over 1.5 s was true for 0.6 % of 800 women (test/sim/voice.mjs); this asks for a deeper voice, twice as long, and for the
  // model not to say woman (which also leaves out pitches heard an octave too low).
  const DEEP = { z: 0, seconds: 3, hz: 130 };
  const maleAgainstLooks = (v) => {
    const { hz, seconds, model } = VOICE_AGAINST_LOOKS;
    return v.voicedSeconds >= seconds && v.f0 > 0 && (v.z == null ? v.f0 <= hz : v.z >= model.z && v.f0 <= model.hz);
  };
  // Not alone: in `needed` of the last `window` analysed frames, 2+ people in the same video (as soon
  // as there are `needed` such frames: no waiting for the rest of the window). Once she is confirmed
  // and you are talking, a friend joining must stay longer (lockedWindow, frames every ~0.5 s then: ~3 s).
  // Every one of them must be a clear face (minScore) and move (a poster or a photo doesn't).
  // On the real site a woman, already confirmed, was skipped as "3 people": her other "faces" scored 0.51-0.59. Photos
  // of 2500 women (node test/e2e/eval-faces.mjs alone): the hands, microphones and patterns taken for a face are down there;
  // whole faces reach 0.69 in 99 of 100 pictures, a friend whose head is cut off 0.60-0.68.
  const ALONE = { minRatio: 0.5, minScore: 0.6, still: 0.2, window: 5, needed: 4, lockedWindow: 7, lockedNeeded: 6, lockedScore: 0.7, doubtMs: 3000, posterMs: 1200 };
  // `lockedScore`: once she is protected, a second face must be clearer than that. On the real site something in a woman's background
  // scored 0.57-0.68 and moved, in 5 of 7 looks: one more, and she would have been skipped in the middle of the conversation.
  /**
   * Is this "face" a poster, a photo or a painting, as far as is known by now? It moves only when the camera does (`who`: see
   * motion.js, set by face-analyzer.js; the tests also say `moved`, in px). A woman with pictures of men on her wall was skipped as
   * a man on the real site, because the most male face in the whole video counted, whoever it was.
   */
  const isPicture = (f) => (f.who ? f.who.alive === false : f.moved < ALONE.still);
  /**
   * Not known yet (the first look, or the video stands still). Only for so long: then it counts as somebody. A second longer if
   * all that is known so far speaks for a picture (the poster of a man in a room into which she comes a moment later).
   */
  const UNKNOWN_MS = 1000;
  const UNKNOWN_PICTURE_MS = 2000;
  const STILL_MS = 2000;
  const isUnknown = (f, now) => !!f.who && f.who.alive === null && now - f.who.since < (f.who.sum < 0 ? UNKNOWN_PICTURE_MS : UNKNOWN_MS);
  const isSomebody = (f, now) => !isPicture(f) && !isUnknown(f, now);
  /** Has moved by themselves: certainly not a picture. (It takes that to be a second person: the poster beside a woman who lay in bed with her phone, and moved no more than the wall, made "two people".) */
  const isAlive = (f) => (f.who ? f.who.alive === true : !(f.moved < ALONE.still));
  const sizeOf = (f) => Math.min(f.width, f.height ?? f.width);
  /** Which of these faces (from ONE video) are people for sure? (the one who is most likely in front of the camera needs less than the others) */
  const clearFaces = (faces, minScore = ALONE.minScore) => {
    const alive = faces.filter((f) => (f.score ?? 1) >= minScore && isAlive(f));
    const main = alive.reduce((a, f) => (!a || (f.who?.moves ?? 0) > (a.who?.moves ?? 0) ? f : a), null);
    return alive.filter((f) => f === main || !f.who || f.who.certain);
  };
  /**
   * Two videos in one, with a straight line between them (main.js, twoInOne): that says a lot by itself, a faint face will do. But the
   * edge of a picture on the wall is such a line as well: so one of them must be somebody for sure.
   */
  const movingFaces = (faces) => {
    const alive = faces.filter(isAlive);
    return alive.some((f) => !f.who || f.who.certain) ? alive : [];
  };
  /** ... and which may be? All but a picture: it stands still while somebody else moves, for longer than people do (watched: ms). */
  const maybeFaces = (faces) =>
    faces.some((f) => (f.who ? f.who.alive === true : f.moved >= ALONE.still)) ? faces.filter((f) => !(isPicture(f) && !((f.who ? f.who.at - f.who.since : f.watched) < ALONE.posterMs))) : faces;
  /**
   * How many people do these faces (from ONE video) show? A second face counts if it is clear (see ALONE), a face of
   * its own (not the same face found twice) and not much smaller than the biggest one: a photo on the
   * wall or someone far behind is usually much smaller.
   * @param maybe count the faint ones as well: how many people there may be. Friends who look down or are half out of the
   *   picture: that is not enough to skip anybody, but nobody is protected as "a woman on her own" either, for a while (doubtMs)
   * @param locked she is protected already: only faces that leave no doubt
   */
  function peopleIn(faces, maybe = false, locked = false) {
    if (!faces || faces.length < 2) return faces ? faces.length : 0;
    const clear = [...(maybe ? maybeFaces(faces) : clearFaces(faces, locked ? ALONE.lockedScore : ALONE.minScore))];
    if (clear.length < 2) return 1;
    const big = Math.max(...clear.map(sizeOf));
    const kept = [];
    for (const f of clear.sort((a, b) => sizeOf(b) - sizeOf(a))) {
      const s = sizeOf(f);
      if (s < ALONE.minRatio * big) continue;
      const cx = (f.x ?? 0) + f.width / 2;
      const cy = (f.y ?? 0) + (f.height ?? f.width) / 2;
      if (kept.some((k) => Math.hypot(k.cx - cx, k.cy - cy) < 0.6 * Math.max(k.s, s))) continue;
      kept.push({ cx, cy, s });
    }
    return kept.length;
  }
  const MAYBE_FEMALE_IDLE_MS = 30000;
  // A face is there, but after so many frames (~2 s) it is still undecided and doesn't look female on average: then a voice may
  // decide as well, but only a man's that leaves no doubt (VOICE_AGAINST_LOOKS: none of 800 women). On the real site a man who could
  // hardly be made out, with a clear male voice, stayed. In the pretend videos 1.5 % of the women get this far.
  const UNCLEAR_FACE = { frames: 6, male: 0.4 };
  // A face is there, but after so many looks it still hasn't decided anything (seen now and then, half in the dark): what they say
  // meanwhile is kept, and counts as soon as no face is visible. (Before, every glimpse of a face threw away the voice heard so far.)
  const KEEP_VOICE_FRAMES = 6;
  // Looks under age? The second model's odds (> 0: more likely under 20 than not; training/child_head.py),
  // averaged over the last `window` looks. Who looks like a small child is skipped (`skip`; `sure` before all of the first looks are
  // done), but ONLY in the first `window` looks (~3 s), and never once you are with them (withYou): on the real site a woman of normal
  // age (1.56, limit then 1.5) was skipped after 27 s, in the middle of a conversation, although the user had been asked about
  // her age and gone on talking. Three others went before with 0.61, 0.97 and unknown (limit 0.5).
  // A woman is only protected after `confirm` looks below `hold`; in between the user is called over to check, and decides. Photos of
  // 1956 people that weren't used for fitting (node test/sim/young.mjs has the results): the average of 8 looks is above `skip` for
  // none of 659 women aged 20-29 (highest: 2.0), 81 % of the boys and 76 % of the girls aged 3-9, 16 % of the girls 10-19.
  // `doubt`: once they looked that young, neither the next looks nor the voice protect them: only you can (Keep, or talking to them).
  const YOUNG = { looks: 4, confirm: 3, window: 8, skip: 2.5, sure: 3, doubt: 0.5, hold: -0.75 };
  /** How male the faces in these frames look on average (0-1; averaged as odds). */
  const averageMale = (frames) => {
    const p = (x) => Math.min(0.999, Math.max(0.001, x));
    const mean = frames.reduce((a, f) => a + Math.log(p(f.maleScore) / (1 - p(f.maleScore))), 0) / frames.length;
    return 1 / (1 + Math.exp(-mean));
  };
  const LOOKS = 40; // so many looks are remembered
  const WALL_MS = 10000; // a picture of a man was seen within so long: then "looks like a man" about the whole video says nothing
  const LEAN_MIN = 0.55;
  const LEAN_MARGIN = 0.1;

  /** P(male) for one face from face-api's {gender, prob}. */
  function maleScore(face) {
    return face.gender === 'male' ? face.prob : 1 - face.prob;
  }

  /** Does the face model itself call this face male, whatever the second look adds? */
  function faceSaysMale(face) {
    if (face.pNet == null) return true; // (the original face-api model: there is only one opinion)
    return face.pNet >= (face.pClip == null ? MALE_SURE.netAlone : MALE_SURE.net);
  }

  /** Does nothing about this face point to a man? (pNet / pClip: the two models' own P(male)) */
  function surelyFemale(face) {
    const s = FEMALE_CONFIRM.sure;
    const pm = maleScore(face);
    if (face.pNet == null) return true; // (the original face-api model: nothing more to go by)
    if (face.pClip == null) return pm <= s.netAlone; // second model not loaded (yet), or turned off
    return pm <= s.both && face.pNet <= s.net && face.pClip <= s.clip;
  }

  class PartnerJudge {
    constructor(settings) {
      this.configure(settings);
      this.reset();
    }

    configure(settings) {
      this.s = { ...settings };
      this.rule = STRICTNESS[this.s.strictness] || STRICTNESS.balanced;
    }

    reset() {
      this.frames = []; // the last looks: { now, faces, people, maybe }, as they were seen
      this.looks = []; // ... those with a usable face
      this.agesBefore = 0; // looks at their age that have dropped out of `looks`
      this.history = []; // what they say about whoever is in front of the camera, with what is known by now (see judged())
      this.framesAnalyzed = 0;
      this.firstFrameAt = -Infinity; // first picture of this stranger (the idle time starts here)
      this.lastFaceAt = -Infinity;
      this.lastSomeoneAt = -Infinity;
      this.lastFaces = [];
      this.people = []; // people in the stranger's video, per analysed frame (last few)
      this.maybePeople = []; // ... with the faint faces
      this.lookedMs = 0; // for how long they have been looked at
      this.crowd = []; // diagnostics: the faces of the last frames with two or more, and how many people that made
      this.faintFaces = 0; // frames in a row with only a faint, undecided "face"
      this.manOnWallAt = -Infinity; // when a picture of a man was last seen
      this.femaleConfirmed = false;
      this.femaleBy = null; // 'face' | 'voice'
      this.voiceVerdict = null;
      this.maybeFemaleVoice = false; // sounded like a woman, but not clearly (set by main.js)
      this.keptByUser = false;
      this.bodyHistory = []; // P(man) of the body checks since the face was last seen
      this.womanHistory = []; // P(woman) of the same checks
      this.someone = []; // the same checks: { man, woman, none }, as likely as the model thinks
      this.voiceHeld = null; // a male voice that didn't count, because they look like a woman
      this.lastBody = null;
      this.youngLooks = []; // how young they look, per frame the second model has looked at
      this.mayBeChild = false; // looked quite young once (YOUNG.doubt)
      this.ageLooks = 0; // how many looks at their age there were
      this.withYou = false; // you are talking to them, or have looked after a call (set by main.js): meet()
      this.decided = null; // the skip decision, once made
    }

    /** How young they look on average (see YOUNG); -Infinity: not looked at yet. */
    get youngScore() {
      const l = this.youngLooks;
      return l.length ? l.reduce((a, b) => a + b, 0) / l.length : -Infinity;
    }
    /** Still to be found out whether they look under age? (`ageCheck`: the second model is there or on its way, set by main.js) */
    get ageOpen() {
      if (!this.ageCheck || this.keptByUser || this.withYou) return false;
      const n = this.youngLooks.length;
      return n < YOUNG.confirm || (n < YOUNG.window && this.youngScore >= YOUNG.hold);
    }
    /** They look young, but not clearly under age: their age is for you to check. */
    get looksYoung() {
      return this.mayBeChild || (this.youngLooks.length >= YOUNG.looks && this.youngScore >= YOUNG.hold);
    }

    /** Detection score a face needs (lower in dim pictures, where real faces score lower). */
    minScoreFor(f) {
      return f.lowLight ? Math.min(this.s.minDetectionScore, this.s.lowLightMinDetectionScore ?? 0.4) : this.s.minDetectionScore;
    }

    usableFaces(faces) {
      return (faces || []).filter((f) => f.score >= this.minScoreFor(f) && Math.min(f.width, f.height ?? f.width) >= this.s.minFaceSize);
    }

    /** Rule currently in force for male faces (stricter once the stranger is confirmed female). */
    activeRule() {
      if (!this.femaleConfirmed) return { window: this.rule.window, needed: this.rule.needed, threshold: this.s.maleThreshold };
      return {
        window: Math.max(this.rule.window, AFTER_FEMALE.window),
        needed: Math.max(this.rule.needed, AFTER_FEMALE.needed),
        threshold: Math.max(this.s.maleThreshold, AFTER_FEMALE.minThreshold),
      };
    }

    /** No more automatic skips for this stranger: you pressed Keep, or she was confirmed female. */
    get locked() {
      return this.keptByUser || (this.femaleConfirmed && this.s.lockAfterFemale !== false);
    }

    /** You pressed Keep (panel button or Alt+Shift+K): never auto-skip this stranger. */
    keepByUser() {
      if (this.decided) return null;
      this.keptByUser = true;
      const first = !this.femaleConfirmed;
      this.femaleConfirmed = true;
      if (first) this.femaleBy = 'you';
      return { action: 'keep', reason: 'user', first };
    }

    /**
     * You are with them: from now on their age can't get them skipped, that is your decision (you see them, and were told).
     * @param talking you talk to them: somebody who looks like a woman, only maybe a young one, is protected then as well
     */
    meet(talking) {
      if (this.decided) return;
      this.withYou = true;
      if (!talking || this.femaleConfirmed || !this.looksYoung || !this.history.length || averageMale(this.history) >= MAYBE.male) return;
      this.femaleConfirmed = true;
      this.femaleBy = 'talk';
    }

    /** This stranger was already protected before the extension updated itself in the open page. */
    restoreLock({ by, kept }) {
      this.femaleConfirmed = true;
      this.femaleBy = by;
      this.keptByUser = !!kept;
      if (by !== 'voice') this.withYou = true; // (their age has been looked at)
    }

    /**
     * Feed one analysed video frame.
     * @param faces [{gender:'male'|'female', prob, score, width, height}]
     *   more about each: `who` (motion.js), `video` (which of several strangers' videos it is in)
     * @param people how many people are in the video (default: counted from the faces, again at every look, with what is known by then)
     * @param maybePeople ... and how many there may be, with the faint faces
     * @returns null | {action:'skip', reason:'male-face' | 'not-alone', ...} | {action:'keep', reason:'female-face'}
     */
    addFaceFrame(faces, now, people, maybePeople) {
      if (this.decided) return null;
      if (!this.framesAnalyzed++) this.firstFrameAt = now;
      // any real detection, even a face too small to judge, means someone is there (idle rule). A picture doesn't, once
      // it has been looked at for a while (somebody who sits very still at first must not go as "nobody")
      if ((faces || []).some((f) => f.score >= this.minScoreFor(f) && !(isPicture(f) && (!f.who || now - f.who.since > STILL_MS)))) this.lastSomeoneAt = now;
      const usable = this.usableFaces(faces);
      this.lastFaces = usable;
      const look = { now, faces: usable, people, maybe: maybePeople ?? people };
      this.frames = [...this.frames, look].slice(-12);
      if (usable.length) this.looks.push(look);
      const ages = (l) => {
        // (of the clear faces, if there are any: not a child's photo on the wall, or a pattern that only looks a little like a face)
        const here = l.faces.filter((f) => isSomebody(f, now));
        const clear = here.filter((f) => (f.score ?? 1) >= ALONE.minScore);
        const who = clear.length ? clear : here;
        // A photo may not be known as one yet. Beside somebody who has moved by themselves it doesn't count then, and as long as nobody
        // has, only the biggest face does. (Photos on her wall made a woman "look under age", as soon as they had been there for a second)
        const alive = who.filter(isAlive);
        const young = (alive.length ? alive : who.length ? [who.reduce((a, f) => (sizeOf(f) > sizeOf(a) ? f : a))] : []).map((f) => f.young).filter((y) => y != null);
        return young.length ? Math.max(...young) : null;
      };
      while (this.looks.length > LOOKS) if (ages(this.looks.shift()) != null) this.agesBefore++;
      // (per video: two videos are a group chat, not this)
      const count = (l, maybe) => Math.max(0, ...[...new Set(l.faces.map((f) => f.video))].map((v) => peopleIn(l.faces.filter((f) => f.video === v), maybe, this.locked)));
      this.people = this.frames.map((l) => l.people ?? count(l, false));
      this.maybePeople = this.frames.slice(-3).map((l) => l.maybe ?? count(l, true));
      this.lookedMs = now - this.firstFrameAt;
      if (usable.length > 1) {
        const n = this.people[this.people.length - 1];
        // (moved: px, beyond what the camera has. The room fits to that within "±". Then: how much speaks for a person, or against it)
        const way = (w) => (w && w.px != null ? ` moved ${w.px.toFixed(2)}${w.cam == null ? '' : ` (camera ${w.cam.toFixed(1)}${w.rest ? ` ±${w.rest.toFixed(1)}` : ''})`}${w.sum == null ? '' : ` ${w.sum < 0 ? '' : '+'}${w.sum.toFixed(1)}`}${w.alive === false ? ' picture' : ''}` : '');
        this.crowd = [...this.crowd, `${n}: ${usable.map((f) => `${Math.round(f.width)}px s${Math.round(100 * f.score)}${way(f.who)} @${Math.round(f.x ?? 0)},${Math.round(f.y ?? 0)}`).join(' + ')}`].slice(-8);
      }
      if (this.s.onlyAlone !== false && !this.keptByUser) {
        const [w, n] = this.femaleConfirmed ? [ALONE.lockedWindow, ALONE.lockedNeeded] : [ALONE.window, ALONE.needed];
        const recent = this.people.slice(-w);
        if (recent.filter((p) => p >= 2).length >= n) {
          this.decided = { action: 'skip', reason: 'not-alone', people: Math.max(...recent) };
          return this.decided;
        }
      }
      if (usable.some((f) => isPicture(f) && maleScore(f) >= 0.5)) this.manOnWallAt = now;
      const here = usable.filter((f) => !isPicture(f));
      if (!here.length) return null;

      this.lastFaceAt = now;
      const seen = this.keptByUser ? [] : this.looks.map(ages).filter((y) => y != null);
      if (seen.length && ages(this.looks[this.looks.length - 1]) != null) {
        this.youngLooks = seen.slice(-YOUNG.window);
        const n = (this.ageLooks = this.agesBefore + seen.length);
        if (n >= YOUNG.looks && n <= YOUNG.window && !this.withYou && this.youngScore >= (n < YOUNG.window ? YOUNG.sure : YOUNG.skip)) {
          this.decided = { action: 'skip', reason: 'young' };
          return this.decided;
        }
        if (n >= YOUNG.looks && this.youngScore >= YOUNG.doubt) {
          this.mayBeChild = true;
          if (!this.withYou) Object.assign(this, { femaleConfirmed: false, femaleBy: null });
        }
      }
      const faint = here.every((f) => f.score < GHOST.maxScore) && here.every((f) => maleScore(f) >= GHOST.minMale);
      this.faintFaces = faint ? this.faintFaces + 1 : 0;
      if (!faint && this.faceDecides(now)) {
        // a real face is visible: the face decides, not the body
        this.bodyHistory = [];
        this.womanHistory = [];
        this.someone = [];
      }
      if (this.locked) return null; // female confirmed: stay, whatever appears later
      const rule = this.activeRule();
      const keep = Math.max(rule.window, this.rule.window, AFTER_FEMALE.window, FEMALE_CONFIRM.noMaleWithin, FEMALE_CONFIRM.slowFrames) + 1;
      // (all of them again: what was not known a look ago, person or picture, may be known now)
      this.history = this.looks.map((l) => this.judged(l, now)).filter(Boolean).slice(-keep);

      // Rule 1: enough clearly-male frames in the window.
      const recent = this.history.slice(-rule.window);
      const males = recent.filter((f) => f.agreed >= rule.threshold);
      if (males.length >= rule.needed) {
        const confidence = males.reduce((a, f) => a + f.agreed, 0) / males.length;
        this.decided = { action: 'skip', reason: 'male-face', confidence };
        return this.decided;
      }

      // Rule 2: a borderline face that CONSISTENTLY leans male (every frame of window+1 frames
      // above 55 % male, averaging within 10 points of the threshold). Catches men the model is
      // unsure about without letting a single noisy frame trigger a skip.
      const leanN = rule.window + 1;
      const lean = this.history.slice(-leanN);
      if (lean.length >= leanN && lean.every((f) => f.agreed >= LEAN_MIN)) {
        const mean = lean.reduce((a, f) => a + f.agreed, 0) / leanN;
        if (mean >= rule.threshold - LEAN_MARGIN) {
          this.decided = { action: 'skip', reason: 'male-face', confidence: mean };
          return this.decided;
        }
      }

      // Rule 3: the second model alone, see SECOND_SURE.
      const long = this.history.slice(-SECOND_SURE.looks);
      if (long.length >= SECOND_SURE.looks && long.every((f) => f.clear && f.faces.length === 1 && f.faces[0].net != null)) {
        const mean = (k) => averageMale(long.map(({ faces: [f] }) => ({ maleScore: f[k] ?? f.net }))); // (not asked: the face model was sure)
        if (mean('clip') >= SECOND_SURE.clip && mean('net') >= SECOND_SURE.net) {
          this.decided = { action: 'skip', reason: 'male-face', confidence: averageMale(long) };
          return this.decided;
        }
      }

      // Confirmed female (=> never auto-skipped, the lock is permanent): several frames in a row
      // that leave no doubt (or many that merely say female) AND no clearly male frame recently.
      // A man the model flickers on (male, female, male...) is not locked in; he stays watched and
      // the rules above can still skip him.
      if (!this.femaleConfirmed) {
        const run = (n, ok) => this.history.length >= n && this.history.slice(-n).every(ok);
        const mixed = this.history.slice(-FEMALE_CONFIRM.noMaleWithin).some((f) => f.maleScore >= this.s.maleThreshold);
        const n = Math.max(this.rule.needed, FEMALE_CONFIRM.frames);
        const adult = !this.ageCheck || (!this.mayBeChild && this.youngLooks.length >= YOUNG.confirm && this.youngScore < YOUNG.hold);
        if (!mixed && adult && this.alone() && (run(n, (f) => f.female && f.sure) || run(FEMALE_CONFIRM.slowFrames, (f) => f.female))) {
          this.femaleConfirmed = true;
          this.femaleBy = 'face';
          return { action: 'keep', reason: 'female-face' };
        }
      }
      return null;
    }

    /**
     * What one look says about whoever is in front of the camera: in each video the biggest face that isn't a picture. Not the
     * others: photos on the wall, a television, somebody far behind. (Two people next to each other: that's the "not alone" rule;
     * if that is turned off, a man beside them counts here.)
     * @returns { maleScore, agreed, female, sure, clear, faces } or null: nothing, or not known yet who is a picture
     */
    judged(look, now) {
      const who = [];
      for (const v of new Set(look.faces.map((f) => f.video))) {
        const here = look.faces.filter((f) => f.video === v && !isPicture(f));
        if (!here.length) continue;
        const main = here.reduce((a, f) => (sizeOf(f) > sizeOf(a) ? f : a));
        if (isUnknown(main, now)) continue;
        // This one may still be a picture, and there is somebody else, or was a moment ago (a face isn't found in every look): a bigger
        // face (hers? she may sit so still that she seems to be the picture), or a woman's, not much smaller. Then nobody is judged
        // instead of her: only somebody who certainly is no picture, or moves far more than she does
        const more = (a, b) => a.usual >= 0.3 && b.usual != null && a.usual >= 3 * b.usual;
        const her = (f) => f.video === v && f.who !== main.who && (sizeOf(f) > 1.1 * sizeOf(main) || (maleScore(main) >= 0.5 && maleScore(f) < 0.5 && sizeOf(f) >= ALONE.minRatio * sizeOf(main))) && !more(main.who, f.who);
        if (main.who && !main.who.certain && this.looks.some((l) => Math.abs(l.now - look.now) <= 3000 && l.faces.some(her))) continue;
        // (their own face wasn't found this time, only a small one somewhere behind them)
        if (main.who && sizeOf(main) < ALONE.minRatio * this.biggest(v, look.now)) continue;
        who.push(main);
        if (this.s.onlyAlone === false) who.push(...here.filter((f) => f !== main && (!f.who || f.who.alive) && sizeOf(f) >= ALONE.minRatio * sizeOf(main)));
      }
      if (!who.length) return null;
      const scores = who.map(maleScore);
      return {
        maleScore: Math.max(...scores),
        agreed: Math.max(0, ...who.filter(faceSaysMale).map(maleScore)), // the most male face that the face model itself calls male (0: none)
        female: scores.every((sc) => 1 - sc >= this.s.femaleThreshold),
        sure: who.every(surelyFemale),
        clear: who.some((f) => f.score >= GHOST.maxScore), // certainly a face, not a pattern taken for one
        faces: who.map((f) => ({ male: maleScore(f), net: f.pNet, clip: f.pClip, px: Math.round(f.width), score: f.score, dim: !!f.lowLight })),
      };
    }

    /** The biggest face of somebody in this video, within three seconds of then. */
    biggest(video, then) {
      let big = 0;
      for (const l of this.looks) if (Math.abs(l.now - then) <= 3000) for (const f of l.faces) if (f.video === video && f.who && f.who.alive) big = Math.max(big, sizeOf(f));
      return big;
    }

    /** Somebody or a picture: not known yet for the face that counts. (The next look should come soon.) */
    waiting(now) {
      const l = this.looks[this.looks.length - 1];
      return !this.decided && !this.locked && !!l && l.now === this.lastFaceAt && l.faces.some((f) => isUnknown(f, now));
    }

    /** The pictures on their wall, as they were last seen (diagnostics). */
    get pictures() {
      const last = new Map();
      for (const l of this.looks) for (const f of l.faces) if (f.who && f.who.alive === false) last.set(f.who, f);
      return [...last.values()].slice(-6).map((f) => `${Math.round(100 * maleScore(f))} ${Math.round(f.width)}px s${Math.round(100 * f.score)}${f.who.px == null ? '' : ` moved ${f.who.px.toFixed(2)}${f.who.cam == null ? '' : ` (camera ${f.who.cam.toFixed(1)})`}`}`);
    }

    /** Nobody else in her video lately (with onlyAlone off: always). */
    alone() {
      if (this.s.onlyAlone === false) return true;
      const inDoubt = !this.femaleConfirmed && this.lookedMs < ALONE.doubtMs && this.maybePeople.some((p) => p >= 2);
      return !inDoubt && this.people.slice(-3).every((p) => p < 2);
    }

    faceVisible(now) {
      return now - this.lastFaceAt <= this.s.faceMemoryMs;
    }

    /** A face is visible, and not just a faint one that has stayed undecided: the body check has no say. */
    faceDecides(now) {
      return this.faceVisible(now) && this.faintFaces < GHOST.frames;
    }

    /** Should the voice be analysed right now? */
    shouldListenToVoice(now) {
      return (
        !!this.s.voiceEnabled &&
        !this.decided &&
        !this.voiceVerdict && // the FIRST voice decides
        !this.locked &&
        this.framesAnalyzed >= 2 && // we've actually looked at the video for this stranger
        (!this.faceVisible(now) || this.faceUnclear) && // voice only matters while no face is visible, or nothing can be told from it
        this.femaleBy !== 'face' // already confirmed female by face: ignore voice
      );
    }

    /** The face decides right now, but it hasn't for a while: listen all the same, for when it is gone again (see KEEP_VOICE_FRAMES). */
    keepVoice(now) {
      return !!this.s.voiceEnabled && !this.decided && !this.voiceVerdict && !this.locked && !this.femaleConfirmed && this.framesAnalyzed >= KEEP_VOICE_FRAMES && !this.shouldListenToVoice(now);
    }

    /**
     * Feed a voice verdict: from the voice model (CRGA.voiceSays) or, without it, VoiceGenderEstimator.
     * @returns null | {action:'skip', reason:'male-voice'} | {action:'keep', reason:'female-voice'}
     */
    addVoiceVerdict(verdict, now) {
      if (!this.shouldListenToVoice(now)) return null;
      // (a face is visible, but unclear: only a voice that is surely a man's counts)
      if (this.faceVisible(now) && !(verdict.gender === 'male' && maleAgainstLooks(verdict))) return null;
      if (verdict.gender === 'male' && (this.lookedFemale || this.bodyFemale) && !maleAgainstLooks(verdict)) {
        this.voiceHeld = verdict; // keep listening: more of it, or a female voice, decides
        return null;
      }
      this.voiceVerdict = verdict;
      if (verdict.gender === 'female' && this.mayBeChild) return null; // (a child's voice sounds like a woman's)
      if (verdict.gender === 'male') {
        this.decided = { action: 'skip', reason: 'male-voice', confidence: verdict.confidence, f0: verdict.f0 };
        return this.decided;
      }
      if (!this.femaleConfirmed) {
        this.femaleConfirmed = true;
        this.femaleBy = 'voice';
        return { action: 'keep', reason: 'female-voice', f0: verdict.f0 };
      }
      return null;
    }

    /**
     * The voice model hasn't decided (yet): does the voice, together with hair and clothes, make a man (see TOGETHER)? Or is it a
     * deep one for long enough (see DEEP)?
     * @param v { z, seconds: how much voice it has heard, f0 }
     */
    addVoiceLean(v, now) {
      if (!this.shouldListenToVoice(now) || this.faceVisible(now) || this.lookedFemale || this.bodyFemale || this.maybeWoman) return null;
      const l = this.bodyHistory;
      const man = l.reduce((a, p) => a + p, 0) / l.length;
      const looks = l.length >= BODY.window && man >= TOGETHER.man && v.z >= TOGETHER.z && v.seconds >= TOGETHER.seconds && !(v.f0 > TOGETHER.hz);
      const deep = v.z >= DEEP.z && v.seconds >= DEEP.seconds && v.f0 > 0 && v.f0 <= DEEP.hz;
      if (!looks && !deep) return null;
      this.decided = { action: 'skip', reason: 'male-voice', looks, confidence: looks ? man : 1 / (1 + Math.exp(-v.z)), f0: v.f0 };
      return this.decided;
    }

    /**
     * How long "nothing there" must last. Simulated talks with women whose face is hidden
     * (test/sim/talking.mjs, a third of them in very noisy rooms): with 5 s always, 46 % were skipped,
     * mostly in a pause; with 12 s once they have talked, 15 %, and 12 % when you talk too (what is
     * left: a voice lost in the noise). Strangers who send only noise still go after 5-6 s.
     */
    idleMs(lastVoiceAt) {
      const ms = this.s.skipIdleMs;
      const talked = lastVoiceAt > -Infinity;
      if (!ms || !(talked || this.lookedFemale || this.maybeWoman)) return ms;
      return Math.max(ms, this.s.skipIdleTalkedMs ?? 12000, (talked && this.maybeFemaleVoice) || this.maybeWoman ? MAYBE_FEMALE_IDLE_MS : 0);
    }

    /**
     * Nothing on camera and nothing heard for idleMs() => skip.
     * @param since       when this stranger appeared
     * @param lastVoiceAt last time they talked (or you, in a conversation); -Infinity: never yet
     * @param canHear     false if audio can't be analysed (then silence proves nothing)
     */
    checkIdle(now, since, lastVoiceAt, canHear) {
      const ms = this.idleMs(lastVoiceAt);
      if (!ms || this.decided || this.locked || this.framesAnalyzed < 2) return null;
      if (this.s.voiceEnabled && !canHear) return null;
      if (now - Math.max(since, this.firstFrameAt, this.lastFaceAt, this.lastSomeoneAt, lastVoiceAt) < ms) return null;
      this.decided = { action: 'skip', reason: 'idle', seconds: ms / 1000 };
      return this.decided;
    }

    /**
     * Body check result for the whole picture, only while NO face is visible (CLIP: hair, a man in a
     * banyan / vest / shirtless, a woman in a kurti..., or nobody).
     * @param p { man, woman, none } probabilities
     * @returns null | {action:'skip', reason:'male-body', confidence}
     */
    addBodyFrame(p, now) {
      if (this.decided || this.locked || this.s.bodyCheck === false || !p) return null;
      if (this.faceDecides(now)) return null; // (a real face clears the body checks: addFaceFrame)
      this.lastBody = p;
      // a clearly female-looking person is there: she isn't "nobody" (no idle skip)
      if (p.woman >= BODY.presentMin) this.lastSomeoneAt = now;
      this.womanHistory = [...this.womanHistory, p.woman].slice(-BODY.window);
      this.someone = [...this.someone, { ...(p.lean || p), none: p.none }].slice(-SOMEONE.window);
      if (this.lookedFemale) return null; // the face said more than hair and clothes can
      if (now - this.manOnWallAt < WALL_MS) return null; // (it sees the whole picture, and there is a man on the wall)
      this.bodyHistory.push(p.man);
      if (this.bodyHistory.length > BODY.window) this.bodyHistory.shift();
      const thr = this.s.bodyMaleThreshold ?? 0.8;
      const strong = this.bodyHistory.filter((m) => m >= thr);
      if (strong.length >= BODY.needed) {
        this.decided = { action: 'skip', reason: 'male-body', confidence: strong.reduce((a, b) => a + b, 0) / strong.length };
        return this.decided;
      }
      return null;
    }

    /** Body checks so far that looked male (for the panel): { male, needed } */
    bodyProgress() {
      const thr = this.s.bodyMaleThreshold ?? 0.8;
      return { male: this.bodyHistory.filter((m) => m >= thr).length, needed: BODY.needed };
    }

    /** ms left before an idle skip, or null if none is pending. */
    idleRemaining(now, since, lastVoiceAt) {
      const ms = this.idleMs(lastVoiceAt);
      if (!ms || this.decided || this.locked || this.faceVisible(now)) return null;
      return Math.max(0, ms - (now - Math.max(since, this.firstFrameAt, this.lastFaceAt, this.lastSomeoneAt, lastVoiceAt)));
    }

    /**
     * Somebody has left: was it a woman? Only for what is said about it (your own text), so a face that looks more like a
     * woman's than a man's is enough: many leave before the filter is sure. Not somebody who may be a child.
     */
    get seemedFemale() {
      if (this.mayBeChild || (this.youngLooks.length && this.youngScore >= YOUNG.hold)) return false;
      if (this.femaleConfirmed && (this.femaleBy === 'face' || this.femaleBy === 'voice')) return true;
      const h = this.history.filter((f) => f.clear);
      return h.length > 0 && averageMale(h) < 0.5;
    }

    /** The last frames say female, but not clearly enough to protect her for good yet. */
    get leansFemale() {
      const l = this.history.slice(-FEMALE_CONFIRM.frames);
      return !this.femaleConfirmed && l.length >= FEMALE_CONFIRM.frames && l.every((f) => f.female);
    }

    /** Undecided for a while, and on average they look female: the user should have a look (see MAYBE). */
    get maybeFemale() {
      const h = this.history;
      if (this.locked || this.femaleConfirmed || this.decided || h.length < MAYBE.frames || h.filter((f) => f.clear).length < h.length / 2) return false;
      return averageMale(h) < MAYBE.male;
    }

    /** A face, but still undecided after a while, and not a female looking one (see UNCLEAR_FACE). */
    get faceUnclear() {
      return !this.locked && !this.femaleConfirmed && !this.decided && this.history.length >= UNCLEAR_FACE.frames && averageMale(this.history) >= UNCLEAR_FACE.male;
    }

    /** The face seen so far looked female (see LOOKED_FEMALE_FRAMES). */
    get lookedFemale() {
      const h = this.history.filter((f) => f.clear);
      return h.length >= LOOKED_FEMALE_FRAMES && averageMale(h) < MAYBE.male;
    }

    /** Hair and clothes look like a woman's: in at least two and half of the last body checks. */
    get bodyFemale() {
      const h = this.womanHistory;
      return h.filter((p) => p >= BODY.presentMin).length >= Math.max(2, h.length / 2);
    }

    /** No face to be seen, but somebody is there who looks more like a woman than a man (see SOMEONE). */
    get maybeWoman() {
      const l = this.someone;
      if (l.length < SOMEONE.looks) return false;
      const mean = (k) => l.reduce((a, p) => a + p[k], 0) / l.length;
      return mean('none') < SOMEONE.none && mean('woman') > mean('man');
    }

    /** Short machine-readable state for the HUD. */
    summary(now) {
      if (this.decided) return 'skip';
      if (this.keptByUser) return 'kept-by-user';
      if (this.femaleConfirmed && this.looksYoung) return 'looks-young';
      if (this.femaleConfirmed) return this.femaleBy === 'voice' ? 'female-voice' : 'female-face';
      if (this.faceDecides(now)) return 'checking-face';
      return 'no-face';
    }
  }

  const GROUP_QUICK_MS = 600;
  /**
   * Two or more strangers' videos are on the page: a group chat, or the old stranger still there for a
   * moment while the next one appears? Tells them apart by whether every video goes on delivering
   * pictures: then it's a group after 0.6 s. When a chat ends, its last picture stands still, and the
   * one you or the filter just skipped may take a moment to go: that takes `slowMs` (settings.groupConfirmMs).
   */
  class GroupWatch {
    constructor() {
      this.since = null; // when the last one of these videos appeared
      this.videos = new Map();
    }
    reset() {
      this.since = null;
      this.videos.clear();
    }
    /**
     * Call it again and again with the videos on the page.
     * @param videos [{ id, frames: pictures delivered so far, leaving: just skipped }]
     * @returns is this a group chat?
     */
    look(videos, now, slowMs) {
      if (videos.length < 2) {
        this.reset();
        return false;
      }
      // somebody new: only from now on are these people together (the others may be from the chat before)
      if (this.since == null || videos.some((v) => !this.videos.has(v.id))) this.since = now;
      for (const id of [...this.videos.keys()]) if (!videos.some((v) => v.id === id)) this.videos.delete(id);
      let running = true;
      for (const v of videos) {
        let k = this.videos.get(v.id);
        if (!k) this.videos.set(v.id, (k = { at: now, first: v.frames, last: v.frames, movedAt: -Infinity }));
        if (v.frames > k.last) Object.assign(k, { last: v.frames, movedAt: now });
        if (v.leaving || k.last - k.first < 3 || now - k.movedAt > 350 || now - k.at < GROUP_QUICK_MS) running = false;
      }
      return now - this.since >= (running ? GROUP_QUICK_MS : slowMs);
    }
    /** This one's picture stands still: probably gone. */
    still(id, now) {
      const k = this.videos.get(id);
      return !!k && now - Math.max(k.at, k.movedAt) > 350;
    }
    /** Still too early to say. */
    waiting(now) {
      return this.since != null && now - this.since < GROUP_QUICK_MS + 150;
    }
  }
  CRGA.GroupWatch = GroupWatch;

  const PITCH_ONLY_MS = 8000;
  /**
   * When did they last talk? Asked again and again while no face is visible; the answer goes into
   * checkIdle ("nobody there"). The speech model (stranger-ear.js) knows best. What only has the pitch of
   * a voice may be music or an engine, but also someone humming: it counts for a few seconds from the
   * start and after real speech, or all the time while the model isn't running.
   * @param last   the answer so far (-Infinity: never)
   * @param pitch  a syllable was just found by its pitch
   * @param ear    { working, since: listening since, heardAt: last speech } or null
   * @param from   when this stranger came
   */
  CRGA.talkedAt = function talkedAt(last, now, pitch, ear, from) {
    if (ear && ear.heardAt >= from) last = Math.max(last, ear.heardAt);
    if (pitch && (!ear || !ear.working || now - Math.max(from, ear.since, ear.heardAt) < PITCH_ONLY_MS)) last = now;
    return last;
  };

  CRGA.maleScore = maleScore;
  CRGA.surelyFemale = surelyFemale;
  CRGA.PartnerJudge = PartnerJudge;
  CRGA.peopleIn = peopleIn;
  CRGA.clearFaces = clearFaces;
  CRGA.movingFaces = movingFaces;
  CRGA.isPicture = isPicture;
  CRGA.isSomebody = isSomebody;
  CRGA.isAlive = isAlive;
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
