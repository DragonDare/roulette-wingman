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
 * It also answers "is somebody else there?" from the whole picture (sceneLook): a friend who is turned away or half out of the
 * picture has no face to count. The last steps for that are its own (models/clip_scene.*, training/alone_head.py). And "is there
 * anybody else in the room at all, also further back?", again with last steps of its own (models/clip_room.*, training/room_head.py):
 * the first answer is about somebody next to her only, and stays the one that counts once the user is with her.
 *
 *   await CRGA.bodyNet.load();          // ~90 MB, loaded the first time it's needed
 *   const p = await CRGA.bodyNet.classify(video);   // { man, woman, none, ms }
 *   const s = await CRGA.bodyNet.sceneLook(video);  // { several: > 0: more likely somebody next to her than not, room: ... or further back, real }
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const TF = globalThis.faceapi && globalThis.faceapi.tf; // the TF.js loaded with this file

  const net = { ready: false, error: null };
  const { precompile, frugal, half, checkHalf, precision, gpuDone, gently, step: note } = CRGA; // (kept: an update re-defines CRGA.*, with another TF.js)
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
    loading = gently(async () => {
      const base = chrome.runtime.getURL('models/');
      const spec = await (await fetch(base + 'clip_body.json')).json();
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
      /** one of the model's weights. @param bytes the big ones, as they are in the file */
      const weight = (name, bytes) => {
        const t = spec.tensors[name];
        if (t.f) return TF.tensor(f32.slice(t.f[0], t.f[0] + prod(t.f[1])), t.f[1], 'float32');
        return unpack(bytes, t.q[1], f32.slice(t.scale[0], t.scale[0] + t.q[1][0]));
      };
      const assemble = (get, layers = spec.layers) => {
        const W = { layers: Array.from({ length: layers }, (_, i) => Object.fromEntries(LAYER.map((n) => [n, get(`${i}.${n}`)]))) };
        for (const n of ['patch', 'cls', 'pos', 'ln_pre.w', 'ln_pre.b', 'ln_post.w', 'ln_post.b', 'proj', 'text']) W[n] = get(n);
        if (faceSpec) {
          const rows = [faceSpec.head, faceSpec.young].filter(Boolean);
          W.faceHead = TF.tensor(rows.flatMap((r) => r.w), [rows.length, rows[0].w.length], 'float32');
          W.faceBias = TF.tensor(rows.map((r) => r.b), [rows.length], 'float32');
        }
        if (head) {
          W.head = TF.tensor(head.w.flat(), [3, head.w[0].length], 'float32');
          W.headBias = TF.tensor(head.b, [3], 'float32');
        }
        return W;
      };
      net.face = faceSpec;
      net.shift = head && head.shift;
      net.spec = spec;
      net.groupIdx = spec.groups.map((g) => spec.promptGroup.map((pg, j) => (pg === spec.groups.indexOf(g) ? j : -1)).filter((j) => j >= 0));
      canvas = document.createElement('canvas');
      canvas.width = canvas.height = spec.size;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      note('body: files read');
      await checkHalf();
      alive();
      // first what unpacks the weights, then, while they come in, the rest
      // (nothing is moved or calculated yet: only their shapes matter. All layers are alike: one is enough. A few at a time)
      const shapesOf = (names) => Array.from({ length: Math.ceil(names.length / 4) }, (_, i) => (have = {}) => ({ ...have, ...Object.fromEntries(names.slice(4 * i, 4 * i + 4).map((n) => [n, weight(n, new Uint8Array(4))])) }));
      const oneLayer = Object.keys(spec.tensors).filter((n) => !/^\d/.test(n) || /^0\./.test(n));
      await precompile(shapesOf(oneLayer.filter((n) => spec.tensors[n].q)));
      alive();
      note('body: unpacking prepared');
      const compiled = precompile([
        ...shapesOf(oneLayer),
        (have) => ({ W: assemble((name) => have[name], 1), h: picture() }),
        ...[0, 1, 2, 3].map((i) => ({ W, h }) => ({ W, h: half(() => steps(W)[i](h)) })),
        ({ W, h }) => [answer(h, W), ...(net.face ? [faceHead(h, W)] : [])],
      ]);
      // the weights, in small pieces: 88 MB at once made the browser clean up its memory for 0.5 s
      const read = reader(spec.files.int8.map((f) => base + f));
      const made = new Map();
      const onTheWay = [];
      try {
        const names = Object.keys(spec.tensors);
        for (const name of names.filter((n) => spec.tensors[n].q).sort((a, b) => spec.tensors[a].q[0] - spec.tensors[b].q[0])) {
          const bytes = await read(prod(spec.tensors[name].q[1]));
          alive();
          made.set(name, weight(name, bytes));
          onTheWay.push(gpuDone());
          // (at most three at once: more, and the next one has to wait for room, and the page with it)
          if (onTheWay.length > 2) await onTheWay.shift();
          await new Promise((r) => setTimeout(r, 0)); // (the page's turn)
          if (/fc2|patch|proj/.test(name)) note(`body: ${name}`);
        }
        alive();
        for (const name of names) if (!made.has(name)) made.set(name, weight(name));
      } catch (e) {
        TF.dispose([...made.values()]);
        throw e;
      }
      const W = (net.W = assemble((name) => made.get(name)));
      await compiled;
      alive();
      note('body: prepared');
      // warm-up, step by step
      const warm = picture();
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
      // (nobody waits for this one: until it's there, only faces are counted)
      gently(() => loadScene(base, alive)).catch((e) => my === gen && note(`body: scene missing (${String(e).slice(0, 60)})`));
    }).catch((err) => {
      if (my === gen) {
        net.error = err;
        loading = null;
      }
      throw err;
    });
    return loading;
  };

  // ---------- "is somebody else there?": the last steps for that ----------
  net.scene = null; // what the file says, once it's ready
  net.room = null; // ... and the one for the whole room
  async function loadScene(base, alive) {
    const scene = await loadPart(base, 'clip_scene.json', alive);
    if (!scene) return;
    net.W.scene = scene.S;
    net.scene = scene.spec;
    note('body: scene ready');
    const room = await loadPart(base, 'clip_room.json', alive);
    if (!room || room.spec.layers !== scene.spec.layers) return;
    net.W.room = room.S;
    net.room = room.spec;
    note('body: room ready');
  }
  /** The last steps for one of these answers, from their file. null: there is none */
  async function loadPart(base, name, alive) {
    const spec = await fetch(base + name).then((r) => (r.ok ? r.json() : null), () => null);
    if (!spec) return null;
    const file = await (await fetch(base + spec.file)).arrayBuffer();
    alive();
    const big = new Uint8Array(file, 0, spec.int8);
    const f32 = new Float32Array(file.slice(spec.int8));
    const S = { layers: [] };
    try {
      const get = (name) => {
        const t = spec.tensors[name];
        if (t.f) return TF.tensor(f32.slice(t.f[0], t.f[0] + prod(t.f[1])), t.f[1], 'float32');
        return unpack(big.slice(t.q[0], t.q[0] + prod(t.q[1])), t.q[1], f32.slice(t.scale[0], t.scale[0] + t.q[1][0]));
      };
      for (let i = 0; i < spec.layers; i++) {
        S.layers.push({});
        for (const n of LAYER) {
          S.layers[i][n] = get(`${i}.${n}`);
          if (!spec.tensors[`${i}.${n}`].q) continue;
          await gpuDone(); // (one after the other: the page and the checks have their turn in between)
          alive();
        }
      }
      for (const n of ['ln.w', 'ln.b', 'key.w', 'key.b', 'ask', 'out.w', 'out.b']) S[n] = get(n);
      await precompile(() => [sceneAnswer(TF.zeros([1 + (net.spec.size / net.spec.patch) ** 2, net.spec.width]), S)]);
      alive();
    } catch (e) {
      TF.dispose(tensorsOf(S));
      throw e;
    }
    return { S, spec };
  }
  const tensorsOf = (W) => Object.values(W).flatMap((v) => (v instanceof TF.Tensor ? [v] : v && typeof v === 'object' ? tensorsOf(v) : []));
  /** The picture after all layers [50, 768] -> the answers, as odds (> 0: more likely than not) */
  const sceneAnswer = (h, S) =>
    TF.tidy(() => {
      const D = net.spec.width;
      const x = layerNorm(h, S['ln.w'], S['ln.b']);
      const parts = x.slice([1, 0], [h.shape[0] - 1, D]); // (the 7 x 7 squares of the picture)
      const where = TF.softmax(TF.matMul(S.ask, linear(parts, S['key.w'], S['key.b']), false, true).div(8)); // [4, 49]: four places worth a look
      const all = TF.concat([x.slice([0, 0], [1, D]), parts.mean(0, true), TF.matMul(where, parts)], 0);
      return linear(all.reshape([1, all.size]), S['out.w'], S['out.b']).reshape([-1]);
    });
  /**
   * Is somebody else in this picture, next to the person whose face is seen? (People on posters and photos are nobody.)
   * @param pictures faces on the wall that are known as such: painted over, as in classify()
   * @returns { several: > 0: more likely somebody is next to them than not, room: ... next to them or further back in the room (undefined:
   *   no file for that), real: > 0: more likely somebody real is there than nobody, or only pictures } (all odds); or null: can't tell (yet)
   */
  net.sceneLook = async function sceneLook(source, pictures = []) {
    if (!net.scene) return null;
    return several(letterboxed(source, pictures), true);
  };
  async function several(x, whole = false) {
    const { W } = net;
    const own = (S) => steps({ ...W, layers: S.layers }).slice(1, -1);
    // (two results, not joined: for both of them the graphics card is prepared)
    const out = TF.tidy(() => {
      const h = run(steps({ ...W, layers: W.layers.slice(0, W.layers.length - W.scene.layers.length) }).slice(0, -1), x); // (the first ten layers are the same)
      const a = sceneAnswer(run(own(W.scene), h), W.scene);
      return whole && W.room ? [a, sceneAnswer(run(own(W.room), h), W.room)] : [a];
    });
    x.dispose();
    const [[z, real, face], room] = await Promise.all(out.map((t) => t.data()));
    TF.dispose(out);
    return { several: z, real, face, ...(room ? { room: room[0] } : {}) };
  }
  /**
   * Is this face a real one, or on a picture (a poster, a photo, a screen)? Seen with what is around it: a frame, the wall, shoulders.
   * @param box the face, in the video's own pixels: { x, y, width, height }
   * @returns odds: > 0: more likely a real one; or null: can't tell (yet)
   */
  net.faceReal = async function faceReal(source, box) {
    if (!net.scene) return null;
    const S = net.spec.size;
    const side = 3.5 * Math.max(box.width, box.height);
    ctx.fillStyle = 'rgb(128,128,128)';
    ctx.fillRect(0, 0, S, S);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, box.x + box.width / 2 - side / 2, box.y + box.height / 2 + 0.12 * side - side / 2, side, side, 0, 0, S, S);
    return (await several(picture())).face ?? null;
  };

  const LAYER = ['ln1.w', 'ln1.b', 'ln2.w', 'ln2.b', 'q.w', 'q.b', 'k.w', 'k.b', 'v.w', 'v.b', 'out.w', 'out.b', 'fc1.w', 'fc1.b', 'fc2.w', 'fc2.b'];

  /** Files read one after the other, as they come in. @returns (n) => the next n bytes */
  function reader(urls) {
    let from = null;
    let rest = new Uint8Array(0);
    let next = 0;
    return async function read(n) {
      const out = new Uint8Array(n);
      for (let have = 0; have < n; ) {
        if (!rest.length) {
          if (!from) {
            if (next >= urls.length) throw new Error('the body model file is too short');
            const r = await fetch(urls[next++]);
            if (!r.ok) throw new Error(`the body model file is missing (${r.status})`);
            from = r.body.getReader();
          }
          const { done, value } = await from.read();
          if (done) from = null;
          else rest = value;
          continue;
        }
        const k = Math.min(n - have, rest.length);
        out.set(rest.subarray(0, k), have);
        rest = rest.subarray(k);
        have += k;
      }
      return out;
    };
  }

  function turned(from, [n, c, h, w]) {
    const to = new Uint8Array(from.length);
    for (let i = 0, a = 0; i < n; i++) for (let j = 0; j < c; j++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) to[((y * w + x) * c + j) * n + i] = from[a++];
    return to;
  }
  /**
   * Weights as they are in the file (whole numbers from -128 to 127, with one factor per row; for the first step per column) ->
   * the numbers to calculate with. The graphics card does it: they go there as if they were a picture, four in a pixel, a
   * quarter of the size of the finished numbers, and the page has nothing to calculate. One small program of our own: with TF.js's
   * (picture, reshape, subtract, multiply) a Mac needed 0.5 s to prepare each reshape, and the page stood still.
   */
  function unpack(bytes, shape, factors) {
    // the first step's weights [768, 3, 32, 32] -> [32, 32, 3, 768], the order TF.js wants
    const first = shape.length === 4;
    if (first && bytes.length > 4) bytes = turned(bytes, shape);
    const [rows, cols] = first ? [prod(shape) / shape[0], shape[0]] : shape;
    const out = first ? [shape[2], shape[3], shape[1], shape[0]] : shape;
    const b = TF.backend();
    if (!b.runWebGLProgram || TF.env().getNumber('WEBGL_VERSION') !== 2) {
      const x = new Float32Array(rows * cols);
      const small = new Int8Array(bytes.buffer);
      for (let i = 0; i < small.length; i++) x[i] = small[i] * factors[first ? i % cols : Math.floor(i / cols)];
      return TF.tensor(x, out, 'float32');
    }
    // (a pixel of the result holds four numbers: two next to each other, and the two below them)
    const userCode = `
      vec4 four(int x, int y) {
        vec4 v = floor(texelFetch(A, ivec2(x, y), 0) * 255. + 0.5);
        return v - 256. * step(127.5, v);
      }
      void main() {
        ${first ? 'ivec4' : 'ivec2'} at = getOutputCoords();
        int row = ${first ? `(at.x * ${out[1]} + at.y) * ${out[2]} + at.z` : 'at.x'};
        int col = ${first ? 'at.w' : 'at.y'};
        bool below = ${first ? `at.z + 1 < ${out[2]}` : `row + 1 < ${rows}`};
        vec4 a = four(col / 4, row);
        vec4 b = below ? four(col / 4, row + 1) : vec4(0.);
        vec4 v = col % 4 == 0 ? vec4(a.xy, b.xy) : vec4(a.zw, b.zw);
        setOutput(v * ${first ? 'vec2(getF(col), getF(col + 1)).xyxy' : `vec2(getF(row), below ? getF(row + 1) : 0.).xxyy`});
      }`;
    return half(() =>
      frugal(() =>
        TF.tidy(() => {
          const pixels = b.makeTensorInfo([rows, cols / 4], 'int32');
          b.texData.get(pixels.dataId).usage = 2; // (TF.js's number for "a picture": 4 x 8 bits)
          b.gpgpu.uploadPixelDataToTexture(b.getTexture(pixels.dataId), { data: bytes, width: cols / 4, height: rows });
          const r = b.runWebGLProgram({ variableNames: ['A', 'F'], packedInputs: false, packedOutput: true, outputShape: out, userCode }, [pixels, TF.tensor1d(factors)], 'float32');
          b.disposeIntermediateTensorInfo(pixels);
          return TF.engine().makeTensorFromTensorInfo(r);
        }),
      ),
    );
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
  function steps(W) {
    const { spec } = net;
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

  const run = (list, x) =>
    TF.tidy(() =>
      list.reduce((h, step) => {
        const next = half(() => TF.tidy(() => step(h)));
        if (h !== x) h.dispose(); // (its memory goes to the next steps)
        return next;
      }, x),
    );
  /** x: [1, 224, 224, 3] normalised -> [1, 512] unit-length image embedding */
  const embed = (x, W = net.W) => run(steps(W), x);

  /**
   * The first run compiles the shaders, if that couldn't be done before. In one go that blocks the page
   * and its face checks for a while, so it's done step by step with pauses.
   */
  async function warmUp(x, alive) {
    let h = x;
    try {
      for (const step of steps(net.W)) {
        const next = frugal(() => half(() => TF.tidy(() => step(h))));
        if (h !== x) h.dispose();
        h = next;
        await gpuDone();
        note('body: step');
        await new Promise((r) => setTimeout(r, 0)); // (the page's turn)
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
  const answer = (e, W = net.W) =>
    TF.tidy(() => {
      if (W.head) return TF.softmax(TF.matMul(e, W.head, false, true).add(W.headBias).squeeze([0]));
      const logits = TF.matMul(e, W.text, false, true).mul(net.spec.logitScale).squeeze([0]); // [prompts]
      const g = TF.stack(net.groupIdx.map((idx) => TF.logSumExp(TF.gather(logits, idx)))); // [3]
      return TF.softmax(g);
    });

  function shifted(p, by) {
    const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
    return 1 / (1 + Math.exp(-(Math.log(q / (1 - q)) + by)));
  }

  /** Paints over a face on the wall, and what belongs to it, in the colour around it. (r: { x, y, width, height }, the face in the canvas) */
  function cover(r) {
    const S = net.spec.size;
    const x = Math.max(1, Math.floor(r.x - 0.7 * r.width));
    const y = Math.max(1, Math.floor(r.y - 0.7 * r.height));
    const w = Math.min(S - 1, Math.ceil(r.x + 1.7 * r.width)) - x;
    const h = Math.min(S - 1, Math.ceil(r.y + 1.9 * r.height)) - y;
    if (w < 1 || h < 1) return;
    const sum = [0, 0, 0, 0];
    for (const [a, b, c, d] of [[x - 1, y, 1, h], [x + w, y, 1, h], [x, y - 1, w, 1], [x, y + h, w, 1]]) {
      const px = ctx.getImageData(a, b, c, d).data;
      for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 4; k++) sum[k] += k < 3 ? px[i + k] : 1;
    }
    ctx.fillStyle = `rgb(${sum.slice(0, 3).map((v) => Math.round(v / sum[3])).join()})`;
    ctx.fillRect(x, y, w, h);
  }

  /** The whole picture in a grey square, as the network's input. @param pictures faces on the wall that it must not see: [{ x, y, width, height }] in the video's own pixels */
  function letterboxed(source, pictures) {
    const S = net.spec.size;
    const sw = source.videoWidth || source.width;
    const sh = source.videoHeight || source.height;
    const k = S / Math.max(sw, sh);
    const w = Math.round(sw * k);
    const h = Math.round(sh * k);
    ctx.fillStyle = 'rgb(128,128,128)';
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(source, (S - w) / 2, (S - h) / 2, w, h);
    for (const f of pictures) cover({ x: (S - w) / 2 + k * f.x, y: (S - h) / 2 + k * f.y, width: k * f.width, height: k * f.height });
    return picture();
  }
  /** P(man / woman / nobody) for the whole picture. @param pictures see letterboxed() */
  net.classify = async function classify(source, pictures = []) {
    const t0 = performance.now();
    const x = letterboxed(source, pictures);
    const probs = TF.tidy(() => answer(embed(x)));
    x.dispose();
    const p = await probs.data();
    probs.dispose();
    const out = { ms: Math.round(performance.now() - t0) };
    net.spec.groups.forEach((g, i) => (out[g === 'male' ? 'man' : g === 'female' ? 'woman' : 'none'] = p[i]));
    out.lean = { man: out.man, woman: out.woman }; // (as likely as the model thinks; the limits below are stricter)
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

  /** The same for sceneLook. -> [[several, real, face, room] x N] */
  net.scenePixels = async function scenePixels(pixels) {
    const out = [];
    for (let i = 0; i < pixels.shape[0]; i++) out.push(Object.values(await several(TF.tidy(() => normalise(pixels.slice([i], [1]))), true)));
    return out;
  };

  net.precision = precision;
  net.dispose = function dispose() {
    if (!net.W) return;
    TF.dispose(tensorsOf(net.W));
    net.W = net.scene = net.room = null;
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
