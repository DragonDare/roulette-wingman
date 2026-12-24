/*
 * Body check: CLIP ViT-B/32's image encoder (OpenAI, MIT licence; exported by
 * training/export_clip.py with int8 weights) on the TensorFlow.js bundled in face-api.
 *
 * Used only while NO face is visible: looks at whatever there is (hair, a covered face, the
 * side of the head, shoulders, clothes, legs) and returns P(man), P(woman), P(nobody). The last step
 * is a small classifier on CLIP's picture description, fitted by training/hidden_fit.py on
 * pictures of people without their face; it started from text descriptions ("a man wearing a
 * banyan undershirt", "a woman wearing a kurti", "an empty room", ...), which are still used
 * when models/clip_hidden.json is missing.
 *
 *   await CRGA.bodyNet.load();          // ~90 MB, loaded the first time it's needed
 *   const p = await CRGA.bodyNet.classify(video);   // { man, woman, none, ms }
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const TF = globalThis.faceapi && globalThis.faceapi.tf; // the TF.js loaded with this file

  const net = { ready: false, error: null };
  const { precompile, frugal, half, checkHalf, precision } = CRGA; // (kept: an update re-defines CRGA.*, with another TF.js)
  let loading = null;
  let gen = 0; // bumped by dispose(): a load still in flight then gives up
  let canvas = null;
  let ctx = null;

  const prod = (a) => a.reduce((x, y) => x * y, 1);

  net.load = function load() {
    if (net.ready) return Promise.resolve();
    if (loading) return loading;
    const my = gen;
    const alive = () => {
      if (my !== gen) throw new Error('body model load cancelled');
    };
    loading = (async () => {
      const base = chrome.runtime.getURL('models/');
      const spec = await (await fetch(base + 'clip_body.json')).json();
      const parts = await Promise.all(spec.files.int8.map((f) => fetch(base + f).then((r) => r.arrayBuffer())));
      const i8 = new Int8Array(parts.reduce((a, p) => a + p.byteLength, 0));
      let o = 0;
      for (const p of parts) {
        i8.set(new Int8Array(p), o);
        o += p.byteLength;
      }
      const f32 = new Float32Array(await (await fetch(base + spec.files.float32)).arrayBuffer());
      // last step of the face double-check (optional file: without it, only the body check is available)
      const faceSpec = await fetch(base + 'clip_face.json')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      // the fitted last step of the body check (optional file: without it, the text descriptions)
      const head = await fetch(base + 'clip_hidden.json')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      alive();
      const made = []; // every tensor made so far (freed if the load is cancelled)
      const keep = (t) => (made.push(t), t);
      const get = (name) => {
        const t = spec.tensors[name];
        if (t.f) return keep(TF.tensor(f32.slice(t.f[0], t.f[0] + prod(t.f[1])), t.f[1], 'float32'));
        const [off, shape] = t.q;
        const rows = shape[0];
        const cols = prod(shape) / rows;
        const sc = f32.subarray(t.scale[0], t.scale[0] + rows);
        const out = new Float32Array(rows * cols);
        for (let r = 0; r < rows; r++) {
          const s = sc[r];
          const b = off + r * cols;
          for (let c = 0; c < cols; c++) out[r * cols + c] = i8[b + c] * s;
        }
        return keep(TF.tensor(out, shape, 'float32'));
      };
      const W = {};
      W.patch = keep(convFilter(get('patch')));
      for (const n of ['cls', 'pos', 'ln_pre.w', 'ln_pre.b', 'ln_post.w', 'ln_post.b', 'proj', 'text']) W[n] = get(n);
      W.layers = [];
      for (let i = 0; i < spec.layers; i++) {
        const L = {};
        for (const n of ['ln1.w', 'ln1.b', 'ln2.w', 'ln2.b', 'q.w', 'q.b', 'k.w', 'k.b', 'v.w', 'v.b', 'out.w', 'out.b', 'fc1.w', 'fc1.b', 'fc2.w', 'fc2.b']) L[n] = get(`${i}.${n}`);
        W.layers.push(L);
        await new Promise((r) => setTimeout(r, 0)); // one layer at a time: the page stays smooth
        if (my !== gen) {
          TF.dispose(made.filter((t) => !t.isDisposed));
          alive();
        }
      }
      if (faceSpec) {
        const rows = [faceSpec.head, faceSpec.young].filter(Boolean);
        W.faceHead = keep(TF.tensor(rows.flatMap((r) => r.w), [rows.length, rows[0].w.length], 'float32'));
        W.faceBias = keep(TF.tensor(rows.map((r) => r.b), [rows.length], 'float32'));
        net.face = faceSpec;
      }
      if (head) {
        W.head = keep(TF.tensor(head.w.flat(), [3, head.w[0].length], 'float32'));
        W.headBias = keep(TF.tensor(head.b, [3], 'float32'));
        net.shift = head.shift;
      }
      net.W = W;
      net.spec = spec;
      net.groupIdx = spec.groups.map((g) => spec.promptGroup.map((pg, j) => (pg === spec.groups.indexOf(g) ? j : -1)).filter((j) => j >= 0));
      canvas = document.createElement('canvas');
      canvas.width = canvas.height = spec.size;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      await checkHalf();
      alive();
      await precompile(() => {
        const e = embed(picture());
        return [answer(e), ...(net.face ? [faceHead(e, W)] : [])];
      });
      alive();
      // warm-up: moves the weights to the graphics card
      const warm = TF.zeros([1, spec.size, spec.size, 3]);
      const e = await warmUp(warm, alive).finally(() => warm.dispose());
      if (net.face) {
        // also compile the face double-check's last steps (so its first real use is fast)
        const f = faceHead(e, W);
        await f.data();
        f.dispose();
      }
      e.dispose();
      alive();
      await net.classify(canvas); // the remaining steps, as they are used later
      alive();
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

  /** [768, 3, 32, 32] -> [32, 32, 3, 768], the order TF.js wants (here, not on the graphics card: faster for once) */
  function convFilter(t) {
    const [n, c, h, w] = t.shape;
    const from = t.dataSync();
    t.dispose();
    const to = new Float32Array(from.length);
    for (let i = 0, a = 0; i < n; i++) for (let j = 0; j < c; j++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) to[((y * w + x) * c + j) * n + i] = from[a++];
    return TF.tensor(to, [h, w, c, n], 'float32');
  }

  function layerNorm(x, w, b) {
    const { mean, variance } = TF.moments(x, -1, true);
    return x.sub(mean).div(variance.add(1e-5).sqrt()).mul(w).add(b);
  }
  const linear = (x, w, b) => TF.fused.matMul({ a: x, b: w, transposeB: true, bias: b });
  /** picture embedding of a head and shoulders -> how male, how young (as odds: > 0 means more likely than
   *  not; fitted by training/face_head.py and child_head.py) */
  const faceHead = (e, W) => TF.tidy(() => TF.matMul(e, W.faceHead, false, true).squeeze([0]).add(W.faceBias));

  /** The network in small steps (so that loading can pause between them): input -> steps -> embedding */
  function steps() {
    const { W, spec } = net;
    const D = spec.width;
    const H = spec.heads;
    const hd = D / H;
    const out = [
      (x) => {
        const p = TF.conv2d(x, W.patch, spec.patch, 'valid'); // [1, 7, 7, 768]
        const n = p.shape[1] * p.shape[2];
        const h = TF.concat([W.cls.reshape([1, D]), p.reshape([n, D])], 0).add(W.pos); // [50, 768]
        return layerNorm(h, W['ln_pre.w'], W['ln_pre.b']);
      },
    ];
    for (const L of W.layers) {
      out.push((h) => {
        const T = h.shape[0];
        const a = layerNorm(h, L['ln1.w'], L['ln1.b']);
        const heads = (t) => t.reshape([T, H, hd]).transpose([1, 0, 2]); // [12, 50, 64]
        const q = heads(linear(a, L['q.w'], L['q.b']));
        const k = heads(linear(a, L['k.w'], L['k.b']));
        const v = heads(linear(a, L['v.w'], L['v.b']));
        const att = TF.softmax(TF.matMul(q, k, false, true).mul(1 / Math.sqrt(hd)));
        const o = TF.matMul(att, v).transpose([1, 0, 2]).reshape([T, D]);
        return h.add(linear(o, L['out.w'], L['out.b']));
      });
      out.push((h) => {
        const m = layerNorm(h, L['ln2.w'], L['ln2.b']);
        const f = linear(m, L['fc1.w'], L['fc1.b']);
        return h.add(linear(f.mul(TF.sigmoid(f.mul(1.702))), L['fc2.w'], L['fc2.b'])); // quick-GELU
      });
    }
    out.push((h) => {
      const c = layerNorm(h.slice([0, 0], [1, D]), W['ln_post.w'], W['ln_post.b']);
      const e = TF.matMul(c, W.proj, false, true); // [1, 512]
      return e.div(e.norm('euclidean', -1, true));
    });
    return out;
  }

  /** x: [1, 224, 224, 3] normalised -> [1, 512] unit-length image embedding */
  const embed = (x) =>
    TF.tidy(() =>
      steps().reduce((h, step) => {
        const next = half(() => TF.tidy(() => step(h)));
        if (h !== x) h.dispose(); // (its memory goes to the next steps)
        return next;
      }, x),
    );

  /**
   * The first run moves 350 MB of weights to the graphics card (and compiles the shaders, if that
   * couldn't be done before). In one go that blocks the page's face checks for a while, so it's
   * done step by step with pauses.
   */
  async function warmUp(x, alive) {
    let h = x;
    try {
      for (const step of steps()) {
        const next = frugal(() => half(() => TF.tidy(() => step(h))));
        if (h !== x) h.dispose();
        h = next;
        await h.data();
        await new Promise((r) => setTimeout(r, 15));
        alive(); // thrown away meanwhile
      }
      return h;
    } catch (e) {
      if (h !== x && !h.isDisposed) h.dispose();
      throw e;
    }
  }

  /** [N, 224, 224, 3] uint8 pixels -> normalised network input */
  function normalise(pixels) {
    const { mean, std } = net.spec;
    return TF.tidy(() => pixels.toFloat().div(255).sub(TF.tensor1d(mean)).div(TF.tensor1d(std)));
  }

  /** What is on the canvas right now, as the network's input [1, 224, 224, 3] */
  const picture = () => TF.tidy(() => normalise(TF.browser.fromPixels(canvas)).expandDims(0));

  /** picture embedding -> [man, woman, nobody] */
  const answer = (e) =>
    TF.tidy(() => {
      if (net.W.head) return TF.softmax(TF.matMul(e, net.W.head, false, true).add(net.W.headBias).squeeze([0]));
      const logits = TF.matMul(e, net.W.text, false, true).mul(net.spec.logitScale).squeeze([0]); // [prompts]
      const g = TF.stack(net.groupIdx.map((idx) => TF.logSumExp(TF.gather(logits, idx)))); // [3]
      return TF.softmax(g);
    });

  function shifted(p, by) {
    const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
    return 1 / (1 + Math.exp(-(Math.log(q / (1 - q)) + by)));
  }

  /** P(man / woman / nobody) for the whole picture (letter-boxed into a square, grey bars). */
  net.classify = async function classify(source) {
    const t0 = performance.now();
    const S = net.spec.size;
    const sw = source.videoWidth || source.width;
    const sh = source.videoHeight || source.height;
    const k = S / Math.max(sw, sh);
    const w = Math.round(sw * k);
    const h = Math.round(sh * k);
    ctx.fillStyle = 'rgb(128,128,128)';
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(source, (S - w) / 2, (S - h) / 2, w, h);
    const x = picture();
    const probs = TF.tidy(() => answer(embed(x)));
    x.dispose();
    const p = await probs.data();
    probs.dispose();
    const out = { ms: Math.round(performance.now() - t0) };
    net.spec.groups.forEach((g, i) => (out[g === 'male' ? 'man' : g === 'female' ? 'woman' : 'none'] = p[i]));
    if (net.W && net.W.head) {
      // each answer is moved so that the skip rules' limits (man 80 %, woman 60 %) are the safe ones
      out.man = shifted(out.man, net.shift[0]);
      out.woman = shifted(out.woman, net.shift[1]);
    }
    return out;
  };

  /**
   * CLIP's look at the head and shoulders around a face: { male: P(male), the face tie-breaker;
   * young: do they look under age? > 0: more likely under 20 than not }
   * @param sq the gender net's square crop for the face (source pixels: {x, y, side})
   */
  net.faceMs = 0; // running average time of one face double-check (ms)
  net.faceLook = async function faceLook(source, sq) {
    const t0 = performance.now();
    const F = net.face;
    const S = net.spec.size;
    const side = sq.side * F.context.scale;
    const cx = sq.x + sq.side / 2;
    const cy = sq.y + sq.side / 2 + F.context.dy * sq.side;
    ctx.fillStyle = 'rgb(128,128,128)';
    ctx.fillRect(0, 0, S, S);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, cx - side / 2, cy - side / 2, side, side, 0, 0, S, S);
    const x = picture();
    const out = TF.tidy(() => faceHead(embed(x), net.W));
    x.dispose();
    const v = await out.data();
    out.dispose();
    const ms = performance.now() - t0;
    net.faceMs = net.faceMs ? 0.8 * net.faceMs + 0.2 * ms : ms;
    return { male: 1 / (1 + Math.exp(-v[0])), young: v.length > 1 ? v[1] : null };
  };

  /** Combined P(male) of the gender net and CLIP (weights chosen with training/face_head.py). */
  net.fuse = function fuse(pNet, pClip) {
    const F = net.face;
    const lg = (p) => {
      const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
      return Math.log(q / (1 - q));
    };
    return 1 / (1 + Math.exp(-(F.wNet * lg(pNet) + F.wClip * lg(pClip) + F.b)));
  };

  /**
   * Should CLIP look at a face with this P(male) too? Everyone but the clearly male: a face that
   * looks female is only confirmed (and then no longer analysed at all) if CLIP agrees. On a slow
   * graphics chip (> 250 ms a check) the quite clearly male are left out as well.
   */
  net.faceUnsure = (p) => {
    if (!net.face) return false;
    return p < (net.faceMs > 250 ? 0.9 : net.face.below);
  };

  net.embedPixels = async function embedPixels(pixels) {
    // parity test: [N, 224, 224, 3] uint8 tensor -> [N, 512]
    const out = [];
    for (let i = 0; i < pixels.shape[0]; i++) {
      const x = TF.tidy(() => normalise(pixels.slice([i], [1])));
      const e = embed(x);
      out.push(Array.from(await e.data()));
      TF.dispose([x, e]);
    }
    return out;
  };

  net.precision = precision;
  net.dispose = function dispose() {
    if (!net.W) return;
    const all = [];
    for (const [k, v] of Object.entries(net.W)) {
      if (k === 'layers') v.forEach((L) => all.push(...Object.values(L)));
      else all.push(v);
    }
    TF.dispose(all);
    net.W = null;
    net.ready = false;
    loading = null;
  };
  const dispose0 = net.dispose;
  net.dispose = function dispose() {
    gen++; // cancels a load in flight
    loading = null;
    net.ready = false;
    if (net.W) dispose0();
  };

  /** Only on the GPU: on TF.js's CPU fallback one check would take seconds and stall the face loop. */
  net.usable = function usable() {
    try {
      return !!TF && TF.getBackend() !== 'cpu';
    } catch (_) {
      return false;
    }
  };

  CRGA.bodyNet = net;
})();
