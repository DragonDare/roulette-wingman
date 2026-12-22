/*
 * Runs in the PAGE's JavaScript world at document_start (before the site's own code).
 *
 * It only observes; it never changes what the site does:
 *  - getUserMedia()  -> remembers YOUR camera/mic track ids, so we never analyse your own video.
 *  - RTCPeerConnection 'track' events -> remembers the STRANGER's track ids.
 * The ids are posted to the extension's content script (isolated world) via window.postMessage.
 */
(() => {
  if (window.__crgaPageHook) return;
  window.__crgaPageHook = true;

  const localIds = new Set();
  const remoteIds = new Set();
  let remoteGen = 0;
  let mic = null; // which microphone the site uses (the skip word listens to the same one)
  const post = (msg) => {
    try {
      window.postMessage({ __crga: 'page', ...msg }, '*');
    } catch (_) {
      /* ignore */
    }
  };

  // --- your own camera / microphone ---
  const md = navigator.mediaDevices;
  if (md && typeof md.getUserMedia === 'function') {
    const origGUM = md.getUserMedia;
    md.getUserMedia = function getUserMedia(...args) {
      return origGUM.apply(this, args).then((stream) => {
        try {
          stream.getTracks().forEach((t) => localIds.add(t.id));
          const a = stream.getAudioTracks()[0];
          if (a) mic = a.getSettings().deviceId || mic;
          post({ type: 'local-tracks', localIds: [...localIds], mic });
        } catch (_) {
          /* ignore */
        }
        return stream;
      });
    };
  }

  // --- the stranger's media (WebRTC) ---
  const OrigPC = window.RTCPeerConnection;
  if (typeof OrigPC === 'function') {
    const Hooked = new Proxy(OrigPC, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        try {
          pc.addEventListener('track', (ev) => {
            const t = ev.track;
            if (!t) return;
            remoteIds.add(t.id);
            remoteGen++;
            post({ type: 'remote-track', id: t.id, kind: t.kind, gen: remoteGen });
          });
        } catch (_) {
          /* ignore */
        }
        return pc;
      },
    });
    window.RTCPeerConnection = Hooked;
    if (window.webkitRTCPeerConnection === OrigPC) window.webkitRTCPeerConnection = Hooked;
  }

  // The content script may load after events were posted: let it ask for the full state.
  window.addEventListener('message', (e) => {
    if (e.source === window && e.data && e.data.__crga === 'iso' && e.data.type === 'sync') {
      post({ type: 'state', localIds: [...localIds], remoteIds: [...remoteIds], gen: remoteGen, mic });
    }
  });
})();
