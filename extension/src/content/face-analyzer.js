/*
 * Face detection + gender classification, fully on-device (face-api / TensorFlow.js, WebGL).
 * Nothing leaves your computer.
 *
 * Detection: face-api's SSD MobileNet (or Tiny) on a <=640 px copy of the frame, brightened
 * automatically when the picture is dim.
 * Gender: the CRGA net (gender-net.js, tuned for Indian faces, distance and low light) on crops
 * taken from the full-resolution video, or face-api's original age/gender net.
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const MAX_DIM = 640;
  const MAX_UPSCALE = 4;
  const LOW_LIGHT = 80; // mean luminance (0-255) below which the frame is auto-exposed for detection
  const LOW_CONTRAST = 90; // or when the brightest and darkest parts are this close (murky picture)
  const STRONG_FACE = 0.5; // a detection this good means no second, auto-exposed pass is needed
  const BLACK_MAX = 12; // brightest part of the frame below this: camera off / covered

  // autoExposure: brighten dim frames for the detector (switchable for before/after evaluation)
  const face = {
    ready: false,
    detector: null,
    genderModel: null,
    backend: null,
    error: null,
    lastMs: 0,
    autoExposure: true, // passes 2-3 below (switchable for before/after evaluation)
    localNormalize: true, // pass 3
    localRows: 12, // lighting is evened out over cells of about 1/12 of the frame height
    denoise: null, // null: automatic (see smooth()); 0: off (evaluation)
    localMode: 'std', // pass 3: 'std' local mean + contrast, 'div' local brightness only
    upscale: true, // enlarge low-resolution streams to ~640 px
  };
  let loading = null;
  let loadingKey = null;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const tiny = document.createElement('canvas');
  tiny.width = 32;
  tiny.height = 18;
  const tctx = tiny.getContext('2d', { willReadFrequently: true });

  // the face-api / TF.js instance loaded together with this file (an update loads a new one)
  const FA = globalThis.faceapi;
  function api() {
    if (!FA) throw new Error('face-api library not loaded');
    return FA;
  }

  /** Free GPU memory (an updated version of the extension takes over). */
  // This copy's own modules (an update re-defines CRGA.*: never touch a newer copy's models).
  const GN = CRGA.genderNet;
  const YN = CRGA.yunet;
  const { precompile, gently } = CRGA;
  let gen = 0; // bumped by dispose(): a load still in flight then gives up (it would keep its graphics memory)

  /** Frees every model of this copy (GPU memory); face.load() loads them again. */
  face.dispose = function dispose() {
    gen++;
    face.ready = false;
    face.detector = null;
    loading = null;
    loadingKey = null;
    try {
      for (const n of Object.values((FA && FA.nets) || {})) if (n && n.isLoaded) n.dispose(false);
    } catch (_) {
      /* ignore */
    }
    for (const m of [GN, YN]) {
      try {
        if (m && m.unload) m.unload();
      } catch (_) {
        /* ignore */
      }
    }
    try {
      if (FA) FA.tf.engine().reset();
    } catch (_) {
      /* ignore */
    }
  };

  // YuNet (CRGA.yunet): its own score scale; boxes are converted to the shape of face-api SSD's
  // boxes, which the gender net's crop (gender-net.js cropFor) was calibrated on.
  // YuNet scores are put on SSD's scale, so the same thresholds apply (minDetectionScore 0.5 =
  // YuNet 0.75: measured ~1-2 % false faces on face-free pictures, 83-100 % of real faces found).
  const yunetScore = (s) => Math.max(0, Math.min(1, (s - 0.5) * 2));
  const YUNET_MIN = 0.7; // = 0.4 on SSD's scale
  const YUNET_MIN_LOW = 0.65; // = 0.3
  function yunetToSsdBox(d) {
    const m = YN.toSsd || { dx: 0, dy: 0, sw: 1, sh: 1 };
    const cx = d.x + d.width / 2 + m.dx * d.width;
    const cy = d.y + d.height / 2 + m.dy * d.height;
    const w = d.width * m.sw;
    const h = d.height * m.sh;
    return { box: { x: cx - w / 2, y: cy - h / 2, width: w, height: h }, score: yunetScore(d.score), rawScore: d.score };
  }

  /** Low light: the detector is less sure of real faces, so look at weaker detections too. */
  function detectorOptions(detector, lowLight = false) {
    const fa = api();
    const min = lowLight ? 0.3 : 0.4;
    return detector === 'tiny'
      ? new fa.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: min })
      : new fa.SsdMobilenetv1Options({ minConfidence: min, maxResults: 8 });
  }

  function run(input, detector, lowLight = false) {
    return api().detectAllFaces(input, detectorOptions(detector, lowLight)).withFaceLandmarks(true).withAgeAndGender();
  }

  /** Is the (possibly re-defined) model set the one the settings ask for? */
  face.matches = (detector, genderModel) => face.ready && face.detector === detector && face.genderModel === genderModel;

  /** Load models once (or again when the detector / gender model setting changes). */
  face.load = function load(detector, genderModel = 'crga') {
    if (face.matches(detector, genderModel)) return Promise.resolve();
    const key = `${detector}|${genderModel}`;
    if (loading && loadingKey === key) return loading;
    loadingKey = key;
    face.ready = false;
    const my = gen;
    const alive = () => {
      if (my !== gen) throw new Error('face model load cancelled');
    };
    loading = gently(async () => {
      const fa = api();
      const base = chrome.runtime.getURL('models');
      try {
        await fa.tf.setBackend('webgl');
      } catch (_) {
        /* falls back to cpu */
      }
      await fa.tf.ready();
      alive();
      CRGA.step('graphics ready');
      neverWaitInVain();
      const nets = fa.nets;
      let det = detector;
      // both small models at the same time
      if (genderModel === 'crga') GN.load().catch(() => {}); // (its result is looked at below)
      if (det === 'yunet') {
        try {
          await YN.load();
        } catch (e) {
          alive();
          console.warn('[GenderFilter] YuNet face detector failed to load, using SSD', e);
          det = 'ssd';
        }
      }
      if (det === 'tiny') {
        if (!nets.tinyFaceDetector.isLoaded) await nets.tinyFaceDetector.loadFromUri(base);
      } else if (det === 'ssd' || genderModel === 'faceapi') {
        // (the original face-api gender model needs face-api's own detector)
        if (!nets.ssdMobilenetv1.isLoaded) await nets.ssdMobilenetv1.loadFromUri(base);
      }
      let gm = genderModel;
      if (gm === 'crga') {
        try {
          await GN.load();
        } catch (e) {
          alive();
          console.warn('[GenderFilter] tuned gender model failed to load, using the original one', e);
          gm = 'faceapi';
        }
      }
      if (gm === 'faceapi') {
        if (!nets.faceLandmark68TinyNet.isLoaded) await nets.faceLandmark68TinyNet.loadFromUri(base);
        if (!nets.ageGenderNet.isLoaded) await nets.ageGenderNet.loadFromUri(base);
      }

      alive();
      // warm-up: compiles the WebGL shaders so the first real frame is fast
      canvas.width = 160;
      canvas.height = 120;
      ctx.fillStyle = '#777';
      ctx.fillRect(0, 0, 160, 120);
      if (gm === 'faceapi' && det === 'yunet') {
        det = 'ssd';
        if (!nets.ssdMobilenetv1.isLoaded) await nets.ssdMobilenetv1.loadFromUri(base);
      }
      face.detectorUsed = det; // what runs (yunet may have fallen back to ssd)
      face.usingModel = gm;
      CRGA.step('faces: gender net ready');
      if (gm === 'crga') await precompileSizes([[640, 480]]);
      CRGA.step('faces: prepared');
      alive();
      if (gm === 'faceapi') await run(canvas, det);
      else {
        // a dim picture without a face, as big as a real one: every step of analyze() runs once
        const dim = document.createElement('canvas');
        dim.width = dim.videoWidth = 640;
        dim.height = dim.videoHeight = 480;
        const g = dim.getContext('2d', { willReadFrequently: true }); // (or the page waits 0.3 s for the graphics card to draw it)
        const shade = g.createLinearGradient(0, 0, 640, 480);
        shade.addColorStop(0, '#333');
        shade.addColorStop(1, '#111');
        g.fillStyle = shade;
        g.fillRect(0, 0, 640, 480);
        await face.analyze(dim);
      }
      alive();

      face.detector = detector;
      face.genderModel = genderModel; // what was asked for (gm may be the fallback)
      face.backend = fa.tf.getBackend();
      face.ready = true;
      face.error = null;
      // the other shapes a stranger's picture can have, in the background (an upright one comes from a phone)
      if (gm === 'crga') gently(() => precompileSizes([[640, 360], [480, 640], [360, 640]]));
    }).catch((err) => {
      if (my === gen) {
        face.error = err;
        loading = null;
      }
      throw err;
    });
    return loading;
  };

  /** Compiles what analyze() needs for pictures of these sizes [w, h], so that the first one doesn't wait. */
  async function precompileSizes(sizes) {
    const T = api().tf;
    const my = gen;
    const blank = document.createElement('canvas');
    for (const [w, h] of sizes) {
      if (my !== gen) return;
      Object.assign(blank, { width: w, height: h });
      // (one after the other, or the page stands still for 0.1 s)
      for (const input of [(x) => x, (x) => brighten(T, x.toFloat(), 0, 60, 0.5), (x) => localContrast(T, x.toFloat(), 60, w, h), (x) => localContrast(T, x.toFloat(), 255, w, h)]) {
        if (my !== gen) return;
        const picture = () => T.tidy(() => input(T.browser.fromPixels(blank)));
        await precompile(face.detectorUsed === 'yunet' ? YN.parts(picture) : () => void picture());
      }
    }
  }

  /**
   * Analyse the current frame of a <video>.
   * @returns {w, h, scale, dark, ms, faces:[{x,y,width,height,score,gender,prob,age}]} or null
   */
  face.analyze = async function analyze(video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;
    // Always analyse at ~640 px: a low-resolution stream (bad connection) is enlarged, so its
    // faces are as big for the detector as on a good connection.
    const scale = face.upscale === false ? Math.min(1, MAX_DIM / Math.max(vw, vh)) : Math.min(MAX_UPSCALE, MAX_DIM / Math.max(vw, vh));
    const w = Math.round(vw * scale);
    const h = Math.round(vh * scale);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.filter = 'none';
    // (cleared first: a new video may draw nothing yet, and this would be the face of whoever was here before)
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(video, 0, 0, w, h);

    // Black / covered camera, or no picture yet?  (cheap check on a 32x18 thumbnail)
    tctx.clearRect(0, 0, 32, 18);
    tctx.drawImage(canvas, 0, 0, 32, 18);
    const px = tctx.getImageData(0, 0, 32, 18).data;
    const lums = new Float32Array(px.length / 4);
    let sum = 0;
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      lums[j] = l;
      sum += l;
    }
    const mean = sum / lums.length;
    lums.sort();
    const lo = lums[Math.floor(lums.length * 0.02)];
    const hi = lums[Math.floor(lums.length * 0.98)];
    const top = lums[lums.length - 1];
    if (top < BLACK_MAX) return { w, h, scale, dark: true, ms: 0, faces: [] }; // camera off / covered
    const blackish = mean < 10 && hi < 35; // nearly black: maybe a face in a very dark room

    // Dim or murky picture and no clear face found: "second chance" on an auto-exposed copy
    // (black point removed, shadows lifted with a gamma curve, highlights never clipped). The
    // detector misses faces in the dark; this only ever ADDS detections. The tuned gender net
    // classifies the original pixels (it normalises brightness itself).
    const t0 = performance.now();
    let faces = blackish ? [] : await detectPass(canvas, video, scale, false);
    let lowLight = false;
    const best = (fs) => fs.reduce((m, f) => Math.max(m, f.score), 0);
    const dim = face.autoExposure && (blackish || mean < LOW_LIGHT || hi - lo < LOW_CONTRAST);
    const T = api().tf;
    const tryPass = async (makeInput) => {
      const enhanced = T.tidy(makeInput);
      try {
        const found = await detectPass(enhanced, video, scale, true);
        if (best(found) > best(faces)) {
          faces = found;
          lowLight = true;
        }
      } finally {
        enhanced.dispose();
      }
    };
    // pass 2: whole frame brightened (black point removed, gamma lifts the shadows, no clipping)
    if (dim && best(faces) < STRONG_FACE) {
      const range = Math.max(top - lo, 12);
      const m = Math.min(0.95, Math.max(0.02, (mean - lo) / range));
      const gamma = Math.max(0.25, Math.min(1, Math.log(0.45) / Math.log(m)));
      await tryPass(() => brighten(T, T.browser.fromPixels(canvas).toFloat(), lo, range, gamma));
    }
    // pass 3: local contrast. Evens out the lighting area by area: lifts a face in the dark next
    // to a lamp or screen, and restores contrast in a hazy / washed-out / blurry picture. Runs
    // for any frame without a clear face (not only dark ones).
    if (face.autoExposure && face.localNormalize && best(faces) < STRONG_FACE) {
      await tryPass(() => localContrast(T, T.browser.fromPixels(canvas).toFloat(), dim ? top - lo : 255, w, h));
    }
    noteMoves(video, faces, w, h);
    const ms = performance.now() - t0;
    face.lastMs = ms;
    return { w, h, scale, dark: blackish && !faces.length, lowLight, brightness: Math.round(mean), ms, faces };
  };

  // Several faces: do they all move, or is one of them a poster? Compared with a picture from up to a second ago
  // (people hold still for a moment, too; only a poster still looks exactly the same then).
  const earlier = document.createElement('canvas');
  const ectx = earlier.getContext('2d', { willReadFrequently: true });
  let earlierOf = null; // { video, at, movedAt }
  const EARLIER_MS = 1000;
  const ALL_STILL_MS = 1500;
  // Whoever has moved within this time is no poster, even if they hold still just now. (Asking for a movement in every single
  // picture let 9 of 14 pairs in split-screen videos pass as one woman.) Not for longer: a hand or her hair passing in
  // front of a poster looks like a movement, too
  const MOVED_MS = 1500;
  let crowdSince = null; // when a second face was first seen beside this person
  let movers = []; // { x, y, size, at, moved }: where a face has moved lately
  const { FACE_STILL } = CRGA; // (decision.js)
  /** Somebody new is on screen. */
  face.forget = () => {
    earlierOf = crowdSince = null;
    movers = [];
  };
  /**
   * How far (in px) has what is in this part of the picture moved between two pictures? (Lucas-Kanade: the shift that explains
   * the differences best.) Grain, more light, or a video that gets sharper change a poster as well, but don't move it.
   */
  function shift(was, now) {
    const { width: w, height: h } = was;
    const p = was.data;
    const q = now.data;
    const step = Math.max(1, Math.floor(w / 80)); // (a big face: not every pixel)
    let xx = 0, xy = 0, yy = 0, xt = 0, yt = 0; // eslint-disable-line one-var
    for (let y = 2; y < h - 2; y += step) {
      for (let x = 2; x < w - 2; x += step) {
        const i = 4 * (y * w + x) + 1; // (green: most of the brightness)
        const gx = (p[i + 8] - p[i - 8] + q[i + 8] - q[i - 8]) / 8;
        const gy = (p[i + 8 * w] - p[i - 8 * w] + q[i + 8 * w] - q[i - 8 * w]) / 8;
        const t = q[i] - p[i];
        xx += gx * gx;
        xy += gx * gy;
        yy += gy * gy;
        xt += gx * t;
        yt += gy * t;
      }
    }
    const d = xx * yy - xy * xy;
    return d > 1e-6 * xx * yy + 1 ? Math.hypot(yy * xt - xy * yt, xx * yt - xy * xt) / d : 0;
  }
  /** Adds to each face how far it has moved: `moved`, in px (missing: not known yet), and for how long there have been several: `watched`. */
  function noteMoves(video, faces, w, h) {
    if (faces.length < 2) return void (earlierOf = null);
    const now = performance.now();
    crowdSince ??= now;
    for (const f of faces) f.watched = now - crowdSince;
    const same = earlierOf && earlierOf.video === video && earlier.width === w && earlier.height === h;
    if (same) {
      for (const f of faces) {
        const [x, y] = [Math.max(0, Math.round(f.x)), Math.max(0, Math.round(f.y))];
        const [bw, bh] = [Math.min(w - x, Math.round(f.width)), Math.min(h - y, Math.round(f.height))];
        if (bw < 8 || bh < 8) continue;
        f.moved = shift(ectx.getImageData(x, y, bw, bh), ctx.getImageData(x, y, bw, bh));
      }
      movers = movers.filter((m) => now - m.at < MOVED_MS);
      for (const f of faces) {
        const [cx, cy, size] = [f.x + f.width / 2, f.y + f.height / 2, Math.min(f.width, f.height)];
        const before = movers.filter((m) => Math.hypot(m.x - cx, m.y - cy) < 0.5 * Math.max(m.size, size));
        if (f.moved >= FACE_STILL) movers.push({ x: cx, y: cy, size, at: now, moved: f.moved });
        else if (f.moved != null && before.length) f.moved = Math.max(...before.map((m) => m.moved));
      }
      // (nobody moves at all: the video stands still, or it is a photo of several people. That says nothing about one of them)
      if (faces.some((f) => f.moved >= FACE_STILL)) earlierOf.movedAt = now;
      else if (now - earlierOf.movedAt > ALL_STILL_MS) for (const f of faces) delete f.moved;
      if (now - earlierOf.at < EARLIER_MS) return;
    }
    if (!same) Object.assign(earlier, { width: w, height: h });
    ectx.drawImage(canvas, 0, 0);
    earlierOf = { video, at: now, movedAt: same ? earlierOf.movedAt : now };
  }

  const brighten = (T, x, lo, range, gamma) => smooth(T, x, range).sub(lo).div(range).clipByValue(0, 1).pow(gamma).mul(255);

  /**
   * Local contrast normalisation: each area of the picture is brought to the same average
   * brightness and contrast (its local mean and spread, measured on a coarse grid).
   */
  function localContrast(T, x, range, w, h) {
    const rows = face.localRows;
    const cols = Math.max(1, Math.round((rows * w) / h));
    const coarse = (t) => T.image.resizeBilinear(T.avgPool(T.image.resizeBilinear(t, [rows, cols]), 3, 1, 'same'), [h, w]);
    const v = smooth(T, x, range).div(255);
    const lum = v.mean(2, true).expandDims(0);
    if (face.localMode === 'div') {
      return v.div(coarse(lum).squeeze([0]).add(0.02)).mul(0.42).clipByValue(0, 1).mul(255);
    }
    const mu = coarse(lum);
    const sd = coarse(lum.square()).sub(mu.square()).relu().sqrt();
    return v.sub(mu.squeeze([0])).div(sd.squeeze([0]).add(0.03)).mul(0.22).add(0.5).clipByValue(0, 1).mul(255);
  }

  /** Detect faces in `input` (canvas or tensor of the <=640 px frame) and classify them. */
  /**
   * Dark webcam pictures are grainy, and brightening them multiplies the grain until the
   * detector sees noise instead of a face. Average neighbouring pixels first: the darker the
   * picture (the more it will be brightened), the wider the averaging.
   */
  function smooth(T, x, range) {
    // Dim frame: 9 px box blur before brightening (sensor noise otherwise hides the face). Measured
    // (WIDE eval, 160 Indian faces): very dark rooms 67.5 -> 81.3 % of faces found, dark 98.8 ->
    // 100 %, no change elsewhere and no extra false faces (the previous 3-5 px blur: 67.5 %).
    // (face.denoise: null = automatic, 0 = off, k > 1 = that kernel: evaluation)
    const k = face.denoise === 0 ? 1 : range >= 90 ? 1 : face.denoise > 1 ? face.denoise : 9;
    if (k === 1) return x;
    return T.avgPool(x.expandDims(0), k, 1, 'same').squeeze([0]);
  }

  async function detectPass(input, video, scale, lowLight) {
    let faces;
    if (face.usingModel === 'crga') {
      const dets =
        face.detectorUsed === 'yunet'
          ? (await YN.detect(input, { minScore: lowLight ? YUNET_MIN_LOW : YUNET_MIN, maxResults: 8 })).map(yunetToSsdBox)
          : await api().detectAllFaces(input, detectorOptions(face.detectorUsed, lowLight));
      // classify crops from the full-resolution video (sharper than the 640 px copy)
      const boxes = dets.map((d) => ({ x: d.box.x / scale, y: d.box.y / scale, width: d.box.width / scale, height: d.box.height / scale }));
      const pm = await GN.classify(video, boxes);
      // all but clearly male faces: ask CLIP, which also sees hair, clothes and shoulders (face.tiebreak = body net)
      const pNet = pm.slice();
      const pClip = pm.map(() => null);
      const young = pm.map(() => null);
      const tb = face.tiebreak;
      if (tb && tb.ready && tb.face) {
        for (let i = 0; i < pm.length; i++) {
          if (!tb.faceUnsure(pm[i])) continue;
          const look = await tb.faceLook(video, GN.cropFor(boxes[i]));
          young[i] = look.young;
          if (face.ageOnly) continue; // (the double-check is turned off in the popup)
          pClip[i] = look.male;
          pm[i] = tb.fuse(pm[i], pClip[i]);
        }
      }
      faces = dets.map((d, i) => ({
        x: d.box.x,
        y: d.box.y,
        width: d.box.width,
        height: d.box.height,
        score: d.score,
        gender: pm[i] >= 0.5 ? 'male' : 'female',
        prob: pm[i] >= 0.5 ? pm[i] : 1 - pm[i],
        pNet: pNet[i], // P(male): gender net alone
        pClip: pClip[i], // P(male): CLIP on head + shoulders (null: not asked)
        young: young[i], // looks under age? (> 0: more likely under 20 than not; null: not asked)
      }));
    } else {
      const results = await run(input, face.detectorUsed, lowLight);
      faces = results.map((r) => {
        const b = r.detection.box;
        return { x: b.x, y: b.y, width: b.width, height: b.height, score: r.detection.score, gender: r.gender, prob: r.genderProbability, age: r.age };
      });
    }
    if (lowLight) faces.forEach((f) => (f.lowLight = true));
    return faces;
  }

  /**
   * Was the WebGL context lost (laptop slept, graphics chip switched, GPU driver reset)? TF.js
   * then quietly returns empty results instead of failing: every frame would look like "no face".
   */
  face.gpuLost = function gpuLost() {
    try {
      const b = FA && FA.tf.backend();
      const gl = b && b.gpgpu && b.gpgpu.gl;
      return !!(gl && gl.isContextLost());
    } catch (_) {
      return false;
    }
  };
  /**
   * If the context is lost while a check waits for its result, the signal TF.js waits for never comes: the check would
   * never end, and the filter would do nothing any more until the page is loaded again. So: stop waiting then. (What
   * comes out is empty: main.js throws it away and loads the models again.)
   */
  function neverWaitInVain() {
    const g = FA.tf.getBackend() === 'webgl' && FA.tf.backend().gpgpu;
    if (!g || !g.createFence || Object.hasOwn(g, 'createFence')) return;
    const make = g.createFence;
    g.createFence = function createFence(gl) {
      const fence = make.call(this, gl);
      return { ...fence, isFencePassed: () => gl.isContextLost() || fence.isFencePassed() };
    };
  }
  /** Test hook: lose the WebGL context on purpose (WEBGL_lose_context). @param midway while a check waits for its result */
  face.debugLoseContext = function debugLoseContext(midway) {
    const g = FA.tf.backend().gpgpu;
    const ext = g.gl.getExtension('WEBGL_lose_context');
    if (ext && midway) {
      const make = g.createFence;
      g.createFence = function (gl) {
        g.createFence = make;
        const fence = make.call(this, gl);
        ext.loseContext();
        return fence;
      };
    } else if (ext) ext.loseContext();
    return !!ext;
  };

  face.ageOnly = false; // ask it only about the age
  face.tiebreak = null; // set by main.js to CRGA.bodyNet when the face tie-breaker is on and loaded
  /** diagnostics: which graphics chip does the work */
  face.graphics = function graphics() {
    try {
      const { gl } = FA.tf.backend().gpgpu;
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      return `${info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : '?'}${gl.getExtension('KHR_parallel_shader_compile') ? '' : ' (compiles while the page waits)'}`;
    } catch (_) {
      return null;
    }
  };
  face.memory = () => api().tf.memory(); // diagnostics: GPU tensors held (leak check)
  CRGA.face = face;
})();
