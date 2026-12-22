/* Service worker: keyboard shortcut, toolbar badge, and live self-update for developer builds. */
importScripts('src/shared/settings.js', 'src/shared/build.js');

function updateBadge(enabled) {
  chrome.action.setBadgeText({ text: enabled ? '' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
}

/**
 * After the extension is reloaded (e.g. new code arrived via `git pull`), open Chatroulette tabs
 * still run the old content scripts, which can no longer talk to the extension. Inject the new
 * ones straight away so you don't have to reload the page (and lose the current chat).
 * The MAIN-world page hook is not re-injected: the one already in the page keeps working.
 */
async function reinjectIntoOpenTabs() {
  // the manifest as it is on disk now (new content-script files arrive without a reload);
  // getManifest() is the one this service worker was started with
  const fresh = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })
    .then((r) => r.json())
    .catch(() => null);
  const isolated = (m) => m && (m.content_scripts || []).find((c) => !c.world || c.world === 'ISOLATED');
  const cs = isolated(fresh) || isolated(chrome.runtime.getManifest());
  if (!cs || !chrome.scripting) return;
  const tabs = await chrome.tabs.query({ url: ['*://chatroulette.com/*', '*://*.chatroulette.com/*'] });
  const report = { at: Date.now(), tabs: tabs.length, errors: [] };
  for (const tab of tabs) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: cs.js });
    } catch (e) {
      report.errors.push(String((e && e.message) || e));
      console.warn('re-inject failed, reloading tab', tab.id, e);
      chrome.tabs.reload(tab.id).catch(() => {});
    }
  }
  await chrome.storage.local.set({ lastReinject: report });
}

// After a self-update reload: put the new code into the open tabs. (A flag rather than
// onInstalled, which Chrome doesn't fire for every kind of reload.)
chrome.storage.local.get('reinjectPending').then(({ reinjectPending }) => {
  if (!reinjectPending) return;
  chrome.storage.local.remove('reinjectPending');
  reinjectIntoOpenTabs();
});

chrome.runtime.onInstalled.addListener(async (details) => {
  const s = await CRGA.loadSettings();
  await chrome.storage.sync.set({ settings: s }); // persist defaults (and any new keys after updates)
  // upgrade counters from older versions (your existing numbers carry over)
  const st = await CRGA.loadStats();
  await CRGA.saveStats({ ...st, since: st.since || Date.now() });
  updateBadge(s.enabled);
  // first install / manual reload in chrome://extensions: activate in tabs that are already open
  if ((details.reason === 'update' || details.reason === 'install')) {
    const { reinjectPending } = await chrome.storage.local.get('reinjectPending');
    if (!reinjectPending) reinjectIntoOpenTabs();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  updateBadge((await CRGA.loadSettings()).enabled);
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'toggle-filter') {
    const s = await CRGA.loadSettings();
    await CRGA.saveSettings({ enabled: !s.enabled });
  }
  if (command === 'keep-stranger') {
    const t = tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (t && t.id != null) chrome.tabs.sendMessage(t.id, { type: 'crga-keep' }).catch(() => {});
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.settings && changes.settings.newValue) updateBadge(changes.settings.newValue.enabled);
});

// A content script noticed newer code on disk (build.json changed, e.g. after `git pull`).
//  - only content-script code changed: inject the new files into the open tabs (no reload at all)
//  - the manifest or this background script changed: reload the whole extension
let reloading = false;
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'crga-update' || reloading) return;
  if (msg.core && msg.core === CRGA.CORE) {
    reinjectIntoOpenTabs();
    return;
  }
  reloading = true;
  chrome.storage.local.set({ reinjectPending: Date.now() }).then(() => chrome.runtime.reload());
});
