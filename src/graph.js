// Walking graph: parsing, nearest-node lookup and bounded Dijkstra.
// Pure functions over typed arrays, shared by the Web Worker and the tests.

export function parseGraph(buffer) {
  const view = new DataView(buffer);
  const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
  if (magic !== "DTR1" && magic !== "DTR2") throw new Error(`bad graph file: ${magic}`);
  const n = view.getUint32(4, true);
  const m = view.getUint32(8, true);
  let off = 12;
  const take = (Type, len) => {
    const arr = new Type(buffer.slice(off, off + len * Type.BYTES_PER_ELEMENT));
    off += len * Type.BYTES_PER_ELEMENT;
    return arr;
  };
  const coords = take(Float32Array, n * 2);
  const offsets = take(Uint32Array, n + 1);
  const targets = take(Uint32Array, m);
  const costs = take(Float32Array, m);
  // DTR2 adds the street character of each edge (0 ordinary, 1 pleasant, 2 main road, 3 steps)
  const kinds = magic === "DTR2" ? take(Uint8Array, m) : new Uint8Array(m);
  return { n, m, coords, offsets, targets, costs, kinds };
}

// Uniform grid over node coordinates: O(1)-ish nearest node for a tap.
export function buildIndex(graph, cell = 0.002) {
  const { n, coords } = graph;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = coords[2 * i], y = coords[2 * i + 1];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const cols = Math.floor((maxX - minX) / cell) + 1;
  const rows = Math.floor((maxY - minY) / cell) + 1;
  const counts = new Uint32Array(cols * rows + 1);
  const cellOf = (i) =>
    Math.floor((coords[2 * i + 1] - minY) / cell) * cols + Math.floor((coords[2 * i] - minX) / cell);
  for (let i = 0; i < n; i++) counts[cellOf(i) + 1]++;
  for (let c = 1; c < counts.length; c++) counts[c] += counts[c - 1];
  const items = new Uint32Array(n);
  const fill = counts.slice();
  for (let i = 0; i < n; i++) items[fill[cellOf(i)]++] = i;
  return { minX, minY, maxX, maxY, cell, cols, rows, starts: counts, items };
}

// Equirectangular metres: accurate to well under 1% at city scale.
export function metres(lon1, lat1, lon2, lat2) {
  const k = Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180));
  const dx = (lon2 - lon1) * k, dy = lat2 - lat1;
  return Math.sqrt(dx * dx + dy * dy) * 111195;
}

export function nearestNode(graph, index, lon, lat, maxRings = 6) {
  const { coords } = graph;
  const { minX, minY, cell, cols, rows, starts, items } = index;
  const cx = Math.floor((lon - minX) / cell), cy = Math.floor((lat - minY) / cell);
  let best = -1, bestD = Infinity;
  for (let r = 0; r <= maxRings; r++) {
    for (let gy = cy - r; gy <= cy + r; gy++) {
      for (let gx = cx - r; gx <= cx + r; gx++) {
        if (Math.max(Math.abs(gx - cx), Math.abs(gy - cy)) !== r) continue;
        if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) continue;
        const c = gy * cols + gx;
        for (let k = starts[c]; k < starts[c + 1]; k++) {
          const i = items[k];
          const d = metres(lon, lat, coords[2 * i], coords[2 * i + 1]);
          if (d < bestD) { bestD = d; best = i; }
        }
      }
    }
    // a ring further out can still hold a closer node, so look one ring past the first hit
    if (best >= 0 && r >= 1) break;
  }
  return { node: best, distance: bestD };
}

// Binary min-heap keyed by float cost, storing node ids. Lazy deletion:
// stale entries are skipped on pop instead of doing decrease-key.
class Heap {
  constructor(cap) {
    this.keys = new Float64Array(cap);
    this.vals = new Uint32Array(cap);
    this.size = 0;
  }
  push(key, val) {
    if (this.size === this.keys.length) this.grow();
    let i = this.size++;
    const { keys, vals } = this;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p]; vals[i] = vals[p]; i = p;
    }
    keys[i] = key; vals[i] = val;
  }
  pop() {
    const { keys, vals } = this;
    const top = vals[0], topKey = keys[0];
    const key = keys[--this.size], val = vals[this.size];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.size) break;
      if (c + 1 < this.size && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= key) break;
      keys[i] = keys[c]; vals[i] = vals[c]; i = c;
    }
    keys[i] = key; vals[i] = val;
    this.lastKey = topKey;
    return top;
  }
  grow() {
    const k = new Float64Array(this.keys.length * 2); k.set(this.keys); this.keys = k;
    const v = new Uint32Array(this.vals.length * 2); v.set(this.vals); this.vals = v;
  }
}

// Shortest walking time (seconds) from `source` to every node, up to `limit`.
// Unreached nodes stay Infinity. `startCost` covers the walk from the tapped
// point to the snapped street node. Returns costs and predecessor tree, plus
// for each node how many seconds of its shortest path run on pleasant ways
// (nice) and on main roads or steps (rough). These ride along the tree for free.
// Edge kind flag: road on a campus, gated community or office park (access=private).
export const PRIVATE = 16;

// Private roads may be used only while the path has not yet touched a public
// street: you can walk out of the campus you start in, never cut through one.
export function dijkstra(graph, source, limit, startCost = 0) {
  const { n, offsets, targets, costs: w, kinds } = graph;
  const dist = new Float32Array(n).fill(Infinity);
  const pred = new Int32Array(n).fill(-1);
  const nice = new Float32Array(n);
  const rough = new Float32Array(n);
  const out = new Uint8Array(n); // 1 once the path has used a public street
  const done = new Uint8Array(n);
  const heap = new Heap(1 << 14);
  dist[source] = startCost;
  heap.push(startCost, source);
  // a start on a public street (even at a compound's gate) counts as outside already
  for (let e = offsets[source]; e < offsets[source + 1]; e++) if (!(kinds && kinds[e] & PRIVATE)) out[source] = 1;
  let settled = 0;
  while (heap.size) {
    const u = heap.pop();
    if (done[u]) continue;
    const du = heap.lastKey;
    if (du > limit) break;
    done[u] = 1;
    settled++;
    for (let e = offsets[u]; e < offsets[u + 1]; e++) {
      const raw = kinds ? kinds[e] : 0;
      const priv = raw & PRIVATE;
      if (priv && out[u]) continue;
      const v = targets[e];
      const nd = du + w[e];
      if (nd < dist[v]) {
        dist[v] = nd;
        pred[v] = u;
        const k = raw & 15;
        nice[v] = nice[u] + (k === 1 ? w[e] : 0);
        rough[v] = rough[u] + (k >= 2 ? w[e] : 0);
        out[v] = out[u] | (priv ? 0 : 1);
        heap.push(nd, v);
      }
    }
  }
  // nodes pushed but beyond the limit are not exact; clear them
  for (let i = 0; i < n; i++) if (!done[i]) dist[i] = Infinity;
  return { dist, pred, nice, rough, settled };
}

export function pathTo(pred, target) {
  const path = [];
  for (let v = target; v !== -1; v = pred[v]) path.push(v);
  return path.reverse();
}

// One-way walking budget for a time window.
// Round trip: walk there, stay, walk back on the same shortest path.
export function oneWayBudget(totalMin, { roundTrip = true, stayMin = 0 } = {}) {
  const t = roundTrip ? (totalMin - stayMin) / 2 : totalMin;
  return Math.max(0, t);
}
