/*
 * Settings shared by the content scripts, the popup and the background worker.
 * Also loadable from Node (unit tests) - nothing here touches `chrome` at load time.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  CRGA.DEFAULT_SETTINGS = Object.freeze({
    enabled: true, // the popup's switch. (The panel's Pause is for one person: main.js)
    offAt: 0, // when the popup last turned it off (tells that from the keyboard shortcut)

    // ---- Face rules ----
    // How much evidence is needed before skipping on a male face.
    //   instant  : 1 male frame
    //   balanced : 2 of the last 3 frames that contain a face (~1 second)
    //   careful  : 5 of the last 6 frames that contain a face (~2 seconds)
    strictness: 'balanced',
    maleThreshold: 0.75, // a face counts as male when P(male) >= this
    femaleThreshold: 0.6, // a face counts as female when P(female) >= this
    minDetectionScore: 0.5, // ignore weak face detections
    lowLightMinDetectionScore: 0.4, // ...but accept slightly weaker ones in a dim picture
    minFaceSize: 36, // px, in the 640px analysis frame (tiny faces far away aren't judged; whether somebody is there, the whole picture says)
    detector: 'yunet', // 'yunet' (best on blurry / dark / small faces) | 'ssd' (classic) | 'tiny' (fast, for slow PCs)
    genderModel: 'crga', // 'crga' (tuned: Indian faces, distance, low light) | 'faceapi' (original)
    analysisIntervalMs: 250,
    faceMemoryMs: 1200, // a face seen within this window still counts as "face visible"
    // Once a stranger is confirmed female: true = never auto-skip them (you skip by hand if a man
    // shows up later); false = keep watching and skip if a man appears.
    lockAfterFemale: true,

    // ---- Voice rules (only used while no face is visible) ----
    voiceEnabled: true,
    voiceThresholdHz: 165, // median pitch below => male, above => female
    voiceMarginHz: 12, // pitches within +-margin of the threshold need more speech to decide
    voiceMinSeconds: 0.6, // voiced speech needed for a verdict
    voiceMaxSeconds: 2.0, // after this much speech, decide even inside the margin

    // ---- Body check (only while no face is visible) ----
    bodyCheck: true, // a man hiding his face (banyan / vest / shirtless...) => skip
    faceTiebreak: true, // unsure face: a second model also looks at hair, clothes and shoulders
    bodyMaleThreshold: 0.8, // P(man) a body check needs to count as male

    // ---- Nothing there ----
    skipIdleMs: 5000, // no face on camera and no voice heard for this long => skip (0 = never). Chosen in the popup
    // ...but someone who has talked is there, and pauses or listens to you: then this long
    skipIdleTalkedMs: 12000,

    // ---- Group chats ----
    skipGroups: true, // 2+ strangers on screen (3-person chat) => skip, whatever their gender
    onlyAlone: true, // 2+ people in the stranger's own video (friends together, or somebody further back in the room; once you are with her only somebody next to her) => skip
    groupConfirmMs: 1500, // the group must be on screen this long if it could still be a switch to the next stranger (else 0.6 s: GroupWatch)

    // ---- Skip word and pause word (taught by saying them three times; only features are kept, in this browser) ----
    wordEnabled: true,

    // ---- A woman is on screen: call you over (you may be looking at another computer) ----
    alertSound: true, // chime, up to 3 times
    alertFlash: true, // the whole page pulses green
    // The filter can't go on by itself (Next doesn't work, or nobody has come for nobodyMs although you
    // didn't stop it: the site may ask something): the same call, but amber, lower and only twice
    alertSite: true,
    nobodyMs: 60000,
    undecidedMs: 60000, // the same for somebody the filter still can't decide about after so long
    leftText: '', // your own words for "They skipped you", when it was a woman ('': those)
    sayWhenLeft: false, // a woman has skipped you: the computer says "She wasn't worth it" (say.js)
    sayVolume: 1,

    // ---- Skipping ----
    skipKey: '', // optional extra key to send on skip: '', 'Escape', 'ArrowRight', 'F9', ...
    postSkipCooldownMs: 1500,

    // ---- UI ----
    showHud: true,
    showBoxes: true,
  });

  CRGA.STRICTNESS = Object.freeze({
    instant: Object.freeze({ window: 1, needed: 1 }),
    balanced: Object.freeze({ window: 3, needed: 2 }),
    careful: Object.freeze({ window: 6, needed: 5 }),
  });

  // Once a stranger has been confirmed female we keep watching for males (someone
  // walking into frame), but demand stronger evidence so that a long conversation
  // isn't cut short by an occasional misclassified frame.
  CRGA.AFTER_FEMALE_RULE = Object.freeze({ window: 6, needed: 5, minThreshold: 0.85 });

  // All-time counters (chrome.storage.local). males/females/unclear count each stranger once;
  // skippedFace/skippedVoice count successful automatic skips.
  CRGA.DEFAULT_STATS = Object.freeze({
    males: 0,
    females: 0,
    unclear: 0,
    groups: 0,
    skippedFace: 0,
    skippedVoice: 0,
    skippedBody: 0,
    skippedGroup: 0,
    skippedIdle: 0,
    skippedYoung: 0,
    since: null,
  });

  /** Upgrade counters saved by v1.0 (femalesKept/partners) to the current shape. */
  CRGA.migrateStats = function migrateStats(raw) {
    const s = { ...CRGA.DEFAULT_STATS, ...(raw || {}) };
    if (raw && raw.males == null) s.males = (raw.skippedFace || 0) + (raw.skippedVoice || 0);
    if (raw && raw.females == null && raw.femalesKept != null) s.females = raw.femalesKept;
    delete s.femalesKept;
    delete s.partners;
    return s;
  };

  /**
   * Saved settings -> current shape. Settings saved by an older version keep the user's choices,
   * except where a default changed for everyone:
   *   rev 2: the YuNet face detector replaces SSD ('ssd' was the old default; 'tiny' is kept).
   *   rev 3: nobody there = 5 s instead of 10 s (0 = turned off is kept).
   */
  CRGA.SETTINGS_REV = 3;
  CRGA.migrateSettings = function migrateSettings(raw) {
    const s = { ...CRGA.DEFAULT_SETTINGS, ...(raw || {}) };
    const rev = (raw && raw.settingsRev) || 0;
    if (rev < 2 && s.detector === 'ssd') s.detector = 'yunet';
    if (rev < 3 && s.skipIdleMs === 10000) s.skipIdleMs = CRGA.DEFAULT_SETTINGS.skipIdleMs;
    s.settingsRev = CRGA.SETTINGS_REV;
    return s;
  };

  CRGA.loadSettings = async function loadSettings() {
    const { settings } = await chrome.storage.sync.get('settings');
    return CRGA.migrateSettings(settings);
  };

  CRGA.saveSettings = async function saveSettings(patch) {
    const next = { ...(await CRGA.loadSettings()), ...patch };
    await chrome.storage.sync.set({ settings: next });
    return next;
  };

  CRGA.loadStats = async function loadStats() {
    const { stats } = await chrome.storage.local.get('stats');
    return CRGA.migrateStats(stats);
  };

  /** Add deltas to the stored counters (read-modify-write, so several tabs can't overwrite each other). */
  CRGA.addStats = async function addStats(deltas) {
    const s = await CRGA.loadStats();
    for (const [k, d] of Object.entries(deltas)) s[k] = Math.max(0, (s[k] || 0) + d);
    if (!s.since) s.since = Date.now();
    await chrome.storage.local.set({ stats: s });
    return s;
  };

  CRGA.saveStats = async function saveStats(stats) {
    await chrome.storage.local.set({ stats });
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
