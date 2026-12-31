/*
 * Who in this picture is alive? A poster, a photo or a painting moves only when the camera does: together with the wall.
 * Somebody in front of the camera moves on their own, also when they think they hold still (on the real site 36 of 37
 * faces by 0.2 px or more from one look to the next).
 *
 *   const watch = new CRGA.motion.Watch();
 *   watch.look(imageData, faces, performance.now());   each look: adds `who` to every face
 *   faces[0].who.alive                                 true: somebody, false: a picture, null: not known yet
 *
 * Phones are held in the hand: without the camera's part, everything on the wall "moves" by 1-10 px between two looks.
 * Pure arithmetic on numbers, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  /** A little softer (1 2 1, across and down): an edge can be followed from further away, and grain counts less. */
  function soften(d, w, h) {
    const t = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const r = y * w;
      t[r] = d[r];
      t[r + w - 1] = d[r + w - 1];
      for (let x = 1; x < w - 1; x++) t[r + x] = (d[r + x - 1] + 2 * d[r + x] + d[r + x + 1]) / 4;
    }
    for (let x = 0; x < w; x++) {
      d[x] = t[x];
      d[(h - 1) * w + x] = t[(h - 1) * w + x];
    }
    for (let i = w; i < w * (h - 1); i++) d[i] = (t[i - w] + 2 * t[i] + t[i + w]) / 4;
    return d;
  }

  /** The picture (green: most of the brightness) at half its size, and three times half of that. */
  function picture({ data, width, height }) {
    let w = width >> 1;
    let h = height >> 1;
    let d = new Float32Array(w * h);
    const row = 4 * width;
    for (let y = 0, k = 0; y < h; y++) for (let x = 0, i = 2 * y * row + 1; x < w; x++, i += 8) d[k++] = (data[i] + data[i + 4] + data[i + row] + data[i + row + 4]) / 4;
    const levels = [{ w, h, d: soften(d, w, h) }];
    for (let l = 1; l < 4; l++) {
      const from = levels[l - 1];
      [w, h] = [from.w >> 1, from.h >> 1];
      d = new Float32Array(w * h);
      for (let y = 0, k = 0; y < h; y++) for (let x = 0, i = 2 * y * from.w; x < w; x++, i += 2) d[k++] = (from.d[i] + from.d[i + 1] + from.d[i + from.w] + from.d[i + from.w + 1]) / 4;
      levels.push({ w, h, d: soften(d, w, h) });
    }
    return { width, height, levels };
  }

  /** Solves the n equations a x = b (a: symmetric, row by row; both are used up). null: they don't say enough. */
  function solve(a, b, n) {
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(a[r * n + c]) > Math.abs(a[p * n + c])) p = r;
      if (Math.abs(a[p * n + c]) < 1e-9) return null;
      if (p !== c) {
        for (let k = 0; k < n; k++) [a[c * n + k], a[p * n + k]] = [a[p * n + k], a[c * n + k]];
        [b[c], b[p]] = [b[p], b[c]];
      }
      for (let r = c + 1; r < n; r++) {
        const f = a[r * n + c] / a[c * n + c];
        for (let k = c; k < n; k++) a[r * n + k] -= f * a[c * n + k];
        b[r] -= f * b[c];
      }
    }
    for (let c = n - 1; c >= 0; c--) {
      for (let k = c + 1; k < n; k++) b[c] -= a[c * n + k] * b[k];
      b[c] /= a[c * n + c];
    }
    return b;
  }

  const CELLS = 8; // the picture is looked at in 8 columns of squares, each with the same say
  const PER_CELL = 32; // points in each
  const EDGE = 2.5; // so much brighter from one point to the next: something to go by
  const NEAR = [[2, 1.5, 1, 0.7, 0.5], [1.5, 1, 0.7, 0.5], [2, 1.5, 1, 0.7], [2, 1.5, 1.2, 1]]; // (points, per size of the picture; one try after the other)

  /** Points with an edge, spread over the picture, but not in `skip` ([x0, y0, x1, y1] in points of this level). -> [x, y, gx, gy, cell, ...] */
  function points({ w, h, d }, skip) {
    const size = w / CELLS;
    const rows = Math.max(1, Math.round(h / size));
    const cells = Array.from({ length: CELLS * rows }, () => []);
    const step = w > 200 ? 2 : 1;
    for (let y = 2; y < h - 2; y += step) {
      const across = skip.filter((s) => y >= s[1] && y <= s[3]);
      const row = Math.min(rows - 1, Math.floor(y / size)) * CELLS;
      for (let x = 2; x < w - 2; x += step) {
        if (across.length && across.some((s) => x >= s[0] && x <= s[2])) continue;
        const i = y * w + x;
        const gx = (d[i + 1] - d[i - 1]) / 2;
        const gy = (d[i + w] - d[i - w]) / 2;
        if (gx * gx + gy * gy < EDGE * EDGE) continue;
        cells[row + Math.min(CELLS - 1, Math.floor(x / size))].push(x, y, gx, gy);
      }
    }
    const out = [];
    cells.forEach((l, c) => {
      const n = l.length / 4;
      const every = Math.max(1, n / PER_CELL);
      for (let k = 0; k < n; k += every) {
        const i = 4 * Math.floor(k);
        out.push(l[i], l[i + 1], l[i + 2], l[i + 3], c);
      }
    });
    return { list: out, cells: cells.length };
  }

  /** Brightness between the points; NaN outside the picture. */
  function at({ w, h, d }, x, y) {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) return NaN;
    const a = x - x0;
    const b = y - y0;
    const i = y0 * w + x0;
    return (d[i] * (1 - a) + d[i + 1] * a) * (1 - b) + (d[i + w] * (1 - a) + d[i + w + 1] * a) * b;
  }

  /**
   * How has the camera moved? What most squares of the picture agree on: to the side, up or down, turned, nearer. (What moves
   * differently, like people, is outvoted. The faces themselves are left out, and of `person` also the hair and the body.)
   * @param faces [{ x, y, width, height }]  @param person the one of them who is most likely alive (the biggest)
   * @returns { t: [tx, ty, zoom, turn], px: how far (at the edge of the picture), agree: share of the squares that moved like
   *   that, squares: how many of them there are to go by, sure: squares away from every face moved like that, rest: how well
   *   those fit (px; three of four of them better) } or null: can't tell
   * In front of a bare wall there is nothing else that moves than people: then "the camera" may be somebody's hair and
   * shoulders, or a picture and its frame. (Not `sure`: see Watch.) If more of what is away from the faces stands still, or
   * one of the faces does, so does the camera.
   */
  function camera(now, was, faces = [], person = null) {
    let t = [0, 0, 0, 0]; // in points of the current size; zoom and turn: at half the picture's width from the middle
    let last = null;
    for (let l = 3; l >= 0; l--) {
      const A = now.levels[l];
      const B = was.levels[l];
      const k = 2 << l;
      const skip = faces.map((f) => (f === person ? [f.x - 0.5 * f.width, f.y - 0.5 * f.height, f.x + 1.5 * f.width, now.height] : [f.x - 0.1 * f.width, f.y - 0.1 * f.height, f.x + 1.1 * f.width, f.y + 1.1 * f.height]).map((v) => v / k));
      const { list, cells } = points(A, skip);
      const n = list.length / 5;
      if (n < 60) return null;
      const cx = A.w / 2;
      const cy = A.h / 2;
      const s = A.w / 2;
      let light = 0; // (a lamp goes on, the camera adjusts: not a movement)
      for (const near of NEAR[l]) {
        const a = new Float64Array(25);
        const b = new Float64Array(5);
        let inside = 0;
        for (let i = 0; i < 5 * n; i += 5) {
          const x = list[i];
          const y = list[i + 1];
          const X = (x - cx) / s;
          const Y = (y - cy) / s;
          const u = x + t[0] + t[2] * X - t[3] * Y;
          const v = y + t[1] + t[3] * X + t[2] * Y;
          const [left, right, up, down] = [at(B, u - 1, v), at(B, u + 1, v), at(B, u, v - 1), at(B, u, v + 1)];
          if (!(left + right + up + down < Infinity)) continue; // (outside)
          inside++;
          const e = (left + right + up + down) / 4 - (A.d[y * A.w + x - 1] + A.d[y * A.w + x + 1] + A.d[(y - 1) * A.w + x] + A.d[(y + 1) * A.w + x]) / 4 - light;
          const gx = (list[i + 2] + (right - left) / 2) / 2;
          const gy = (list[i + 3] + (down - up) / 2) / 2;
          // (what is off by more than `near` points has less and less of a say)
          const g = 1 / (1 + (e * e) / (near * near * (gx * gx + gy * gy) + 4)) ** 2;
          const j = [gx, gy, gx * X + gy * Y, gy * X - gx * Y, -1];
          for (let p = 0; p < 5; p++) {
            for (let q = p; q < 5; q++) a[5 * p + q] += g * j[p] * j[q];
            b[p] -= g * j[p] * e;
          }
        }
        if (inside < 0.5 * n) return null;
        for (let p = 0; p < 5; p++) {
          a[6 * p] *= 1.0005;
          for (let q = 0; q < p; q++) a[5 * p + q] = a[5 * q + p];
        }
        const step = solve(a, b, 5);
        if (!step) return null;
        for (let p = 0; p < 4; p++) t[p] += step[p];
        light += step[4];
        if (Math.max(...t.map(Math.abs)) > 0.4 * s) return null; // (lost)
      }
      last = { A, B, list, n, cells };
      if (l) t = t.map((v) => 2 * v);
    }
    // which squares went that way, and which have not moved at all?
    const { A, B, list, n, cells } = last;
    // (hair, a frame; shoulders)
    const around = faces.flatMap((f) => [[f.x - 0.8 * f.width, f.y - 0.8 * f.height, f.x + 1.8 * f.width, f.y + 1.3 * f.height], [f.x - 1.4 * f.width, f.y + f.height, f.x + 2.4 * f.width, f.y + 3.5 * f.height]]).map((r) => r.map((v) => v / 2));
    const sums = Array.from({ length: cells }, () => ({ with: new Float64Array(10), without: new Float64Array(10), way: 0, near: 0 }));
    for (let i = 0; i < 5 * n; i += 5) {
      const x = list[i];
      const y = list[i + 1];
      const [dx, dy] = shiftAt(t, A, x, y);
      const e = at(B, x + dx, y + dy) - A.d[y * A.w + x];
      if (e !== e) continue; // eslint-disable-line no-self-compare
      const m = sums[list[i + 4]];
      add(m.with, list[i + 2], list[i + 3], e);
      add(m.without, list[i + 2], list[i + 3], B.d[y * A.w + x] - A.d[y * A.w + x]);
      m.way += 2 * Math.hypot(dx, dy);
      if (around.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3])) m.near++;
    }
    const px = 2 * (Math.hypot(t[0], t[1]) + Math.hypot(t[2], t[3]));
    let [squares, agree, far, still] = [0, 0, 0, 0];
    const off = [];
    for (const m of sums) {
      const k = m.with[8];
      if (k < 10) continue;
      squares++;
      const away = m.near < 0.5 * k;
      const o = 2 * shiftOf(m.with);
      if (away) off.push(o);
      if (o < 0.2 + 0.2 * Math.max(0, px - HELD)) {
        agree++;
        if (away) far++;
      }
      if (away && m.way / k > 0.4 && 2 * shiftOf(m.without) < 0.15) still++;
    }
    if (squares < 6) return null;
    if (px >= HELD) {
      const stands = (f) => {
        const o = own(now, was, f);
        const [dx, dy] = shiftAt(t, A, (f.x + f.width / 2) / 2, (f.y + f.height / 2) / 2);
        return !!o && !o.plain && o.px < 0.15 && o.err < 0.1 && 2 * Math.hypot(dx, dy) > 0.5;
      };
      if (still > far || faces.some(stands)) return { t: [0, 0, 0, 0], px: 0, agree: 1, squares, sure: true, rest: 0 };
    }
    off.sort((a, b) => a - b);
    return { t, px, agree: agree / squares, squares, sure: px < HELD || far >= 3, rest: off.length ? off[Math.floor(0.75 * (off.length - 1))] : 0 };
  }

  const HELD = 0.5; // px: the camera moves
  /**
   * So far (px) may a picture on the wall seem to move by itself while the camera moves. The room says how exact all this is:
   * nothing in it moves, and still it doesn't fit to the last tenth of a pixel, because it has depth, or the video is small or
   * dark. Recorded rooms, looks in a good / small / dark video: pictures get above `most` in 0 / 0 / 1 of 100, people in 91 / 80 / 65.
   */
  const limits = (cam, dark) => {
    if (!cam || cam.px < HELD) return { most: 0.2, least: 0.2 };
    const way = cam.px - HELD;
    return { most: 0.2 + (dark ? 2 : 1) * (2 * cam.rest + 0.06 * way), least: 0.2 + 0.5 * cam.rest + 0.03 * way };
  };

  const shiftAt = (t, A, x, y) => {
    const [X, Y] = [(2 * x) / A.w - 1, (2 * y - A.h) / A.w];
    return [t[0] + t[2] * X - t[3] * Y, t[1] + t[3] * X + t[2] * Y];
  };
  // sums for one part of the picture: xx xy yy, x y (for a change of the light), xe ye e, n, ee
  function add(m, gx, gy, e) {
    m[0] += gx * gx;
    m[1] += gx * gy;
    m[2] += gy * gy;
    m[3] += gx;
    m[4] += gy;
    m[5] += gx * e;
    m[6] += gy * e;
    m[7] += e;
    m[8]++;
    m[9] += e * e;
  }
  /**
   * How far has it moved, in points? (Lucas-Kanade: the shift that explains the differences best, and a change of the light)
   * all: { far, err: how exactly that is known, plain: too little to see in all the grain }
   */
  function shiftOf(m, all = false) {
    const n = m[8];
    const [xx, xy, yy] = [m[0] - (m[3] * m[3]) / n, m[1] - (m[3] * m[4]) / n, m[2] - (m[4] * m[4]) / n];
    const [xe, ye] = [m[5] - (m[3] * m[7]) / n, m[6] - (m[4] * m[7]) / n];
    const more = 0.02 * (xx + yy) + 1e-3 * n; // (edges in one direction only: nothing is known about the other one)
    const [p, r] = [xx + more, yy + more];
    const det = p * r - xy * xy;
    if (!(det > 0)) return all ? { far: 0, err: Infinity, plain: true } : 0;
    const dx = (r * xe - xy * ye) / det;
    const dy = (p * ye - xy * xe) / det;
    if (!all) return Math.hypot(dx, dy);
    const rest = Math.max(0, m[9] - (m[7] * m[7]) / n - (dx * xe + dy * ye)) / n; // what the shift doesn't explain
    const least = (p + r - Math.sqrt((p - r) ** 2 + 4 * xy * xy)) / 2;
    return { far: Math.hypot(dx, dy), err: 2 * Math.sqrt(rest / least), plain: (xx + yy) / n < Math.max(0.5, rest) }; // (2: the points are not independent)
  }

  /**
   * How far has what is in this part of the picture moved, beyond what the camera has?
   * @param cam from camera(), or null: it stands still
   * @returns { px, err: how exactly that is known (px), plain: too little to see there to tell } or null (too small)
   */
  function own(now, was, { x, y, width, height }, cam = null) {
    const [A, B] = [now.levels[0], was.levels[0]];
    const [x0, y0, x1, y1] = [Math.max(1, Math.round(x / 2)), Math.max(1, Math.round(y / 2)), Math.min(A.w - 2, Math.round((x + width) / 2)), Math.min(A.h - 2, Math.round((y + height) / 2))];
    if (x1 - x0 < 4 || y1 - y0 < 4) return null;
    const step = Math.max(1, Math.floor((x1 - x0) / 60)); // (a big face: not every point)
    const m = new Float64Array(10);
    const t = cam ? cam.t : null;
    for (let v = y0; v <= y1; v += step) {
      for (let u = x0; u <= x1; u += step) {
        const i = v * A.w + u;
        const [dx, dy] = t ? shiftAt(t, A, u, v) : [0, 0];
        const [b, bl, br, bu, bd] = t ? [at(B, u + dx, v + dy), at(B, u + dx - 1, v + dy), at(B, u + dx + 1, v + dy), at(B, u + dx, v + dy - 1), at(B, u + dx, v + dy + 1)] : [B.d[i], B.d[i - 1], B.d[i + 1], B.d[i - A.w], B.d[i + A.w]];
        const gx = (A.d[i + 1] - A.d[i - 1] + br - bl) / 4;
        const gy = (A.d[i + A.w] - A.d[i - A.w] + bd - bu) / 4;
        const e = b - A.d[i];
        if (gx === gx && gy === gy && e === e) add(m, gx, gy, e); // eslint-disable-line no-self-compare
      }
    }
    if (m[8] < 12) return null;
    const { far, err, plain } = shiftOf(m, true);
    return { px: 2 * far, err: 2 * err, plain };
  }

  /** The very same picture? (the video stands still for a moment) */
  function same(now, was) {
    const a = now.levels[2].d;
    const b = was.levels[2].d;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 0.01) return false;
    return true;
  }

  const VOTES = 10;
  /** One face, over several looks. */
  class Track {
    constructor(now) {
      this.since = now;
      this.votes = []; // the last looks: moved by itself? true, false, or null: can't tell
      this.moves = 0; // ... all of them
      this.looks = 0;
      this.best = 0; // how sure the detector was at best that it is a face
      this.px = null; // how far, the last time
      this.cam = null; // and the camera
      this.way = []; // the last looks: how far
    }
    /** How far it usually moves from one look to the next (px); null: not known. */
    get usual() {
      const l = [...this.way].sort((a, b) => a - b);
      return l.length < 3 ? null : l[l.length >> 1];
    }
    vote(moved) {
      this.votes = [...this.votes, moved].slice(-VOTES);
      this.looks++;
      if (moved) this.moves++;
    }
    /**
     * true: somebody. false: a picture (or something else that only looks like a face). null: not known yet.
     * One movement is enough at first. After standing still it takes two, and later half of the looks: a hand passing in front
     * of a poster looks like a movement as well. Who has moved often enough is somebody for good, however still they sit.
     */
    get alive() {
      if (this.moves >= 6 && this.moves >= 0.5 * this.looks) return true;
      const n = this.votes.length;
      const yes = this.votes.filter(Boolean).length;
      if (yes && (yes === n || yes >= Math.max(2, (n < 6 ? 0.4 : 0.5) * n))) return true;
      return this.votes.filter((v) => v === false).length >= 2 ? false : null;
    }
    /** Without any doubt: moves in nearly every look. */
    get lively() {
      return this.moves >= 3 && this.moves >= 0.7 * this.looks;
    }
    /** Enough to be a second person beside somebody: a poster in a dark, grainy video seems to move now and then. */
    get certain() {
      return this.alive === true && this.moves >= 2 && this.moves >= 0.6 * this.looks;
    }
  }

  const CLEAR = 0.6; // certainly a face
  const KEEP = 6; // pictures
  const OLD_MS = 950; // compared with one from up to so long ago: the longer, the more somebody has moved who sits still
  const OLDEST_MS = 2500;
  /** Tells people from pictures, look by look. One per video; forget() when somebody new comes. */
  class Watch {
    constructor() {
      this.forget();
    }
    forget() {
      this.pictures = []; // { at, pic }
      this.tracks = [];
    }
    /** The face that was seen here before, or null. */
    at({ x, y, width, height }) {
      const s = Math.min(width, height);
      let best = null;
      let near = 0.6;
      for (const t of this.tracks) {
        const d = Math.hypot(t.x - x - width / 2, t.y - y - height / 2) / Math.max(s, t.size);
        if (d < near && s < 1.8 * t.size && t.size < 1.8 * s) [best, near] = [t, d];
      }
      return best;
    }
    /**
     * @param image what the faces were found in: { data, width, height }
     * @param quality 'dark' | 'small' (enlarged) | 'good'
     * Adds to each face `who`: its Track (`who.alive`), also when it isn't known yet: it will be.
     */
    look(image, faces, now, quality = 'good') {
      this.tracks = this.tracks.filter((t) => now - t.at < 5000);
      if (!faces.length) return;
      const pic = picture(image);
      this.pictures = this.pictures.filter((p) => now - p.at < OLDEST_MS && p.pic.width === pic.width && p.pic.height === pic.height);
      const was = this.pictures.find((p) => now - p.at <= OLD_MS) || this.pictures[this.pictures.length - 1];
      const found = [];
      for (const f of faces) {
        let t = this.at(f);
        if (!t || found.includes(t)) this.tracks.push((t = new Track(now)));
        found.push(t);
        Object.assign(t, { x: f.x + f.width / 2, y: f.y + f.height / 2, size: Math.min(f.width, f.height), at: now, best: Math.max(t.best, f.score ?? 1) });
        f.who = t;
      }
      // (the same picture again says nothing about anybody, and is no use to compare with)
      if (this.pictures.length && same(pic, this.pictures[this.pictures.length - 1].pic)) return;
      if (was) {
        // Whoever is alive as far as we know, or may be, is left out: the biggest one first. If that doesn't leave enough to go by
        // (the biggest is a poster?), the next one
        const people = [...faces].sort((a, b) => (b.who.alive === true) - (a.who.alive === true) || (a.who.alive === false) - (b.who.alive === false) || b.who.size - a.who.size);
        let cam = null;
        for (const person of people.slice(0, 3)) {
          const c = camera(pic, was.pic, faces, person);
          if (c && c.agree >= 0.5) {
            // (nothing away from the faces says so: a wide picture comes from a camera on a desk, and that stands still. Only
            // an upright one comes from a phone)
            cam = c.sure || pic.height > pic.width ? c : null;
            break;
          }
        }
        // (in between: can't tell. If it isn't sure that it is the camera that moves: a picture moves exactly like its own frame,
        // somebody never quite like their hair and shoulders. In a dark, grainy video that can't be seen)
        const far = faces.map((f) => own(pic, was.pic, f, cam));
        const { least, most } = !cam || cam.sure ? limits(cam, quality === 'dark') : { least: 0.15, most: quality === 'good' ? 0.3 : 0.2 + 0.4 * cam.px };
        const moved = far.map((o) => !!o && o.px >= most + 2 * o.err);
        faces.forEach((f, i) => {
          const o = far[i];
          if (!o) return;
          Object.assign(f.who, { px: o.px, cam: cam ? cam.px : null, way: [...f.who.way, o.px].slice(-7) });
          // (a phone, and it can't be told how it was moved: then everything may move. Only a face this big is surely whoever holds it)
          if (moved[i] && !cam && pic.height > pic.width && f.width < 0.35 * pic.width) return f.who.vote(null);
          if (moved[i]) return f.who.vote(true);
          if (o.px >= least || o.plain || o.err >= least) return f.who.vote(null);
          // Standing still: nobody does, if the camera does as well. But somebody in bed with the phone in their hand moves
          // together with the pillow: then it only says something beside somebody else, not much smaller, who clearly does move
          // by themselves
          const held = cam && cam.px >= HELD;
          const other = (g, k) => k !== i && (g.score ?? 1) >= CLEAR && g.who.size >= 0.5 * f.who.size && (g.who.lively || (moved[k] && far[k].px >= 2 * most));
          f.who.vote(held && !faces.some(other) ? null : false);
        });
      }
      this.pictures = [...this.pictures, { at: now, pic }].slice(-KEEP);
    }
  }

  CRGA.motion = { picture, camera, own, Watch };
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
