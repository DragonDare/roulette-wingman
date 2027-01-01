/*
 * Who in this picture is alive? A poster, a photo or a painting moves only when the camera does: together with the wall.
 * Somebody in front of the camera moves on their own, also when they think they hold still (on the real site 36 of 37
 * faces by 0.2 px or more from one look to the next).
 *
 *   const watch = new CRGA.motion.Watch();
 *   watch.look(imageData, faces, performance.now());   each look: adds `who` to every face
 *   faces[0].who.alive                                 true: somebody, false: a picture, null: not known yet
 *
 * Phones are held in the hand: without the camera's part, everything on the wall "moves" by 1-40 px between two looks.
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

  /**
   * How far does the picture move at this point (in points of picture A)? t: [to the side, up or down, nearer, turned, and how much
   * more at the edges: when a phone is turned, its lens moves them up to 40 % further than the middle].
   */
  const shiftAt = (t, A, x, y) => {
    const X = (2 * x) / A.w - 1;
    const Y = (2 * y - A.h) / A.w;
    const edge = t[4] * X + t[5] * Y;
    return [t[0] + t[2] * X - t[3] * Y + edge * X, t[1] + t[3] * X + t[2] * Y + edge * Y];
  };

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

  /** Points with an edge, spread over the picture (or `only` this part), but not in `skip` ([x0, y0, x1, y1] in points of this level). -> [x, y, gx, gy, cell, ...] */
  function points({ w, h, d }, skip, only = null) {
    const size = w / CELLS;
    const rows = Math.max(1, Math.round(h / size));
    const cells = CELLS * rows;
    const step = w > 200 && !only ? 2 : 1;
    const [x0, y0, x1, y1] = only ? [Math.max(2, Math.ceil(only[0])), Math.max(2, Math.ceil(only[1])), Math.min(w - 2, only[2]), Math.min(h - 2, only[3])] : [2, 2, w - 2, h - 2];
    // (this runs over every point of the picture, several times a look: so first only where they are, and in which square)
    if (edgeAt.length < w * h) [edgeAt, edgeIn, inOrder] = [new Int32Array(w * h), new Uint16Array(w * h), new Int32Array(w * h)];
    const column = new Uint16Array(w);
    for (let x = 0; x < w; x++) column[x] = Math.min(CELLS - 1, Math.floor(x / size));
    const count = new Int32Array(cells + 1);
    const open = new Uint8Array(w);
    let n = 0;
    for (let y = y0; y < y1; y += step) {
      open.fill(1);
      for (const r of skip) if (y >= r[1] && y <= r[3]) open.fill(0, Math.max(0, Math.ceil(r[0])), Math.max(0, Math.floor(r[2]) + 1));
      const row = Math.min(rows - 1, Math.floor(y / size)) * CELLS;
      for (let x = x0, i = y * w + x0; x < x1; x += step, i += step) {
        if (!open[x]) continue;
        const gx = (d[i + 1] - d[i - 1]) / 2;
        const gy = (d[i + w] - d[i - w]) / 2;
        if (gx * gx + gy * gy < EDGE * EDGE) continue;
        const c = row + column[x];
        edgeAt[n] = i;
        edgeIn[n++] = c;
        count[c + 1]++;
      }
    }
    // ... then square by square, and of each only some, evenly spread
    for (let c = 0; c < cells; c++) count[c + 1] += count[c];
    const next = count.slice();
    for (let k = 0; k < n; k++) inOrder[next[edgeIn[k]]++] = edgeAt[k];
    const list = [];
    for (let c = 0; c < cells; c++) {
      const many = count[c + 1] - count[c];
      const every = Math.max(1, many / PER_CELL);
      for (let k = 0; k < many; k += every) {
        const i = inOrder[count[c] + Math.floor(k)];
        list.push(i % w, Math.floor(i / w), (d[i + 1] - d[i - 1]) / 2, (d[i + w] - d[i - w]) / 2, c);
      }
    }
    return { list, cells };
  }
  let [edgeAt, edgeIn, inOrder] = [new Int32Array(0), new Uint16Array(0), new Int32Array(0)]; // (used again and again)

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

  const HELD = 0.5; // px: the camera moves
  const DEPTH = 0.12; // so much more than the wall may a picture move that hangs or stands a little in front of it
  const boxOf = (f, m) => [f.x - m * f.width, f.y - m * f.height, f.x + (1 + m) * f.width, f.y + (1 + m) * f.height];
  const within = (rects, x, y) => rects.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]);
  /**
   * The way the picture went, as a whole: to the side, up or down, turned, nearer. (What moves differently is outvoted.)
   * @param skip parts that are left out, [x0, y0, x1, y1] in px
   * @param only this part, which has gone about so far (from)
   * @returns see shiftAt (in points of the largest level; at half the picture's width from the middle) or null: can't tell
   */
  function follow(now, was, skip, { only = null, from = null } = {}) {
    let t = from ? [-from[0] / 4, -from[1] / 4, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0];
    const j = new Float64Array(7);
    const LIGHT = 6; // (the last unknown: a lamp goes on, the camera adjusts. Not a movement)
    for (let l = from ? 1 : 3; l >= 0; l--) {
      const A = now.levels[l];
      const B = was.levels[l];
      const k = 2 << l;
      const { list } = points(A, skip.map((r) => r.map((v) => v / k)), only && only.map((v) => v / k));
      const n = list.length / 5;
      if (n < (only ? 40 : 60)) return null;
      const cx = A.w / 2;
      const cy = A.h / 2;
      const s = A.w / 2;
      let light = 0;
      for (const near of NEAR[l]) {
        const a = new Float64Array(49);
        const b = new Float64Array(7);
        let inside = 0;
        for (let i = 0; i < 5 * n; i += 5) {
          const x = list[i];
          const y = list[i + 1];
          const X = (x - cx) / s;
          const Y = (y - cy) / s;
          const edge = t[4] * X + t[5] * Y; // (as shiftAt does it)
          const u = x + t[0] + t[2] * X - t[3] * Y + edge * X;
          const v = y + t[1] + t[3] * X + t[2] * Y + edge * Y;
          const left = at(B, u - 1, v);
          const right = at(B, u + 1, v);
          const up = at(B, u, v - 1);
          const down = at(B, u, v + 1);
          if (!(left + right + up + down < Infinity)) continue; // (outside)
          inside++;
          const e = (left + right + up + down) / 4 - (A.d[y * A.w + x - 1] + A.d[y * A.w + x + 1] + A.d[(y - 1) * A.w + x] + A.d[(y + 1) * A.w + x]) / 4 - light;
          const gx = (list[i + 2] + (right - left) / 2) / 2;
          const gy = (list[i + 3] + (down - up) / 2) / 2;
          // (what is off by more than `near` points has less and less of a say)
          const g = 1 / (1 + (e * e) / (near * near * (gx * gx + gy * gy) + 4)) ** 2;
          const out = gx * X + gy * Y;
          j[0] = gx;
          j[1] = gy;
          j[2] = out;
          j[3] = gy * X - gx * Y;
          j[4] = out * X;
          j[5] = out * Y;
          j[6] = -1;
          for (let p = 0; p < 7; p++) {
            const w = g * j[p];
            for (let q = p; q < 7; q++) a[7 * p + q] += w * j[q];
            b[p] -= w * e;
          }
        }
        if (inside < 0.5 * n) return null;
        for (let p = 0; p < 7; p++) {
          a[8 * p] *= 1.0005;
          for (let q = 0; q < p; q++) a[7 * p + q] = a[7 * q + p];
        }
        // (the edges: as a usual lens does it, unless the picture clearly says something else)
        const usual = ((0.64 * A.w) / Math.max(A.w, A.h)) ** 2;
        for (const p of [4, 5]) {
          const firm = 0.01 * a[8 * (p - 4)];
          a[8 * p] += firm;
          b[p] += firm * (usual * t[p - 4] - t[p]);
        }
        const step = solve(a, b, 7);
        if (!step) return null;
        for (let p = 0; p < LIGHT; p++) t[p] += step[p];
        light += step[LIGHT];
        if (Math.max(...t.map(Math.abs)) > 0.4 * s) return null; // (lost)
      }
      if (l) t = t.map((v) => 2 * v);
    }
    return t;
  }

  /**
   * The points of this picture that aren't on a face, and which of them are close to one (hair, a frame), or below one of the
   * `people` (shoulders, clothes).
   */
  function outside(now, faces, people) {
    const A = now.levels[0];
    const { list, cells } = points(A, faces.map((f) => boxOf(f, 0.1).map((v) => v / 2)));
    const around = [...faces.map((f) => [f.x - 0.8 * f.width, f.y - 0.8 * f.height, f.x + 1.8 * f.width, f.y + 1.3 * f.height]), ...people.map((f) => [f.x - 1.4 * f.width, f.y + f.height, f.x + 2.4 * f.width, now.height])].map((r) => r.map((v) => v / 2));
    const near = new Uint8Array(list.length / 5);
    for (let i = 0; i < near.length; i++) near[i] = within(around, list[5 * i], list[5 * i + 1]) ? 1 : 0;
    return { list, cells, near };
  }

  /** ... of `only` this part of it. */
  function part(now, only, skip) {
    const { list, cells } = points(now.levels[0], skip.map((r) => r.map((v) => v / 2)), only.map((v) => v / 2));
    return { list, cells, near: new Uint8Array(list.length / 5) };
  }

  /**
   * Did the squares of the picture go that way (t; null: they stood still)?
   * @returns { px: how far that is (at the edge of the picture), away: squares away from every face, far: those of them that went
   *   that way, rest: how well they fit (px; three of four of them better), surely: the same without what may be a measuring error,
   *   near, agree: as away and far, for the squares close to a face, grain: how much the brightness flickers (squared) }
   */
  function check(now, was, t, { list, cells, near }) {
    const [A, B] = [now.levels[0], was.levels[0]];
    const sums = Array.from({ length: cells }, () => [new Float64Array(10), new Float64Array(10)]);
    for (let i = 0, k = 0; i < list.length; i += 5, k++) {
      const x = list[i];
      const y = list[i + 1];
      let e;
      if (t) {
        const [dx, dy] = shiftAt(t, A, x, y);
        e = at(B, x + dx, y + dy) - A.d[y * A.w + x];
        if (e !== e) continue; // eslint-disable-line no-self-compare
      } else e = B.d[y * A.w + x] - A.d[y * A.w + x];
      add(sums[list[i + 4]][near[k]], list[i + 2], list[i + 3], e);
    }
    const px = t ? 2 * (Math.hypot(t[0], t[1]) + Math.hypot(t[2], t[3])) : 0;
    const c = { t: t || [0, 0, 0, 0, 0, 0], px, away: 0, far: 0, near: 0, agree: 0, rest: 0, grain: 0 };
    const off = [];
    const surely = [];
    const grain = [];
    for (const m of sums) {
      for (const close of [0, 1]) {
        if (m[close][8] < 10) continue;
        const s = shiftOf(m[close]);
        const o = 2 * Math.hypot(s.dx, s.dy);
        grain.push(s.rest);
        const ok = o < 0.2 + 0.1 * Math.max(0, px - HELD);
        if (close) c.near++, (c.agree += ok);
        else c.away++, (c.far += ok), off.push(o), surely.push(Math.max(0, o - s.err));
      }
    }
    off.sort((a, b) => a - b);
    if (off.length) c.rest = off[Math.floor(0.75 * (off.length - 1))];
    if (off.length) c.surely = surely.sort((a, b) => a - b)[Math.floor(0.75 * (off.length - 1))];
    if (grain.length) c.grain = grain.sort((a, b) => a - b)[Math.floor(0.5 * (grain.length - 1))];
    return c;
  }

  const SQUARES = 4; // so many of the room, away from every face, at least, to be sure
  /**
   * How has the camera moved? What most of the picture away from all faces agrees on: not at all, or like this. (People move
   * differently, and two of them can fill half of the picture: first everybody is left out, with hair and body. Only if there
   * isn't enough left, one after the other: the others may be posters, and move with the wall.)
   * @returns { t, px: how far (at the edge of the picture), sure: the room says so, rest: how well it fits (px) } or null: can't tell
   * In front of a bare wall there is nothing else that moves than people: then "the camera" may be somebody's hair and
   * shoulders, or a picture and its frame. (Not `sure`: see Watch.)
   */
  function camera(now, was, faces = []) {
    // (two of them may be people: the biggest ones that aren't known as pictures)
    const big = [...faces].sort((a, b) => (a.who?.alive === false) - (b.who?.alive === false) || b.width - a.width).slice(0, 2);
    const room = outside(now, faces, big);
    now.grain = 0;
    const good = (c) => c.away >= SQUARES && c.far >= 0.6 * c.away;
    const still = check(now, was, null, room);
    now.grain = still.grain;
    if (good(still) && still.rest < 0.12) return { ...still, sure: true };
    // (one of the faces hasn't moved at all, nor has what is around it: a picture and the wall. Then the camera hasn't, either)
    const stands = (f) => {
      const o = own(now, was, f);
      if (!o || o.plain || o.px >= 0.15 || o.err >= 0.1) return false;
      const wall = [f.x - 0.8 * f.width, f.y - 0.8 * f.height, f.x + 1.8 * f.width, f.y + 1.3 * f.height];
      const c = check(now, was, null, part(now, wall, [boxOf(f, 0.1)]));
      return c.away >= 3 && c.far >= 0.6 * c.away;
    };
    if (still.away < SQUARES) return faces.some(stands) ? { ...still, sure: true } : null;
    const far = (t, f) => 2 * Math.hypot(...shiftAt(t, now.levels[0], (f.x + f.width / 2) / 2, (f.y + f.height / 2) / 2));
    let best = null;
    for (const out of big.length > 1 ? [big, [big[0]], [big[1]]] : [big]) {
      const t = follow(now, was, faces.map((f) => (out.includes(f) ? [f.x - 0.5 * f.width, f.y - 0.5 * f.height, f.x + 1.5 * f.width, now.height] : boxOf(f, 0.1))));
      if (!t) continue;
      const c = check(now, was, t, room);
      if (good(c)) return { ...(good(still) && still.rest <= c.rest ? still : c), sure: true };
      if (!best || c.far + c.agree > best.far + best.agree) best = c;
    }
    if (good(still)) return { ...still, sure: true };
    if (!best) return null;
    if (best.px >= HELD && faces.some((f) => stands(f) && far(best.t, f) > 0.5)) return { ...still, sure: true };
    if (best.far + best.agree < 0.5 * (best.away + best.near) || best.away + best.near < 6) return null;
    return { ...best, sure: best.px < HELD };
  }

  /** Does the camera move? 0: no, 1: yes, and a little in between (0.5 px may be nothing but a call that is getting sharper). */
  const moves = (cam) => Math.max(0, Math.min(1, (cam.px - 0.3) / 1.2));
  /** All errors are larger in the dark, and when a small video is enlarged. */
  const roughness = (dark, scale) => (dark ? 1.4 : 1) * (scale > 1 ? 0.6 + 0.4 * scale : 1);
  const EARLY_MS = 1500;
  const LAG = 0.5; // while the camera moves, parts of a video call are updated late (see SEEN_WELL), in the dark even later
  /**
   * So far (px) a picture on the wall may seem to move by itself, because all this is not exact: 98 of 100 looks at one are below,
   * 9 of 10 looks at people above (test/sim/rooms.mjs).
   * @param cam from camera(), or null: can't tell, but it stands on a desk
   * @param rough see roughness
   * @param early the first moments of a call: its picture is still getting sharper, and everything in it seems to move a little
   * @param matters there are several faces, and one of them may be a woman's: then it matters a lot who is a picture. (A man alone,
   *   or only men: they go in either case, and soon)
   */
  const limit = (cam, { rough, early, dark, matters }) => rough * ((early ? 0.3 : 0.2) + (cam ? moves(cam) * (dark ? 1.8 : 1) * ((matters ? LAG : 0) + 0.3 * cam.rest + 0.03 * Math.max(0, cam.px - HELD)) : 0.2));
  /**
   * A movement can be seen well if it changes so much more than what the video gets wrong anyway. A call doesn't bother to update
   * what hardly changes: the inside of a dark photo stays behind its own bright frame, by up to half a pixel, and more in the dark.
   * (With a camera that stands still there is nothing to update, and very little is wrong.)
   */
  const SEEN_WELL = 2;
  const SEEN_WELL_STILL = 0.3;

  /**
   * How much does one look speak for somebody (above 0) or for a picture (below 0)? [z, that much]; z: how far it has moved, in
   * limits, and how well that can be seen. In recorded rooms the odds are twice as clear (their logarithm); the real world has
   * more surprises.
   */
  const MOVED = [[0.1, -1.5], [0.2, -1.2], [0.35, -0.5], [0.5, 0], [0.7, 0.5], [1, 1.3], [1.4, 1.8], [2, 2.2]];
  /** The same for how badly somebody and what is around them fit to one stiff movement (see stiff). */
  const STIFF = [[0.3, -1.2], [0.5, -0.7], [0.8, 0], [1.2, 0.2], [1.8, 0.6], [3, 0.9]];
  function speaks(z, table) {
    if (z <= table[0][0]) return table[0][1];
    for (let i = 1; i < table.length; i++) {
      const [a, b] = [table[i - 1], table[i]];
      if (z < b[0]) return a[1] + ((b[1] - a[1]) * Math.log(z / a[0])) / Math.log(b[0] / a[0]);
    }
    return table[table.length - 1][1];
  }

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
   * @returns { dx, dy, err: how exactly that is known, edges: how much there is to go by, differs: how different the two pictures
   *   are, rest: ... and still are after that shift (brightness, squared) }
   */
  function shiftOf(m) {
    const n = m[8];
    const [xx, xy, yy] = [m[0] - (m[3] * m[3]) / n, m[1] - (m[3] * m[4]) / n, m[2] - (m[4] * m[4]) / n];
    const [xe, ye] = [m[5] - (m[3] * m[7]) / n, m[6] - (m[4] * m[7]) / n];
    const more = 0.02 * (xx + yy) + 1e-3 * n; // (edges in one direction only: nothing is known about the other one)
    const [p, r] = [xx + more, yy + more];
    const det = p * r - xy * xy;
    if (!(det > 0)) return { dx: 0, dy: 0, err: Infinity, edges: 0, differs: 0, rest: Infinity };
    const dx = (r * xe - xy * ye) / det;
    const dy = (p * ye - xy * xe) / det;
    const rest = Math.max(0, m[9] - (m[7] * m[7]) / n - (dx * xe + dy * ye)) / n; // what the shift doesn't explain
    const least = (p + r - Math.sqrt((p - r) ** 2 + 4 * xy * xy)) / 2;
    // (2: the points are not independent)
    return { dx, dy, err: 2 * Math.sqrt(rest / least), edges: (xx + yy) / n, differs: Math.max(0, m[9] - (m[7] * m[7]) / n) / n, rest };
  }

  /**
   * How far has what is in this part of the picture moved, beyond what the camera has?
   * @param cam from camera(), or null: it stands still
   * @returns { px, err: how exactly that is known (px), least: ... it has gone at least so far, seen: how much brightness that
   *   movement has changed, compared with what the video gets wrong everywhere, plain: too little to see there } or null (too small)
   */
  function own(now, was, { x, y, width, height }, cam = null) {
    const [A, B] = [now.levels[0], was.levels[0]];
    const [x0, y0, x1, y1] = [Math.max(1, Math.round(x / 2)), Math.max(1, Math.round(y / 2)), Math.min(A.w - 2, Math.round((x + width) / 2)), Math.min(A.h - 2, Math.round((y + height) / 2))];
    if (x1 - x0 < 4 || y1 - y0 < 4) return null;
    const step = Math.max(1, Math.floor((x1 - x0) / 60)); // (a big face: not every point)
    const m = new Float64Array(10);
    const t = cam ? cam.t : null;
    for (let v = y0; v <= y1; v += step) {
      const Y = (2 * v - A.h) / A.w;
      for (let u = x0; u <= x1; u += step) {
        const i = v * A.w + u;
        let b;
        let bl;
        let br;
        let bu;
        let bd;
        if (t) {
          const X = (2 * u) / A.w - 1; // (as shiftAt does it)
          const edge = t[4] * X + t[5] * Y;
          const p = u + (t[0] + t[2] * X - t[3] * Y + edge * X);
          const q = v + (t[1] + t[3] * X + t[2] * Y + edge * Y);
          b = at(B, p, q);
          bl = at(B, p - 1, q);
          br = at(B, p + 1, q);
          bu = at(B, p, q - 1);
          bd = at(B, p, q + 1);
        } else {
          b = B.d[i];
          bl = B.d[i - 1];
          br = B.d[i + 1];
          bu = B.d[i - A.w];
          bd = B.d[i + A.w];
        }
        const gx = (A.d[i + 1] - A.d[i - 1] + br - bl) / 4;
        const gy = (A.d[i + A.w] - A.d[i - A.w] + bd - bu) / 4;
        const e = b - A.d[i];
        if (gx === gx && gy === gy && e === e) add(m, gx, gy, e); // eslint-disable-line no-self-compare
      }
    }
    if (m[8] < 12) return null;
    const s = shiftOf(m);
    const { dx, dy, edges, differs, rest } = s;
    // How different it looks, beyond the grain of this video, tells how far it has gone when that is too far for the shift above to
    // follow. (Judged by its own rest instead, somebody who moved a lot was "too grainy to tell")
    const usual = cam ? cam.grain : now.grain ?? rest; // (in the room around it)
    const grain = Math.min(rest, 1.5 * usual + 0.3);
    const plain = edges < Math.max(0.1, 0.5 * grain);
    const err = s.err * Math.sqrt(Math.max(1, usual / Math.max(rest, 1e-3)));
    // A picture that hangs or stands a little in front of the wall lags behind it, exactly along the way the camera goes, by up to
    // DEPTH of it. That isn't a movement of its own
    const [cx, cy] = t ? shiftAt(t, A, (x + width / 2) / 2, (y + height / 2) / 2) : [0, 0];
    const way = cx * cx + cy * cy;
    const lag = way > 0.06 ? Math.max(-DEPTH, Math.min(DEPTH, (dx * cx + dy * cy) / way)) : 0;
    const least = plain ? 0 : Math.max(0, 2 * Math.sqrt(Math.max(0, differs - 2 * grain) / edges) - 2 * DEPTH * Math.sqrt(way));
    return { px: Math.max(least, 2 * Math.hypot(dx - lag * cx, dy - lag * cy)), least, err: 2 * err, seen: Math.max(0, differs - rest) / Math.max(usual, 0.2), plain };
  }

  /**
   * A photo moves as one stiff board, with everything around the face in it. Somebody's head moves against their own shoulders.
   * How much of this face, and of what is around it, does not fit to one single movement?
   * @param from [dx, dy] about how far the face went since the older picture (px; from where it was found)
   * @returns { off: px (three of four squares fit better), went } or null: can't tell
   */
  function stiff(now, was, f, from, others) {
    const only = [f.x - 0.45 * f.width, f.y - 0.4 * f.height, f.x + 1.45 * f.width, f.y + 1.6 * f.height];
    // (without what belongs to somebody else: hair, shoulders)
    const skip = others.map((g) => [g.x - 0.4 * g.width, g.y - 0.4 * g.height, g.x + 1.4 * g.width, g.y + 2 * g.height]);
    const t = follow(now, was, skip, { only, from });
    if (!t) return null;
    const c = check(now, was, t, part(now, only, skip));
    return c.away < 4 ? null : { off: c.surely, went: Math.hypot(...from) };
  }

  /** The very same picture? (the video stands still for a moment) */
  function same(now, was) {
    const a = now.levels[2].d;
    const b = was.levels[2].d;
    for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 0.01) return false;
    return true;
  }

  const SOMEBODY = 1;
  const PICTURE = -2;
  /**
   * How much the look of a face says, added to what its movement says: the second model has seen it with what is around it, a frame,
   * the wall, shoulders (body-net.js, faceReal: odds, > 0: rather a real face than one on a picture). Whoever goes on moving is
   * somebody in the end, and what stands perfectly still for long is not. Of 11,000 faces that weren't used for teaching it, 91 of 100
   * real ones are above 1.4, and 5 of 100 on pictures. (Below -3 there is one real face for 160 on pictures.)
   * @param main the only face there is, or the one that looks most real: that may be her, in the dark. Looking like a picture is never
   *   enough then, it must stand still as well: or she would be "nobody there", and be skipped for it. (Until that is clear nobody
   *   is judged: see `flat`)
   */
  const LOOKS_REAL = 3;
  const FLAT = -0.5; // below that it looks like a picture: 92 of 100 on pictures do, and 3 of 100 real ones
  const LOOKS_FLAT = -5;
  const appearance = (r, main = false) => Math.max(main ? -1.5 : LOOKS_FLAT, Math.min(LOOKS_REAL, 1.2 * (r - 1.2)));
  /** One face, over several looks. */
  class Track {
    constructor(now) {
      this.since = now;
      this.sum = 0; // what all looks say together: above 0 for somebody, below for a picture
      this.looks = 0;
      this.moves = 0; // ... in so many of them it has clearly moved by itself
      this.forGood = false;
      this.best = 0; // how sure the detector was at best that it is a face
      this.maybeWoman = false;
      this.px = null; // how far, the last time
      this.cam = null; // and the camera
      this.rest = null; // ... and how well the room fits to that
      this.way = []; // the last looks: how far
      this.asked = 0; // so often the second model has looked at it,
      this.real = null; // ... and what it says on average (odds)
      this.main = false; // it is the only one, or looks more real than the others
    }
    /** The second model has looked at this face. @param r see appearance */
    seen(r) {
      this.real = this.real == null ? r : (this.real * this.asked + r) / (this.asked + 1);
      this.asked++;
    }
    /** It looks like a picture, and hasn't moved so often by itself that this doesn't matter. */
    get flat() {
      return this.real != null && this.real < FLAT && !(this.moves >= 3 && this.sum + appearance(this.real) >= SOMEBODY);
    }
    /** What its look says (see appearance). */
    get look() {
      return this.real == null ? 0 : appearance(this.real, this.main);
    }
    /** What movement and look say together: above 0 for somebody, below for a picture. */
    get total() {
      return this.sum + this.look;
    }
    /** How far it usually moves from one look to the next (px); null: not known. */
    get usual() {
      const l = [...this.way].sort((a, b) => a - b);
      return l.length < 3 ? null : l[l.length >> 1];
    }
    /** One more look: how much it speaks for somebody (see speaks). */
    hear(e) {
      // (a hand passing in front of a poster looks like a movement as well: what was a picture needs more to be somebody)
      this.sum = Math.max(-6, Math.min(8, this.sum + (e > 0 && this.sum <= PICTURE ? e / 2 : e)));
      this.looks++;
      if (e >= 0.7) this.moves++;
      if (this.sum >= 6) this.forGood = true;
    }
    /**
     * true: somebody. false: a picture (or something else that only looks like a face). null: not known yet.
     * One movement is enough at first. Who has moved often enough is somebody for good, however still they sit then.
     */
    get alive() {
      // (after so many movements nothing else counts any more)
      if (this.moves >= 6 && this.sum >= 6) return true;
      return !this.flat && (this.forGood || this.total >= SOMEBODY) ? true : this.total <= PICTURE ? false : null;
    }
    /** It stands still while the camera or somebody else moves: a picture, whatever it looks like. */
    get still() {
      return this.sum <= PICTURE;
    }
    /** Enough to be a second person beside somebody. */
    get certain() {
      return !this.flat && this.total >= 2.5 && (this.moves >= 2 || this.asked >= 2);
    }
  }

  const CLEAR = 0.6; // certainly a face
  const A_MAN = 0.75; // ... and a man's
  const KEEP = 6; // pictures
  const OLD_MS = 950; // compared with one from up to so long ago: the longer, the more somebody has moved who sits still
  const OLDEST_MS = 2500;
  const BESIDE_MS = 2500; // somebody who was seen so long ago is still there
  /** Tells people from pictures, look by look. One per video; forget() when somebody new comes. */
  class Watch {
    constructor() {
      this.forget();
    }
    forget() {
      this.pictures = []; // { at, pic }
      this.tracks = [];
      this.since = null; // the first look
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
     * @param dark a dim room  @param scale the video was enlarged so many times
     * Adds to each face `who`: its Track (`who.alive`), also when it isn't known yet: it will be.
     */
    look(image, faces, now, { dark = false, scale = 1 } = {}) {
      this.since ??= now;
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
        // (not clearly a man, in one look at least; or nobody has said)
        if (!(f.gender === 'male' && f.prob >= A_MAN)) t.maybeWoman = true;
        f.who = t;
      }
      // (the same picture again says nothing about anybody, and is no use to compare with)
      if (this.pictures.length && same(pic, this.pictures[this.pictures.length - 1].pic)) return;
      if (was) {
        // (nothing away from the faces says so: a wide picture comes from a camera on a desk, and that stands still. Only an
        // upright one comes from a phone)
        let cam = camera(pic, was.pic, faces);
        if (cam && !cam.sure && pic.height <= pic.width) cam = null;
        // It can't be told for sure how a phone has moved (nothing on the wall): then everything may move, and "the camera" may be
        // somebody's own hair and shoulders. What helps then is that a photo is stiff
        const unsure = pic.height > pic.width && !(cam && cam.sure);
        const far = faces.map((f) => own(pic, was.pic, f, cam));
        const rough = roughness(dark, scale);
        const here = this.tracks.filter((t) => now - t.at < BESIDE_MS);
        const matters = here.length > 1 && here.some((t) => t.maybeWoman);
        const most = limit(cam, { rough, early: now - this.since < EARLY_MS, dark, matters });
        const well = SEEN_WELL_STILL + (matters ? (cam ? moves(cam) : 1) * (SEEN_WELL - SEEN_WELL_STILL) : 0);
        const says = faces.map((f, i) => {
          const o = far[i];
          if (o) Object.assign(f.who, { px: o.px, cam: cam ? cam.px : null, rest: cam ? cam.rest : null, way: [...f.who.way, o.px].slice(-7) });
          if (unsure) {
            const before = was.where.get(f.who);
            const s = before && stiff(pic, was.pic, f, [f.who.x - before[0], f.who.y - before[1]], faces.filter((g) => g !== f));
            return s ? speaks(s.off / (rough * (0.35 + 0.01 * s.went)), STIFF) / (dark ? 2 : 1) : 0; // (in the dark that is mostly noise)
          }
          if (!o || o.plain) return 0;
          const z = Math.max(o.px / (most + o.err), o.least / (1.5 * most));
          // (not known exactly enough: then only a clear movement says something)
          if (o.err >= most && z < 1) return 0;
          // (what can hardly be seen says nothing: see SEEN_WELL)
          const e = speaks(Math.min(z, Math.sqrt(o.seen / well)), MOVED);
          return z < 0.7 ? e : Math.max(0, e);
        });
        faces.forEach((f, i) => says[i] >= 0 && f.who.hear(says[i]));
        faces.forEach((f, i) => {
          if (says[i] >= 0) return;
          // Standing still: nobody does, if the camera does as well. But somebody in bed with the phone in their hand moves
          // together with the pillow: then it only says something beside somebody else, not much smaller, who does move by
          // themselves (or did a moment ago: a face isn't found in every look). And a face this big is surely whoever holds the phone
          const other = (t) => t !== f.who && t.certain && t.best >= CLEAR && now - t.at < BESIDE_MS && t.size >= 0.5 * f.who.size;
          const held = unsure || (cam && cam.px >= HELD);
          const alone = !this.tracks.some(other);
          // (and with nobody else there it may be somebody who sits very still: that takes a little longer)
          f.who.hear((held && alone) || (unsure && f.width >= 0.35 * pic.width) ? 0 : alone ? 0.7 * says[i] : says[i]);
        });
      }
      this.pictures = [...this.pictures, { at: now, pic, where: new Map(faces.map((f) => [f.who, [f.who.x, f.who.y]])) }].slice(-KEEP);
    }
  }

  CRGA.motion = { picture, camera, shiftAt, own, Watch, Track };
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
