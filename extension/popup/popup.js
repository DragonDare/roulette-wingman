/* global CRGA */
const $ = (id) => document.getElementById(id);
let settings;
let tabId = null;
let onSite = false;

async function save(patch) {
  settings = await CRGA.saveSettings(patch);
  paint();
}

/** The text of "Copy diagnostics": valid JSON, but every chat (they are many) on one line of its own. */
function asText(d) {
  const rows = [];
  const oneLineEach = (_key, v) => (Array.isArray(v) && v.some((x) => x && typeof x === 'object') ? v.map((x) => `\u0000${rows.push(JSON.stringify(x)) - 1}`) : v);
  return JSON.stringify(d, oneLineEach, 1).replace(/"\\u0000(\d+)"/g, (_, i) => rows[i]);
}

function paint() {
  $('enabled').checked = settings.enabled;
  for (const b of $('strictness').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === settings.strictness);
  $('maleThreshold').value = settings.maleThreshold;
  $('maleThresholdOut').textContent = `${Math.round(settings.maleThreshold * 100)}%`;
  $('voiceEnabled').checked = settings.voiceEnabled;
  $('voiceThresholdHz').value = settings.voiceThresholdHz;
  $('voiceThresholdHz').disabled = !settings.voiceEnabled;
  $('voiceThresholdOut').textContent = `${settings.voiceThresholdHz} Hz`;
  $('wordEnabled').checked = settings.wordEnabled !== false;
  $('skipKey').value = settings.skipKey;
  $('alertSound').checked = settings.alertSound !== false;
  $('alertFlash').checked = settings.alertFlash !== false;
  $('alertSite').checked = settings.alertSite !== false;
  if (document.activeElement !== $('leftText')) $('leftText').value = settings.leftText || ''; // (not while you type)
  $('sayWhenLeft').checked = settings.sayWhenLeft === true;
  $('showHud').checked = settings.showHud;
  $('showBoxes').checked = settings.showBoxes;
  $('detector').value = settings.detector;
  $('genderModel').value = settings.genderModel;
  $('lockAfterFemale').checked = settings.lockAfterFemale;
  $('skipGroups').checked = settings.skipGroups;
  $('onlyAlone').checked = settings.onlyAlone !== false;
  $('bodyCheck').checked = settings.bodyCheck !== false;
  $('faceTiebreak').checked = settings.faceTiebreak !== false;
  $('skipIdle').value = settings.skipIdleMs;
}

const WORDS = [
  { id: 'skip', key: 'skipWord', name: 'skip word', status: 'wordStatus', teach: 'teachWord', forget: 'forgetWord' },
  { id: 'pause', key: 'pauseWord', name: 'pause word', status: 'pauseWordStatus', teach: 'teachPauseWord', forget: 'forgetPauseWord' },
];
async function paintWord() {
  const saved = await chrome.storage.local.get(WORDS.map((w) => w.key));
  for (const w of WORDS) {
    const t = saved[w.key];
    const Name = w.name[0].toUpperCase() + w.name.slice(1);
    $(w.status).textContent = t ? `${Name}: taught ${new Date(t.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}. Say it during a chat to ${w.id}.` : `${Name}: not set yet.${onSite ? '' : ' Open chatroulette.com to teach it.'}`;
    $(w.teach).textContent = `${t ? 'Change' : 'Teach'} ${w.name}`;
    $(w.forget).hidden = !t;
  }
  const { skipWord } = saved;
  $('twiceRow').hidden = !skipWord;
  // (as word-spotter.js does: your choice, else what was found out when you taught it)
  if (skipWord) $('wordTwice').checked = skipWord.twice ?? skipWord.everyday !== false;
}

