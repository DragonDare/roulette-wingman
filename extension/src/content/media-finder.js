/*
 * Finds the STRANGER's video (and audio) on the page, never your own camera preview.
 *
 * Priority:
 *  1. Tracks that arrived through WebRTC (reported by page-hook.js) => definitely the stranger.
 *  2. Otherwise, heuristics: skip tracks from your camera (getUserMedia ids / deviceId),
 *     prefer large, unmuted, non-mirrored videos.
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const state = { localIds: new Set(), remoteIds: new Set(), remoteGen: 0, mic: null, onRemote: null }; // onRemote(): a stranger's track has just arrived

  const onPage = (e) => {
    if (e.source !== window || !e.data || e.data.__crga !== 'page') return;
    const d = e.data;
    (d.localIds || []).forEach((id) => state.localIds.add(id));
    (d.remoteIds || []).forEach((id) => state.remoteIds.add(id));
    if (d.type === 'remote-track' && d.id) {
      state.remoteIds.add(d.id);
      if (state.onRemote) state.onRemote();
    }
    if (typeof d.mic === 'string') state.mic = d.mic;
    if (typeof d.gen === 'number') state.remoteGen = Math.max(state.remoteGen, d.gen);
  };
  window.addEventListener('message', onPage);
  window.postMessage({ __crga: 'iso', type: 'sync' }, '*');

  const isStream = (o) => !!o && typeof o.getVideoTracks === 'function' && typeof o.getAudioTracks === 'function';

  function isLocalTrack(t) {
    if (state.localIds.has(t.id)) return true;
    if (state.remoteIds.has(t.id)) return false;
    try {
      const s = t.getSettings ? t.getSettings() : null;
      if (s && s.deviceId) return true; // camera / mic tracks carry a deviceId, WebRTC tracks don't
    } catch (_) {
      /* ignore */
    }
    return false;
  }

  // Media elements, including inside shadow roots (the scan is throttled). Always scanned: one
  // stranger's video may sit in the page itself and the second one's in a component.
  let shadowHosts = []; // [{el, sr}]
  function shadowOf(el) {
    try {
      return el.shadowRoot || (chrome.dom && el instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(el) : null);
    } catch (_) {
      return null;
    }
  }
  let lastShadowScan = 0;
  function collect(selector) {
    const out = Array.from(document.querySelectorAll(selector));
    const now = performance.now();
    if (now - lastShadowScan > 3000) {
      lastShadowScan = now;
      shadowHosts = [];
      const scan = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (el.hasAttribute('data-crga-ui')) continue;
          const sr = shadowOf(el);
          if (!sr) continue;
          shadowHosts.push({ el, sr });
          scan(sr);
        }
      };
      scan(document);
    }
    for (const { el, sr } of shadowHosts) if (el.isConnected) out.push(...sr.querySelectorAll(selector));
    return out;
  }

  function isMirrored(el) {
    const t = getComputedStyle(el).transform;
    if (!t || t === 'none') return false;
    const m = t.match(/^matrix\(([^,]+)/);
    return !!m && parseFloat(m[1]) < 0;
  }

  /**
   * Every stranger video on the page, best first. One entry per distinct video track (sites often
   * show the same stream twice, e.g. a blurred background copy), so 2+ entries = a group chat.
   * @returns [{video, stream, track, known}]
   */
  function findRemoteVideos() {
    const vids = collect('video');
    const candidates = [];
    for (const v of vids) {
      const s = v.srcObject;
      if (!isStream(s)) continue; // live chats use MediaStreams; ignore promo/background videos
      const track = s.getVideoTracks().find((t) => t.readyState === 'live');
      if (!track) continue;
      candidates.push({ video: v, stream: s, track, known: state.remoteIds.has(track.id) });
    }
    const anyKnown = candidates.some((c) => c.known);
    const byTrack = new Map();
    for (const c of candidates) {
      if (anyKnown && !c.known) continue;
      if (!c.known && isLocalTrack(c.track)) continue;
      const r = c.video.getBoundingClientRect();
      if (r.width < 60 || r.height < 45) continue;
      let score = r.width * r.height;
      if (c.known) score += 1e9;
      if (!c.video.muted) score += 1e6;
      if (isMirrored(c.video)) score -= 1e6;
      if (c.video.videoWidth > 0) score += 1e5;
      c.score = score;
      const prev = byTrack.get(c.track.id);
      if (!prev || score > prev.score) byTrack.set(c.track.id, c); // keep the biggest copy of each stream
    }
    const list = [...byTrack.values()].sort((a, b) => b.score - a.score);
    if (list.length < 2) return list;
    // A copy of the same stranger (e.g. a cloned track behind a blurred background) has its own
    // track id but shows the same picture: count it once.
    const kept = [];
    for (const c of list) if (!kept.some((k) => sameContent(k.video, c.video))) kept.push(c);
    return kept;
  }

  const sig = document.createElement('canvas');
  sig.width = 16;
  sig.height = 12;
  const sctx = sig.getContext('2d', { willReadFrequently: true });
  /** @returns the video's picture, very small, or null (none has arrived yet) */
  function signature(video) {
    try {
      // (cleared first: a new video has a size, and even counts pictures, a moment before it draws anything.
      // Whatever was compared before would still be there: two women in a group looked like one, shown twice)
      sctx.clearRect(0, 0, 16, 12);
      sctx.drawImage(video, 0, 0, 16, 12);
      const { data } = sctx.getImageData(0, 0, 16, 12);
      return data[3] ? data.slice() : null;
    } catch (_) {
      return null;
    }
  }
  /** Do two videos show the same picture? (Two black cameras don't count as the same.) */
  function sameContent(a, b) {
    if (!a.videoWidth || !b.videoWidth) return false;
    const x = signature(a);
    const y = signature(b);
    return !!x && !!y && CRGA.samePicture(x, y);
  }

  /** @returns the main stranger video {video, stream, track, known} or null */
  function findRemoteVideo() {
    return findRemoteVideos()[0] || null;
  }

  /** The stranger's live audio track, preferring the one in the same stream as their video. */
  function findRemoteAudioTrack(remote) {
    const live = (t) => t.readyState === 'live';
    if (remote) {
      const a = remote.stream.getAudioTracks().find((t) => live(t) && !isLocalTrack(t));
      if (a) return a;
    }
    const els = collect('video, audio');
    for (const el of els) {
      if (!isStream(el.srcObject)) continue;
      const a = el.srcObject.getAudioTracks().find((t) => live(t) && state.remoteIds.has(t.id));
      if (a) return a;
    }
    for (const el of els) {
      if (!isStream(el.srcObject) || el.muted) continue;
      const a = el.srcObject.getAudioTracks().find((t) => live(t) && !isLocalTrack(t));
      if (a) return a;
    }
    return null;
  }

  /** Snapshot of every media element, for the popup's "Copy diagnostics" (helps debug the real site). */
  function describe() {
    const trackInfo = (t) => {
      let deviceId = false;
      try {
        deviceId = !!(t.getSettings && t.getSettings().deviceId);
      } catch (_) {
        /* ignore */
      }
      return {
        kind: t.kind,
        id: t.id.slice(0, 8),
        state: t.readyState,
        origin: state.remoteIds.has(t.id) ? 'remote(webrtc)' : state.localIds.has(t.id) ? 'local(camera)' : deviceId ? 'local(deviceId)' : 'unknown',
      };
    };
    return collect('video, audio').map((el) => {
      const r = el.getBoundingClientRect();
      const s = el.srcObject;
      return {
        tag: el.tagName.toLowerCase(),
        box: `${Math.round(r.width)}x${Math.round(r.height)} @${Math.round(r.left)},${Math.round(r.top)}`,
        intrinsic: el.videoWidth ? `${el.videoWidth}x${el.videoHeight}` : null,
        muted: el.muted,
        mirrored: el.tagName === 'VIDEO' ? isMirrored(el) : false,
        src: isStream(s) ? 'MediaStream' : el.currentSrc ? 'url' : 'none',
        tracks: isStream(s) ? s.getTracks().map(trackInfo) : [],
        cls: (el.getAttribute('class') || '').slice(0, 60),
        parentCls: ((el.parentElement && el.parentElement.getAttribute('class')) || '').slice(0, 60),
      };
    });
  }

  const SW = 160;
  const SH = 120;
  const split = Object.assign(document.createElement('canvas'), { width: SW, height: SH });
  const pctx = split.getContext('2d', { willReadFrequently: true });
  /** Does this one video show two people's videos put together? 'x' (side by side) | 'y' (stacked) | null */
  function splitScreen(video) {
    if (!video.videoWidth) return null;
    try {
      pctx.imageSmoothingQuality = 'high';
      pctx.clearRect(0, 0, SW, SH);
      pctx.drawImage(video, 0, 0, SW, SH);
      const d = pctx.getImageData(0, 0, SW, SH).data;
      if (!d[3]) return null; // (no picture yet)
      const g = new Float32Array(SW * SH);
      for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
      return CRGA.findSplit(g, SW, SH);
    } catch (_) {
      return null;
    }
  }

  /**
   * What the page looks like, in one line per visible video / canvas / frame (no pictures): main.js
   * keeps the different layouts it has seen, so that "Copy diagnostics" can show afterwards what a
   * group chat looks like on the real site.
   */
  function layout() {
    const out = [];
    for (const el of collect('video, canvas, iframe')) {
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.height < 45) continue;
      const tag = el.tagName.toLowerCase();
      const near = (v) => Math.round(v / 20) * 20;
      let what = '';
      if (tag === 'video') {
        const tracks = isStream(el.srcObject) ? el.srcObject.getVideoTracks() : [];
        const t = tracks.find((x) => x.readyState === 'live');
        what = !tracks.length ? ' no stream' : !t ? ' ended' : state.remoteIds.has(t.id) ? ' stranger' : isLocalTrack(t) ? ' you' : ' unknown';
        if (tracks.length > 1) what += ` ${tracks.length} video tracks`;
        if (isMirrored(el)) what += ' mirrored';
        if (el.videoWidth) what += ` ratio ${(el.videoWidth / el.videoHeight).toFixed(1)}`; // (the size itself changes with the connection)
      }
      out.push(`${tag}${what} [${near(r.width)}x${near(r.height)}]`);
    }
    return out.sort();
  }

  /** The microphone you use on the site (its deviceId), if the page shows which one; else null. */
  function micId() {
    if (state.mic) return state.mic;
    for (const el of collect('video, audio')) {
      if (!isStream(el.srcObject)) continue;
      const t = el.srcObject.getAudioTracks().find((x) => x.readyState === 'live' && isLocalTrack(x));
      const id = t && t.getSettings().deviceId;
      if (id) return id;
    }
    return null;
  }

  /** An updated version takes over. */
  function dispose() {
    state.onRemote = null;
    window.removeEventListener('message', onPage);
  }

  CRGA.media = { dispose, state, layout, signature, splitScreen, micId, findRemoteVideo, findRemoteVideos, findRemoteAudioTrack, isLocalTrack, collect, describe };
})();
