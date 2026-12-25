/*
 * YuNet face detector (OpenCV Zoo, MIT licence; Wu, Peng, Yu: "YuNet: A Tiny Millisecond-level
 * Face Detector", 2023), converted by training/export_yunet.py and run on the TensorFlow.js
 * bundled in face-api (same WebGL backend). Much better than face-api's SSD on hard faces:
 * blurry, small, dark, low-resolution.
 *
 *   await CRGA.yunet.load();
 *   const faces = await CRGA.yunet.detect(canvasOrTensor, { minScore: 0.5 });
 *   // [{ x, y, width, height, score, kps:[[x,y] x5] }] in input pixels
 *
 * Box decoding follows OpenCV's FaceDetectorYN (modules/objdetect/src/face_detect.cpp).
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const TF = globalThis.faceapi && globalThis.faceapi.tf; // the TF.js loaded with this file

  const net = { ready: false, error: null };
  let loading = null;
  let gen = 0; // bumped by unload(): a load still in flight then gives up

  net.load = function load() {
    if (net.ready) return Promise.resolve();
    if (loading) return loading;
    const my = gen;
    loading = (async () => {
      const base = chrome.runtime.getURL('models/');
      const spec = await (await fetch(base + 'yunet.json')).json();
      const all = new Float32Array(await (await fetch(base + 'yunet.bin')).arrayBuffer());
      if (my !== gen) throw new Error('face detector load cancelled');
      const take = (ref) => TF.tensor(all.subarray(ref[0], ref[0] + ref[1].reduce((a, b) => a * b, 1)), ref[1], 'float32');
      net.layers = spec.layers.map((l) => (l.op === 'conv' || l.op === 'dw' ? { ...l, W: take(l.w), B: take(l.b) } : l));
      net.outputs = spec.outputs;
      // which results no later layer needs: their memory goes to the next layers
      const last = new Map();
      net.layers.forEach((l, i) => (l.op === 'add' ? [l.a, l.b] : [l.in]).forEach((n) => last.set(n, i)));
      for (const n of ['input', ...Object.values(net.outputs).map((o) => o.t)]) last.delete(n);
      net.layers.forEach((l, i) => (l.done = [...last.keys()].filter((n) => last.get(n) === i)));
      net.strides = spec.strides;
      net.toSsd = spec.toSsd; // box conversion to face-api SSD's box shape (training/export_yunet.py)
      net.ready = true;
    })().catch((err) => {
      if (my === gen) {
        net.error = err;
        loading = null;
      }
      throw err;
    });
    return loading;
  };

  /** x: [1, H, W, 3] BGR 0-255 (H, W multiples of 32) -> { cls_8: [1,h,w,1], ... } */
  const forward = (x) => TF.tidy(() => results(through(net.layers, { input: x })));
  /** Some of the layers. @param before what the layers before them have left, by name @returns what the next ones need */
  function through(layers, before) {
    return TF.tidy(() => {
      const t = { ...before };
      for (const l of layers) {
        if (l.op === 'conv' || l.op === 'dw') {
          // (convolution, bias and activation in one step on the graphics card)
          const conv = l.op === 'conv' ? TF.fused.conv2d : TF.fused.depthwiseConv2d;
          t[l.out] = conv({ x: t[l.in], filter: l.W, strides: l.s, pad: l.pad, bias: l.B, activation: l.relu ? 'relu' : 'linear' });
        } else if (l.op === 'relu') t[l.out] = TF.relu(t[l.in]);
        else if (l.op === 'maxpool') t[l.out] = TF.maxPool(t[l.in], 2, 2, 'valid');
        else if (l.op === 'up2') {
          const s = t[l.in].shape;
          t[l.out] = TF.image.resizeNearestNeighbor(t[l.in], [s[1] * 2, s[2] * 2]);
        } else if (l.op === 'add') t[l.out] = TF.add(t[l.a], t[l.b]);
        for (const n of l.done) {
          t[n].dispose();
          delete t[n];
        }
      }
      return t;
    });
  }
  function results(t) {
    const out = {};
    for (const [name, o] of Object.entries(net.outputs)) out[name] = o.sigmoid ? TF.sigmoid(t[o.t]) : t[o.t];
    return out;
  }

  // Always the same input size (640x480, or 480x640 for an upright picture; smaller pictures are
  // padded with black): a new size means compiling all WebGL programs again.
  const inputSize = (h, w) => [Math.max(Math.ceil(h / 32) * 32, w >= h ? 480 : 640), Math.max(Math.ceil(w / 32) * 32, w >= h ? 640 : 480)];
  /** RGB picture [h, w, 3] -> network input [1, H, W, 3], BGR */
  const prepare = (rgb, H, W) => TF.tidy(() => TF.pad(TF.reverse(rgb.toFloat(), 2), [[0, H - rgb.shape[0]], [0, W - rgb.shape[1]], [0, 0]]).expandDims(0));
  /** What detect() calculates (for CRGA.precompile), in parts. @param picture () => the picture, tensor [h, w, 3] */
  net.parts = (picture) => {
    const parts = [() => ({ rgb: picture() }), ({ rgb }) => ({ input: prepare(rgb, ...inputSize(rgb.shape[0], rgb.shape[1])) })];
    for (let i = 0; i < net.layers.length; i += 12) parts.push((t) => through(net.layers.slice(i, i + 12), t));
    return [...parts, (t) => pack(results(t))];
  };

  // The 12 results as one table: a row for each place in the picture (stride 8, then 16, then 32), the
  // columns are cls, obj, bbox (4), kps (10). Each result fetched from the graphics card costs a wait
  // of 5-8 ms: one by one that was 100 ms, by far the longest part of a check.
  const COLS = 16;
  const pack = (out) => TF.concat(net.strides.map((s) => TF.concat(['cls', 'obj', 'bbox', 'kps'].map((k) => out[`${k}_${s}`]), 3).reshape([-1, COLS])), 0);

  function iou(a, b) {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.width, b.x + b.width);
    const y2 = Math.min(a.y + a.height, b.y + b.height);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    return inter / (a.width * a.height + b.width * b.height - inter + 1e-9);
  }

  /**
   * @param input canvas / video / image, or a [H, W, 3] RGB 0-255 tensor
   * @param opts { minScore = 0.5, nms = 0.3, maxResults = 8 }
   */
  net.detect = async function detect(input, opts = {}) {
    const { minScore = 0.5, nms = 0.3, maxResults = 8 } = opts;
    const own = !(input instanceof TF.Tensor);
    const rgb = own ? TF.browser.fromPixels(input) : input;
    const [h, w] = rgb.shape;
    const [H, W] = inputSize(h, w);
    const x = prepare(rgb, H, W);
    if (own) rgb.dispose();
    const table = TF.tidy(() => pack(forward(x)));
    x.dispose();
    let t;
    try {
      t = await table.data();
    } finally {
      table.dispose();
    }
    const cands = [];
    let i = -COLS; // where the current place's row starts
    for (const s of net.strides) {
      const cols = W / s;
      const rows = H / s;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          i += COLS;
          const score = Math.sqrt(Math.min(1, Math.max(0, t[i])) * Math.min(1, Math.max(0, t[i + 1])));
          if (score < minScore) continue;
          const cx = (c + t[i + 2]) * s;
          const cy = (r + t[i + 3]) * s;
          const bw = Math.exp(t[i + 4]) * s;
          const bh = Math.exp(t[i + 5]) * s;
          const pts = [];
          for (let k = 0; k < 5; k++) pts.push([(t[i + 6 + 2 * k] + c) * s, (t[i + 7 + 2 * k] + r) * s]);
          cands.push({ x: cx - bw / 2, y: cy - bh / 2, width: bw, height: bh, score, kps: pts });
        }
      }
    }
    cands.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const d of cands) {
      if (keep.length >= maxResults) break;
      if (keep.every((k) => iou(k, d) <= nms)) keep.push(d);
    }
    // clip to the picture
    for (const d of keep) {
      const x2 = Math.min(w, d.x + d.width);
      const y2 = Math.min(h, d.y + d.height);
      d.x = Math.max(0, d.x);
      d.y = Math.max(0, d.y);
      d.width = x2 - d.x;
      d.height = y2 - d.y;
    }
    return keep;
  };

  /** Forget the weights (after the GPU engine was reset); load() fetches them again. */
  net.unload = function unload() {
    gen++; // cancels a load in flight
    const ts = [];
    for (const l of net.layers || []) for (const k of ['W', 'B']) if (l[k]) ts.push(l[k]);
    try {
      TF.dispose(ts);
    } catch (_) {
      /* already freed by an engine reset */
    }
    net.layers = null;
    net.ready = false;
    loading = null;
  };

  net.forwardRaw = forward; // for the parity test
  CRGA.yunet = net;
})();