async function paintStats() {
  const s = await CRGA.loadStats();
  $('sMales').textContent = s.males;
  $('sFemales').textContent = s.females;
  $('sUnclear').textContent = s.unclear;
  $('sGroups').textContent = s.groups;
  $('since').textContent = s.since ? `· since ${new Date(s.since).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '· all time';
  $('skipBreakdown').textContent = `Skipped automatically: ${s.skippedFace} by face, ${s.skippedBody || 0} by body (face hidden), ${s.skippedVoice} by voice, ${s.skippedGroup} group chats, ${s.skippedIdle} silent/no face, ${s.skippedYoung || 0} looked under age.`;
}

function send(type, more) {
  if (tabId == null) return Promise.resolve(null);
  return chrome.tabs.sendMessage(tabId, { type, ...more }).catch(() => null);
}

async function refreshTabStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab ? tab.id : null;
  let host = '';
  try {
    host = new URL(tab.url).hostname;
  } catch (_) {
    /* no access to url => not a chatroulette tab */
  }
  onSite = /(^|\.)chatroulette\.com$/.test(host);
  for (const id of ['teach', 'teachWord', 'teachPauseWord', 'highlight', 'skipNow', 'copyDiag', 'testAlert']) $(id).disabled = !onSite;
  if (!onSite) {
    $('pageStatus').textContent = 'Open chatroulette.com to use it';
    $('nextStatus').textContent = 'Available on chatroulette.com.';
    return;
  }
  const st = await send('crga-status');
  if (!st) {
    $('pageStatus').textContent = 'Reload the Chatroulette tab to activate';
    $('nextStatus').textContent = 'The page was open before the extension was installed: reload it.';
    return;
  }
  const phase = { waiting: 'waiting for a video chat', loading: 'loading model…', active: 'watching', cooldown: 'skipping…', error: 'error' }[st.phase] || st.phase;
  $('pageStatus').textContent = settings.enabled && st.paused ? 'Paused for one person, then on again' : settings.enabled ? `Active · ${phase}${st.backend ? ` · ${st.backend}` : ''}` : 'Off';
  if (st.taught) {
    $('nextStatus').textContent = `Using the button you taught: "${st.taught.text || st.taught.selector}"${st.nextButtonFound ? '' : ' (not visible right now)'}`;
  } else if (st.nextButtonFound) {
    $('nextStatus').textContent = `Auto-detected: "${st.nextButtonText}". If that's wrong, teach it.`;
  } else {
    $('nextStatus').textContent = 'Not found yet. Start a chat, then click "Teach Next button" and click the site\'s Next button once.';
  }
  $('forget').hidden = !st.taught;
}

// Mac keyboards: Chrome's Alt is the Option key
const MAC = /Mac/.test(navigator.platform || navigator.userAgent);
const KEY = (k) => (MAC ? `⌥ Option+Shift+${k}` : `Alt+Shift+${k}`);

