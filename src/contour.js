// Isochrone outlines: rasterise walking times onto a small grid around the
// origin, then trace iso-time lines with marching squares.
// Grid build runs once per origin; tracing runs every drag frame (~1 ms).

const BIG = 1e9;

// Build a cost grid (seconds) around the reached streets.
// Streets are sampled along their length; the space between streets gets a
// steep off-street penalty, so outlines hug the street network.
export function buildGrid({ coords, segU, segV, segLen, count, dist, speed, horizon, cell = 25, offStreet = 3 }) {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (let s = 0; s < count; s++) {
    const cu = dist[segU[s]], cv = dist[segV[s]];
    if (Math.min(cu, cv) > horizon) continue;
    for (const v of [segU[s], segV[s]]) {
      const lon = coords[2 * v], lat = coords[2 * v + 1];
      if (lon < minLon) minLon = lon; if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
    }
  }
  if (minLon === Infinity) return null;
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const mx = 111195 * k, my = 111195; // metres per degree
  const pad = 4 * cell;
  const lon0 = minLon - pad / mx, lat0 = minLat - pad / my;
  const W = Math.ceil(((maxLon - minLon) * mx + 2 * pad) / cell) + 1;
  const H = Math.ceil(((maxLat - minLat) * my + 2 * pad) / cell) + 1;
  const g = new Float32Array(W * H).fill(BIG);
  const gx = (lon) => ((lon - lon0) * mx) / cell;
  const gy = (lat) => ((lat - lat0) * my) / cell;

  for (let s = 0; s < count; s++) {
    const u = segU[s], v = segV[s];
    const cu = dist[u], cv = dist[v];
    if (Math.min(cu, cv) > horizon) continue;
    const L = segLen[s];
    const x1 = gx(coords[2 * u]), y1 = gy(coords[2 * u + 1]);
    const x2 = gx(coords[2 * v]), y2 = gy(coords[2 * v + 1]);
    const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 1.5));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const c = Math.min(cu + t * L, cv + (1 - t) * L);
      const idx = Math.round(y1 + (y2 - y1) * t) * W + Math.round(x1 + (x2 - x1) * t);
      if (c < g[idx]) g[idx] = c;
    }
  }

  // two-pass chamfer distance transform with the off-street cost
  const a = (cell * offStreet) / speed, d = a * Math.SQRT2;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let v = g[i];
      if (x > 0) v = Math.min(v, g[i - 1] + a);
      if (y > 0) {
        v = Math.min(v, g[i - W] + a);
        if (x > 0) v = Math.min(v, g[i - W - 1] + d);
        if (x < W - 1) v = Math.min(v, g[i - W + 1] + d);
      }
      g[i] = v;
    }
  }
  for (let y = H - 1; y >= 0; y--) {
    for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x;
      let v = g[i];
      if (x < W - 1) v = Math.min(v, g[i + 1] + a);
      if (y < H - 1) {
        v = Math.min(v, g[i + W] + a);
        if (x < W - 1) v = Math.min(v, g[i + W + 1] + d);
        if (x > 0) v = Math.min(v, g[i + W - 1] + d);
      }
      g[i] = v;
    }
  }
  return { g, W, H, lon0, lat0, mx, my, cell };
}

// edge pairs per marching-squares case; edges: 0 top, 1 right, 2 bottom, 3 left
const CASES = [
  [], [[3, 2]], [[2, 1]], [[3, 1]], [[0, 1]], [[3, 0], [2, 1]], [[0, 2]], [[3, 0]],
  [[3, 0]], [[0, 2]], [[3, 2], [0, 1]], [[0, 1]], [[3, 1]], [[2, 1]], [[3, 2]], [],
];

// Trace the iso-time line at `level` seconds; returns arrays of [lon, lat].
export function isoline(grid, level) {
  const { g, W, H, lon0, lat0, mx, my, cell } = grid;
  const hKey = (x, y) => y * W + x;
  const vKey = (x, y) => W * H + y * W + x;
  const pts = new Map();
  const segs = [];
  const ends = new Map();
  const addEnd = (key, s) => {
    const l = ends.get(key);
    if (l) l.push(s); else ends.set(key, [s]);
  };
  const lerp = (a, b) => {
    const t = (level - a) / (b - a);
    return t < 0 ? 0 : t > 1 ? 1 : t;
  };
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const tl = g[y * W + x], tr = g[y * W + x + 1];
      const bl = g[(y + 1) * W + x], br = g[(y + 1) * W + x + 1];
      const c = (tl <= level ? 8 : 0) | (tr <= level ? 4 : 0) | (br <= level ? 2 : 0) | (bl <= level ? 1 : 0);
      if (c === 0 || c === 15) continue;
      for (const [e1, e2] of CASES[c]) {
        const keys = [e1, e2].map((e) => {
          let key, px, py;
          if (e === 0) { key = hKey(x, y); px = x + lerp(tl, tr); py = y; }
          else if (e === 1) { key = vKey(x + 1, y); px = x + 1; py = y + lerp(tr, br); }
          else if (e === 2) { key = hKey(x, y + 1); px = x + lerp(bl, br); py = y + 1; }
          else { key = vKey(x, y); px = x; py = y + lerp(tl, bl); }
          if (!pts.has(key)) pts.set(key, [lon0 + (px * cell) / mx, lat0 + (py * cell) / my]);
          return key;
        });
        const s = segs.length;
        segs.push(keys);
        addEnd(keys[0], s);
        addEnd(keys[1], s);
      }
    }
  }
  // stitch segments into polylines
  const used = new Uint8Array(segs.length);
  const lines = [];
  const next = (key, from) => (ends.get(key) || []).find((s) => s !== from && !used[s]);
  for (let s0 = 0; s0 < segs.length; s0++) {
    if (used[s0]) continue;
    used[s0] = 1;
    const chain = [segs[s0][0], segs[s0][1]];
    for (const dir of [1, -1]) {
      let key = dir === 1 ? chain[chain.length - 1] : chain[0];
      let cur = s0;
      for (;;) {
        const s = next(key, cur);
        if (s === undefined) break;
        used[s] = 1;
        key = segs[s][0] === key ? segs[s][1] : segs[s][0];
        if (dir === 1) chain.push(key); else chain.unshift(key);
        cur = s;
      }
    }
    if (chain.length > 3) lines.push(chaikin(chain.map((k) => pts.get(k))));
  }
  return lines;
}

// one round of corner cutting: softens the grid staircase
function chaikin(line) {
  if (line.length < 3) return line;
  const closed = line[0][0] === line[line.length - 1][0] && line[0][1] === line[line.length - 1][1];
  const out = closed ? [] : [line[0]];
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, ay] = line[i], [bx, by] = line[i + 1];
    out.push([0.75 * ax + 0.25 * bx, 0.75 * ay + 0.25 * by], [0.25 * ax + 0.75 * bx, 0.25 * ay + 0.75 * by]);
  }
  if (closed) out.push(out[0]); else out.push(line[line.length - 1]);
  return out;
}
