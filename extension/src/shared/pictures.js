/*
 * Simple comparisons of tiny pictures (no models):
 *   samePicture - are two videos showing the same thing? (one stranger shown twice is no group chat)
 *   sameScene   - is it still the same person in the same room, a moment later?
 *   findSplit   - is one video really two people's videos, side by side or one above the other?
 *
 * The limits were measured on FairFace photos with webcam noise, compression and dark rooms:
 *   samePicture: the same video twice 100 %, two different strangers 0.1 % (also in very dark rooms)
 *   sameScene:   the same person after moving 99.6 %, two different strangers 3 %
 *   findSplit:   split screens 96-100 % (in the dark 86-99 %); normal pictures 1 % of 701 real
 *                photos of people in their rooms (2.3 % before the line had to go all the way
 *                through). main.js also wants a face in each half, three times in a row.
 * Pure logic, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});
  const FLAT = 3; // less contrast than this (0-255): camera off or covered, nothing to compare

  /** Correlation of two RGBA pictures of the same size, or null if one of them is (nearly) one colour. */
  function likeness(a, b) {
    let ma = 0;
    let mb = 0;
    let n = 0;
    for (let i = 0; i < a.length; i++) {
      if (i % 4 === 3) continue; // alpha
      ma += a[i];
      mb += b[i];
      n++;
    }
    ma /= n;
    mb /= n;
    let va = 0;
    let vb = 0;
    let ab = 0;
    for (let i = 0; i < a.length; i++) {
      if (i % 4 === 3) continue;
      const x = a[i] - ma;
      const y = b[i] - mb;
      va += x * x;
      vb += y * y;
      ab += x * y;
    }
    if (Math.sqrt(va / n) < FLAT || Math.sqrt(vb / n) < FLAT) return null;
    return ab / Math.sqrt(va * vb);
  }
  const samePicture = (a, b) => (likeness(a, b) ?? 0) > 0.9;
  /** (Nearly) one colour: the camera is off, covered, or in a black room. */
  const isFlat = (a) => {
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      let squares = 0;
      for (let i = c; i < a.length; i += 4) {
        sum += a[i];
        squares += a[i] * a[i];
      }
      const n = a.length / 4;
      if (Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2)) >= FLAT) return false;
    }
    return true;
  };
  /** true / false, or null when it can't be told (both dark). One dark, one not: somebody else. */
  const sameScene = (a, b) => {
    const dark = isFlat(a);
    if (dark !== isFlat(b)) return false;
    if (dark) return null;
    const l = likeness(a, b);
    return l != null && l > 0.5;
  };

  const SPLIT = { share: 0.4, stands: 2, third: 0.2, gaps: [0, 1, 2, 3, 4] };
  /**
   * Two videos put together meet in one straight line (or a narrow gap) through the middle: many
   * rows of the picture jump at exactly that place, clearly more than right beside it, and more than
   * at (nearly) any other place in the picture (hair, patterned clothes, shelves jump everywhere).
   * And the line goes all the way through: in each `third` of it there are some. The edge of a door or a
   * cupboard isn't that long (a woman was skipped for one: her face above it, somebody else's below).
   * @param g grey values (0-255), row by row
   * @returns 'x' (side by side) | 'y' (one above the other) | null
   */
  function findSplit(g, w, h) {
    const look = (len, rows, at) => {
      const step = (r, k) => Math.abs(at(r, k) - at(r, k - 1));
      /** share of the rows (or only of these) with a jump at c and, `gap` further on, another one */
      const share = (c, gap, from = 0, to = rows) => {
        let hits = 0;
        for (let r = from; r < to; r++) {
          const d = gap ? Math.min(step(r, c), step(r, c + gap)) : step(r, c);
          if (d > 5 && d > 1.5 * Math.max(step(r, c - 3), step(r, c - 2), step(r, c + gap + 2), step(r, c + gap + 3))) hits++;
        }
        return hits / (to - from);
      };
      let found = 0;
      for (const gap of SPLIT.gaps) {
        const middle = [];
        const others = [];
        for (let c = 5; c < len - 5 - gap; c++) {
          const off = Math.abs(c + gap / 2 - len / 2);
          if (off <= 2) middle.push(c);
          else if (off > 5) others.push(c);
        }
        const best = Math.max(...middle.map((c) => share(c, gap)));
        if (best < SPLIT.share || best <= found) continue; // (nearly always: the rest is rarely needed)
        const rest = others.map((c) => share(c, gap)).sort((x, y) => x - y);
        if (best < SPLIT.stands * rest[Math.floor(rest.length * 0.9)]) continue;
        const through = [0, 1, 2].every((k) => middle.some((c) => share(c, gap, Math.round((k * rows) / 3), Math.round(((k + 1) * rows) / 3)) >= SPLIT.third));
        if (through) found = best;
      }
      return found;
    };
    const x = look(w, h, (r, k) => g[r * w + k]);
    const y = look(h, w, (r, k) => g[k * w + r]);
    if (!x && !y) return null;
    return x >= y ? 'x' : 'y';
  }

  Object.assign(CRGA, { samePicture, sameScene, findSplit });
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
