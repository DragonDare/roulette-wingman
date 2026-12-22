/*
 * Compiles a model's graphics programs all at once instead of one after the other.
 *
 * TensorFlow.js compiles each WebGL program when it is first used and waits for it: ~240 programs,
 * 14 s after loading the page on a Windows laptop, with the page frozen in between. The graphics
 * driver can compile many at the same time, in the background (KHR_parallel_shader_compile). So
 * trace(), a function that runs a model once on empty input, is run without calculating anything,
 * just to collect the programs; then wait until the driver is done with them (14 s -> 2-3 s).
 * If it returns its results (tensors), the programs that fetch them from the graphics card are included.
 *
 *   await CRGA.precompile(() => forward(zeros));    // false: not possible here, nothing happened
 */
(function () {
  const CRGA = (globalThis.CRGA = globalThis.CRGA || {});
  const TF = globalThis.faceapi && globalThis.faceapi.tf; // the TF.js loaded with this file
  const FLAG = 'ENGINE_COMPILE_ONLY';
  const KEEP = 'WEBGL_DELETE_TEXTURE_THRESHOLD';
  const STUCK_MS = 4000; // no program done for so long: give up waiting (each is then finished when it's needed)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
      if (unfinished(p) && !TF.env().getBool(FLAG)) finish(b, { [key]: p });
      return p;
    };
  }

  /**
   * Runs trace() without calculating: TF.js then only makes the programs. It would still take graphics
   * memory for every result and move all weights there (1 GB for the body model), so it's given
   * stand-ins, which are never drawn to. (All of this happens in one go: no real check comes in between.)
   */
  function dryRun(b, trace) {
    const tm = b.textureManager;
    const own = [tm, b.gpgpu].map((o) => Object.getOwnPropertyDescriptors(o));
    TF.env().set(FLAG, true);
    tm.acquireTexture = () => ({ texture: null, texShape: null, standIn: true });
    const release = tm.releaseTexture;
    tm.releaseTexture = function (t, ...rest) {
      if (!t || !t.standIn) release.call(this, t, ...rest);
    };
    b.gpgpu.uploadDenseMatrixToTexture = b.gpgpu.uploadPixelDataToTexture = () => {};
    try {
      TF.tidy(() => {
        const results = trace();
        for (const t of results ? [].concat(results) : []) b.disposeIntermediateTensorInfo(b.decode(t.dataId)); // (as read() does)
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
    for (const t0 = performance.now(); performance.now() - t0 < 2 * STUCK_MS; await sleep(15)) {
      if (gl.isContextLost()) return false;
      const s = gl.clientWaitSync(fence, 0, 0); // (doesn't wait: only looks)
      if (s === gl.ALREADY_SIGNALED || s === gl.CONDITION_SATISFIED) {
        gl.deleteSync(fence);
        return true;
      }
    }
    return false;
  }

  /** Never fails: whatever couldn't be prepared is compiled when it's needed, as without this. */
  CRGA.precompile = (trace) =>
    precompile(trace).catch((e) => {
      console.debug('[GenderFilter] precompiling failed', e);
      return false;
    });
  async function precompile(trace) {
    const b = TF && TF.getBackend() === 'webgl' ? TF.backend() : null;
    const ext = b && b.gpgpu && b.gpgpu.parallelCompilationExtension;
    if (!ext || !b.binaryCache || !b.getAndSaveBinary || !b.getUniformLocations || !b.checkCompileCompletion || !b.decode || !b.disposeIntermediateTensorInfo) return false;
    guard(b);
    dryRun(b, trace);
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
})();
