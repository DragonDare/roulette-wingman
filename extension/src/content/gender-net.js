/*
 * CRGA gender net: a MobileNetV2 face-gender classifier trained for this extension
 * (training/train.py): FairFace with extra weight on Indian faces, plus simulated distance
 * (tiny, blurry faces), dim/noisy lighting and webcam compression.
 *
 * Runs on the TensorFlow.js bundled in face-api (same WebGL backend), from
 * models/crga_gender.json (+ .bin, float16 weights). Conv + batch-norm are pre-folded.
 *
 * Input: a square face crop (see CROP below) resized to SIZE x SIZE.
 * Output: P(male) per crop.
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});

  const net = { ready: false, spec: null, weights: null, error: null };
  const { precompile, gpuDone } = CRGA; // (kept: an update re-defines CRGA.*, with another TF.js)
  let loading = null;
  let gen = 0; // bumped by unload(): a load still in flight then gives up

  const TF = globalThis.faceapi && globalThis.faceapi.tf; // the TF.js loaded with this file
  function tf() {
    return TF;
  }

  /** IEEE half -> float32 */
  function halfToFloat(u16) {
    // (all 65,536 possible numbers once, then only looked up: 2 million one by one held up the page for 0.2 s)
    const table = new Float32Array(65536);
    for (let h = 0; h < 32768; h++) {
      const e = h >> 10;
      const f = h & 0x3ff;
      const v = e === 0 ? 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : Infinity) : 2 ** (e - 15) * (1 + f / 1024);
      table[h] = v;
      table[h | 0x8000] = -v;
    }
    const out = new Float32Array(u16.length);
    for (let i = 0; i < u16.length; i++) out[i] = table[u16[i]];
    return out;
  }

  net.load = function load() {
    if (net.ready) return Promise.resolve();
    if (loading) return loading;
    const my = gen;
    const alive = () => {
      if (my !== gen) throw new Error('gender model load cancelled');
    };
    loading = (async () => {
      const base = chrome.runtime.getURL('models/');
      const spec = await (await fetch(base + 'crga_gender.json')).json();
      const buf = await (await fetch(base + spec.weightsFile)).arrayBuffer();
      const all = spec.dtype === 'float16' ? halfToFloat(new Uint16Array(buf)) : new Float32Array(buf);
      await new Promise((r) => setTimeout(r, 0)); // (the page's turn, between two things that take a moment)
      alive();
      const T = tf();
      const take = (ref, shape) => T.tensor(all.subarray(ref[0], ref[0] + ref[1]), shape, 'float32');
      net.layers = spec.layers.map((l) => {
        if (l.op === 'conv') {
          const shape = l.depthwise ? [l.k, l.k, l.cin, 1] : [l.k, l.k, l.cin, l.cout];
          return { ...l, W: take(l.w, shape), B: take(l.b, [l.cout]) };
        }
        if (l.op === 'dense') return { ...l, W: take(l.w, [l.cin, l.cout]), B: take(l.b, [l.cout]) };
        return l;
      });
      net.spec = spec;
      net.size = spec.inputSize;
      net.crop = spec.crop; // how the face box is turned into the network's input square
      net.bias = (spec.calibration && spec.calibration.bias) || 0; // calibrated to the 75 % male threshold
      cropCanvas.width = cropCanvas.height = net.size;
      // both in parts: 130 programs, and all weights, in one go made the page stand still for up to 0.5 s
      const parts = [() => ({ h: standardised(cropped(true)), saved: [] })];
      for (let i = 0; i < net.layers.length; i += 5) parts.push((s) => through(net.layers.slice(i, i + 5), s));
      parts.push((s) => result(s.h));
      await precompile(parts);
      alive();
      // warm-up: the weights go to the graphics card
      let s;
      for (const part of parts) {
        const before = s;
        s = T.tidy(() => part(before));
        await gpuDone();
        alive();
      }
      T.dispose(s);
      // ... and once exactly as classify() is used later
      const c = document.createElement('canvas');
      c.width = c.height = net.size;
      c.getContext('2d').fillRect(0, 0, c.width, c.height);
      await net.classify(c, [{ x: 0, y: 0, width: c.width, height: c.height }]);
      alive();
      net.ready = true;
    })().catch((e) => {
      if (my === gen) {
        net.error = e;
        loading = null;
      }
      throw e;
    });
    return loading;
  };

  /** x: [n, S, S, 3] float32 in 0..255  ->  [n] P(male) */
  function forward(x) {
    const T = tf();
    return T.tidy(() => result(through(net.layers, { h: standardised(x), saved: [] }).h));
  }
  /** per-image standardisation (brightness / contrast invariant): same as training */
  function standardised(x) {
    const T = tf();
    return T.tidy(() => {
      const h = x.div(255);
      const { mean, variance } = T.moments(h, [1, 2, 3], true);
      return h.sub(mean).div(variance.add(1e-4).sqrt());
    });
  }
  const result = (h) => TF.tidy(() => TF.sigmoid(h.reshape([-1]).add(net.bias || 0)));
  /** Some of the layers. @param state { h: the picture so far, saved: results that a later layer adds to its own } (used up) */
  function through(layers, state) {
    const T = tf();
    return T.tidy(() => {
      let { h } = state;
      const stack = [...state.saved];
      for (const l of layers) {
        const from = h;
        if (l.op === 'conv') {
          // (convolution, bias and activation in one step on the graphics card)
          const conv = l.depthwise ? T.fused.depthwiseConv2d : T.fused.conv2d;
          h = conv({ x: h, filter: l.W, strides: l.s, pad: l.p, bias: l.B, activation: l.act === 'relu6' ? 'relu6' : 'linear' });
        } else if (l.op === 'save') {
          stack.push(h);
        } else if (l.op === 'add') {
          const saved = stack.pop();
          h = h.add(saved);
          saved.dispose();
        } else if (l.op === 'gap') {
          h = h.mean([1, 2]);
        } else if (l.op === 'dense') {
          h = h.matMul(l.W).add(l.B);
        }
        // give its memory to the next layers (otherwise all layers' results are kept until the end)
        if (h !== from && !stack.includes(from)) from.dispose();
      }
      return { h, saved: stack };
    });
  }

  /**
   * Square crop (in source pixels) the network expects for a detected face box.
   * crop = {scale, dy}: side = scale * max(w, h), centre shifted down by dy * side.
   */
  net.cropFor = function cropFor(box) {
    const c = net.crop || { scale: 1.8, dy: 0 };
    const side = c.scale * Math.max(box.width, box.height);
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2 + c.dy * side;
    return { x: cx - side / 2, y: cy - side / 2, side };
  };

  const cropCanvas = document.createElement('canvas');
  const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });

  /** The face on cropCanvas (flip: and its mirror image) -> P(male) of each, still on the graphics card */
  const look = (flip) => TF.tidy(() => forward(cropped(flip)));
  const cropped = (flip) =>
    TF.tidy(() => {
      const x = TF.browser.fromPixels(cropCanvas).toFloat().expandDims(0);
      return flip ? TF.concat([x, x.reverse(2)], 0) : x;
    });

  /**
   * @param source  video / canvas / image
   * @param boxes   face boxes in source pixels [{x, y, width, height}]
   * @param flipTTA also classify the mirrored crop and average (more stable)
   * @returns Promise<number[]> P(male) per box
   */
  net.classify = async function classify(source, boxes, flipTTA = true) {
    if (!boxes.length) return [];
    const S = net.size;
    const T = tf();
    if (cropCanvas.width !== S || cropCanvas.height !== S) cropCanvas.width = cropCanvas.height = S;
    cropCtx.imageSmoothingEnabled = true;
    cropCtx.imageSmoothingQuality = 'high';
    // One face at a time, not all in one batch: WebGL programs are compiled per batch size, and a
    // first picture with 2, 3, 4... faces would each time wait seconds for that.
    const probs = boxes.map((b) => {
      const c = net.cropFor(b);
      cropCtx.fillStyle = '#000';
      cropCtx.fillRect(0, 0, S, S);
      cropCtx.drawImage(source, c.x, c.y, c.side, c.side, 0, 0, S, S);
      return look(flipTTA);
    });
    const out = [];
    try {
      // (all at once: fetching a result from the graphics card is mostly waiting)
      for (const v of await Promise.all(probs.map((p) => p.data()))) out.push(flipTTA ? (v[0] + v[1]) / 2 : v[0]);
    } finally {
      T.dispose(probs);
    }
    return out;
  };

  /** x: [n, S, S, 3] tensor 0..255 -> [n] P(male) (used by the parity test) */
  net.predict = (x) => forward(x);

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

  CRGA.genderNet = net;
})();
