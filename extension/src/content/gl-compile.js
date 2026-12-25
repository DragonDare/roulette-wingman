/*
 * Compiles a model's graphics programs all at once instead of one after the other.
 *
 * TensorFlow.js compiles each WebGL program when it is first used and waits for it: ~240 programs,
 * 14 s after loading the page on a Windows laptop, with the page frozen in between. The graphics
 * driver can compile many at the same time, in the background (KHR_parallel_shader_compile). So
 * trace(), a function that runs a model once on empty input, is run without calculating anything,
 * just to collect the programs; then wait until the driver is done with them (14 s -> 2-3 s).
 * If it returns its results (a tensor or a list of them), the programs that fetch them from the graphics card are included.
 *
 *   await CRGA.precompile(() => forward(zeros));    // false: not possible here, nothing happened
 *   await CRGA.precompile([first, second, third]);  // in parts (each gets what the one before returned): the page has its turn
 *                                                      in between. Going through 130 programs in one go took up to 0.5 s
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const TF = globalThis.faceapi && globalThis.faceapi.tf; // the TF.js loaded with this file
  const FLAG = 'ENGINE_COMPILE_ONLY';
  const KEEP = 'WEBGL_DELETE_TEXTURE_THRESHOLD';
  const STUCK_MS = 4000; // no program done for so long: give up waiting (each is then finished when it's needed)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /**
   * For loading: hands every step over to the graphics process at once. All steps of a model in one go kept it busy for up to
   * 1.2 s on a Mac (each program is only finished there when it's first used), and nothing else in the browser is drawn then.
   * Not for the checks later: they would take a third longer.
   */
  let loads = 0;
  /** Diagnostics: what was loaded or prepared when, [ms since the page was opened, what]. (Which step made the page stand still?) */
  const steps = [];
  CRGA.step = (what) => steps.length < 150 && steps.push([Math.round(performance.now()), what]);
  CRGA.steps = steps;
  CRGA.gently = async function gently(work) {
    const inSteps = (yes) => TF && TF.env().set('WEBGL_FLUSH_THRESHOLD', yes ? 0.001 : -1);
    if (!loads++) inSteps(true);
    try {
      return await work();
    } finally {
      if (!--loads) inSteps(false);
    }
  };
  /** Lets the page do its work in between (not a timer: those take 1 s each in a covered window). */
  const breathe = () =>
    new Promise((r) => {
      const c = new MessageChannel();
      c.port1.onmessage = () => (c.port1.close(), r());
      c.port2.postMessage(0);
    });
  const unfinished = (p) => p.variablesLocations === null;

  /** Checks compiled programs and looks up their variables (what TF.js does after compiling one). */
  function finish(b, programs) {
    const all = b.binaryCache;
    b.binaryCache = programs;
    try {
      b.checkCompileCompletion(); // throws if one failed
      b.getUniformLocations();
    } finally {
      b.binaryCache = all;
    }
  }

  /** A program that is still being compiled may be needed by something else meanwhile: finish it first. */
  let guarded = null;
  function guard(b) {
    if (guarded === b) return;
    guarded = b;
    const get = b.getAndSaveBinary;
    b.getAndSaveBinary = function getAndSaveBinary(key, make) {
      const p = get.call(this, key, make);
      if (unfinished(p)) {
        if (TF.env().getBool(FLAG)) this.gpgpu.gl.flush(); // (each on its own: 100 in one go kept the graphics process from drawing anything else)
        else finish(b, { [key]: p });
      }
      return p;
    };
  }

  /**
   * Runs trace() without calculating: TF.js then only makes the programs. It would still take graphics
   * memory for every result and move all weights there (1 GB for the body model), so it's given
   * stand-ins, which are never drawn to. (Each part happens in one go: no real check comes in between.)
   */
  async function dryRun(b, trace) {
    if (!Array.isArray(trace)) return dryPart(b, trace);
    let last;
    try {
      for (const part of trace) {
        if (b.disposed || b.gpgpu.gl.isContextLost()) return;
        if (part === trace[trace.length - 1]) return dryPart(b, () => part(last)); // (its results are fetched: that needs programs, too)
        dryPart(b, () => {
          const before = last;
          last = undefined;
          last = TF.tidy(() => part(before));
          forget(before, last);
          return undefined;
        }, true);
        await breathe();
      }
    } finally {
      if (last) dryPart(b, () => (forget(last), undefined));
    }
  }
  /** Frees the tensors in `old` that are not in `now`, too. */
  function forget(old, now) {
    const kept = new Set(TF.tensor_util.getTensorsInContainer(now || []));
    for (const t of TF.tensor_util.getTensorsInContainer(old || [])) if (!kept.has(t) && !t.isDisposed) t.dispose();
  }
  function dryPart(b, trace, keep) {
    const tm = b.textureManager;
    rememberKinds(tm); // (before anything is replaced here, or it would be lost with it)
    const own = [tm, b.gpgpu].map((o) => Object.getOwnPropertyDescriptors(o));
    TF.env().set(FLAG, true);
    tm.acquireTexture = () => ({ texture: null, texShape: null, standIn: true });
    const release = tm.releaseTexture;
    tm.releaseTexture = function (t, ...rest) {
      if (!t || !t.standIn) release.call(this, t, ...rest);
    };
    b.gpgpu.uploadDenseMatrixToTexture = b.gpgpu.uploadPixelDataToTexture = () => {};
    try {
      if (keep) trace();
      else TF.tidy(() => {
        const results = trace();
        // (one result, or a list of them. Anything else isn't fetched)
        for (const t of results instanceof TF.Tensor ? [results] : Array.isArray(results) ? results : []) b.disposeIntermediateTensorInfo(b.decode(t.dataId)); // (as read() does)
      });
    } finally {
      TF.env().set(FLAG, false);
      for (const [o, d, names] of [[tm, own[0], ['acquireTexture', 'releaseTexture']], [b.gpgpu, own[1], ['uploadDenseMatrixToTexture', 'uploadPixelDataToTexture']]]) {
        for (const n of names) if (d[n]) Object.defineProperty(o, n, d[n]); else delete o[n];
      }
    }
  }

  /**
   * Waits until the graphics process has taken in everything it was sent. Asking it about a program
   * before that stops the page until it gets to the question: up to 0.8 s with the body model's programs.
   */
  async function queueDone(gl) {
    if (!gl.fenceSync) return true; // (WebGL 1)
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    for (const t0 = performance.now(); performance.now() - t0 < 2 * STUCK_MS; await sleep(4)) {
      if (gl.isContextLost()) return false;
      const s = gl.clientWaitSync(fence, 0, 0); // (doesn't wait: only looks)
      if (s === gl.ALREADY_SIGNALED || s === gl.CONDITION_SATISFIED) {
        gl.deleteSync(fence);
        return true;
      }
    }
    return false;
  }

  /** Waits until the graphics card has done everything so far, without fetching a result (that needs programs of its own). */
  CRGA.gpuDone = () => queueDone(TF.backend().gpgpu.gl);

  /** Never fails: whatever couldn't be prepared is compiled when it's needed, as without this. */
  const CRGA_precompile = (CRGA.precompile = (trace) =>
    precompile(trace).catch((e) => {
      console.debug('[GenderFilter] precompiling failed', e);
      return false;
    }));
  async function precompile(trace) {
    const b = TF && TF.getBackend() === 'webgl' ? TF.backend() : null;
    const ext = b && b.gpgpu && b.gpgpu.parallelCompilationExtension;
    if (!ext || !b.binaryCache || !b.getAndSaveBinary || !b.getUniformLocations || !b.checkCompileCompletion || !b.decode || !b.disposeIntermediateTensorInfo) return false;
    guard(b);
    await dryRun(b, trace);
    const gl = b.gpgpu.gl;
    const programs = Object.entries(b.binaryCache).filter(([, p]) => unfinished(p));
    if (!(await queueDone(gl))) return false;
    // (TF.js's own waiting asks again at the next screen refresh, which never comes in a covered window)
    let progressAt = performance.now();
    let left = programs;
    while (left.length) {
      await sleep(15);
      if (b.disposed || gl.isContextLost()) return false;
      const n = left.length;
      left = left.filter(([, p]) => unfinished(p) && !gl.getProgramParameter(p.webGLProgram, ext.COMPLETION_STATUS_KHR));
      if (left.length < n) progressAt = performance.now();
      else if (performance.now() - progressAt > STUCK_MS) return false;
    }
    // a few at a time: looking up the variables of 100 programs takes the page ~50 ms
    const open = programs.filter(([, p]) => unfinished(p));
    for (let i = 0; i < open.length; i += 25) {
      if (b.disposed || gl.isContextLost()) return false;
      finish(b, Object.fromEntries(open.slice(i, i + 25).filter(([, p]) => unfinished(p))));
      await breathe();
    }
    return programs.length;
  }

  /**
   * Runs work() (not async) and gives the graphics memory it no longer needs back at once. TF.js
   * itself keeps all of it for later: moving the body model's weights to the graphics card left
   * 350 MB behind that nothing used again (on a MacBook: of the computer's main memory).
   * Only for loading. During the checks the memory is needed again right away: giving it back there
   * makes them 3x slower, and crashed the page in a test.
   */
  CRGA.frugal = function frugal(work) {
    const env = TF.env();
    env.set(KEEP, 0);
    try {
      return work();
    } finally {
      env.set(KEEP, -1); // (TF.js's default: never give back)
    }
  };

  /**
   * Runs work() (not async) with its results kept as 16-bit numbers instead of 32 on the graphics card. For the body
   * model: 30 % faster, half the memory, and its picture descriptions stay the same (cosine 1.00000). The face detector and
   * the gender net gain next to nothing, and in very dark pictures the rounding shows: they keep the full precision.
   */
  const FULL = 'WEBGL_RENDER_FLOAT32_ENABLED';
  const withFull = (yes, work) => {
    const env = TF.env();
    const was = env.getBool(FULL);
    env.set(FULL, yes);
    try {
      return work();
    } finally {
      env.set(FULL, was);
    }
  };
  /** TF.js gives a piece of graphics memory back as the kind that is made at that moment: tell it which kind it was. */
  function rememberKinds(tm) {
    if (Object.hasOwn(tm, 'halves')) return;
    const { acquireTexture, releaseTexture } = tm;
    tm.halves = new WeakSet();
    tm.acquireTexture = function (...args) {
      const t = acquireTexture.apply(this, args);
      if (!TF.env().getBool(FULL)) tm.halves.add(t);
      return t;
    };
    tm.releaseTexture = function (t, ...rest) {
      return withFull(!tm.halves.has(t), () => releaseTexture.call(this, t, ...rest));
    };
  }
  function half(work) {
    if (half.off !== null || TF.getBackend() !== 'webgl' || !TF.env().getBool(FULL)) return work();
    rememberKinds(TF.backend().textureManager);
    return withFull(false, work);
  }
  half.off = null; // why not (null: it may be used)
  CRGA.half = half;
  /** Does this computer's graphics card calculate (nearly) the same that way? Asked once, before the model is loaded. */
  CRGA.checkHalf = async function checkHalf() {
    if (half.off !== null || !TF || TF.getBackend() !== 'webgl') return;
    const wave = (shape, k) => TF.tensor(Float32Array.from({ length: shape.reduce((a, b) => a * b, 1) }, (_, i) => Math.sin(k * i + (i % 7))), shape);
    /** what the model is made of, on a small scale */
    const small = () =>
      TF.tidy(() => {
        let h = TF.conv2d(wave([1, 24, 24, 3], 0.37), wave([4, 4, 3, 16], 0.11), 4, 'valid').reshape([36, 16]);
        const { mean, variance } = TF.moments(h, -1, true);
        h = h.sub(mean).div(variance.add(1e-5).sqrt());
        const q = TF.fused.matMul({ a: h, b: wave([16, 16], 0.19), transposeB: true, bias: wave([16], 0.7) });
        return TF.matMul(TF.softmax(TF.matMul(q, h, false, true).mul(0.05)), h);
      });
    try {
      await CRGA_precompile(() => [small(), half(small)]); // (or the page stands still until they're compiled: 0.7 s)
      const [a, b] = [small(), half(small)];
      const [x, y] = await Promise.all([a.data(), b.data()]);
      TF.dispose([a, b]);
      const off = x.reduce((m, v, i) => Math.max(m, Math.abs(v - y[i])), 0);
      if (!(off < 0.02)) half.off = `differs by ${off}`; // (also when it's no number)
    } catch (e) {
      half.off = (e && e.message) || String(e);
    }
    if (half.off !== null) console.warn('[GenderFilter] calculating with full precision:', half.off);
  };
  /** For the diagnostics */
  CRGA.precision = () => (half.off === null ? 'half' : `full (${half.off})`);
})();