async function init() {
  $('keysInfo').textContent = `${KEY('G')}: pause for this person · ${KEY('K')}: keep this person.`;
  document.querySelectorAll('.kKeep').forEach((el) => (el.textContent = KEY('K')));
  settings = await CRGA.loadSettings();
  paint();
  paintStats();
  refreshTabStatus().then(paintWord);

  $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked, offAt: e.target.checked ? 0 : Date.now() }).then(refreshTabStatus));
  $('strictness').addEventListener('click', (e) => {
    const v = e.target.dataset && e.target.dataset.v;
    if (v) save({ strictness: v });
  });
  // sliders: live label while dragging, save on release (storage.sync has write quotas)
  $('maleThreshold').addEventListener('input', (e) => ($('maleThresholdOut').textContent = `${Math.round(e.target.value * 100)}%`));
  $('maleThreshold').addEventListener('change', (e) => save({ maleThreshold: parseFloat(e.target.value) }));
  $('voiceEnabled').addEventListener('change', (e) => save({ voiceEnabled: e.target.checked }));
  $('voiceThresholdHz').addEventListener('input', (e) => ($('voiceThresholdOut').textContent = `${e.target.value} Hz`));
  $('voiceThresholdHz').addEventListener('change', (e) => save({ voiceThresholdHz: parseInt(e.target.value, 10) }));
  $('skipKey').addEventListener('change', (e) => save({ skipKey: e.target.value }));
  $('alertSound').addEventListener('change', (e) => save({ alertSound: e.target.checked }));
  $('alertFlash').addEventListener('change', (e) => save({ alertFlash: e.target.checked }));
  $('alertSite').addEventListener('change', (e) => save({ alertSite: e.target.checked }));
  // (saved with every letter: the popup closes as soon as you click anywhere else, and then it's too late. At most 40
  // letters, and Chrome allows 120 saves a minute)
  $('leftText').addEventListener('input', (e) => save({ leftText: e.target.value.trim() }).catch(() => {}));
  $('leftText').addEventListener('change', (e) => save({ leftText: e.target.value.trim() }).catch(() => {}));
  const line = CRGA.createLine();
  $('sayWhenLeft').addEventListener('change', (e) => {
    save({ sayWhenLeft: e.target.checked });
    line.stop();
    if (!e.target.checked || line.say({ volume: settings.sayVolume })) return;
    $('alertStatus').hidden = false;
    $('alertStatus').textContent = 'This computer has no English voice of its own, so it will stay quiet.';
  });
  $('testAlert').addEventListener('click', async () => {
    const r = await send('crga-test-alert');
    const say = $('alertStatus');
    say.hidden = false;
    if (!r) say.textContent = 'No answer from the page: reload the Chatroulette tab.';
    else if (!settings.alertSound && !settings.alertFlash) say.textContent = 'Both are turned off.';
    else if (settings.alertSound && r.audio !== 'running') say.textContent = 'Chrome blocks the sound until you have clicked on the Chatroulette page once. Click it, then test again.';
    else say.textContent = settings.alertSound ? 'Heard nothing? Turn up the volume of this computer.' : 'The page should be pulsing green now.';
  });
  $('showHud').addEventListener('change', (e) => save({ showHud: e.target.checked }));
  $('showBoxes').addEventListener('change', (e) => save({ showBoxes: e.target.checked }));
  $('detector').addEventListener('change', (e) => save({ detector: e.target.value }));
  $('genderModel').addEventListener('change', (e) => save({ genderModel: e.target.value }));
  $('lockAfterFemale').addEventListener('change', (e) => save({ lockAfterFemale: e.target.checked }));
  $('skipGroups').addEventListener('change', (e) => save({ skipGroups: e.target.checked }));
  $('onlyAlone').addEventListener('change', (e) => save({ onlyAlone: e.target.checked }));
  $('bodyCheck').addEventListener('change', (e) => save({ bodyCheck: e.target.checked }));
  $('faceTiebreak').addEventListener('change', (e) => save({ faceTiebreak: e.target.checked }));
  $('skipIdle').addEventListener('change', (e) => save({ skipIdleMs: parseInt(e.target.value, 10) }));
  $('copyDiag').addEventListener('click', async () => {
    const d = await send('crga-diagnostics');
    const text = asText(d || { error: 'no answer from the page: reload the Chatroulette tab' });
    try {
      await navigator.clipboard.writeText(text);
      $('copyDiag').textContent = 'Copied ✓';
    } catch (_) {
      $('copyDiag').textContent = 'Copy failed';
    }
    setTimeout(() => ($('copyDiag').textContent = 'Copy diagnostics'), 2000);
  });

  $('resetStats').addEventListener('click', async () => {
    await CRGA.saveStats({ ...CRGA.DEFAULT_STATS, since: Date.now() });
    paintStats();
  });
  $('teach').addEventListener('click', async () => {
    await send('crga-teach');
    window.close(); // get the popup out of the way so you can click the site's button
  });
  $('wordTwice').addEventListener('change', async (e) => {
    const { skipWord } = await chrome.storage.local.get('skipWord');
    if (skipWord) await chrome.storage.local.set({ skipWord: { ...skipWord, twice: e.target.checked } });
  });
  $('wordEnabled').addEventListener('change', (e) => save({ wordEnabled: e.target.checked }));
  for (const w of WORDS) {
    $(w.teach).addEventListener('click', async () => {
      const r = await send('crga-teach-word', { word: w.id });
      if (r) window.close(); // the instructions appear on the page
      else $(w.status).textContent = 'No answer from the page: reload the Chatroulette tab.';
    });
    $(w.forget).addEventListener('click', async () => {
      await chrome.storage.local.remove(w.key);
      paintWord();
    });
  }
  $('highlight').addEventListener('click', async () => {
    await send('crga-highlight-next');
    window.close();
  });
  $('skipNow').addEventListener('click', async () => {
    const r = await send('crga-skip-now');
    $('nextStatus').textContent = r && r.ok ? `Pressed: ${r.how}` : 'No Next button found. Teach it first.';
  });
  $('forget').addEventListener('click', async () => {
    await send('crga-forget-next');
    refreshTabStatus();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.stats) paintStats();
  });
}

init();
fetch(chrome.runtime.getURL('build.json'), { cache: 'no-store' })
  .then((r) => r.json())
  .then((j) => ($('buildInfo').textContent = `v${chrome.runtime.getManifest().version} · build ${j.build}`))
  .catch(() => ($('buildInfo').textContent = `v${chrome.runtime.getManifest().version}`));
