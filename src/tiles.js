// City-wide data comes as square tiles (see scripts/build_data.py). The app only
// downloads the tiles in walking range of the start, then stitches them into one
// graph in the same DTR2 layout parseGraph reads, so routing and drawing are unchanged.

// 45 min at 1.3 m/s is 3.51 km along streets, plus up to 400 m snapping to the nearest street.
export const NEED_KM = 4.0;
// load a little wider than needed so small moves of the start don't reload anything
export const LOAD_KM = 4.8;

const KM_PER_DEG_LAT = 111.32;

// keys of existing tiles whose square comes within `km` of the point
export function tilesNear(manifest, lon, lat, km) {
  const { tile, lon0, lat0, tiles } = manifest;
  const kx = KM_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  const dLon = km / kx, dLat = km / KM_PER_DEG_LAT;
  const x0 = Math.floor((lon - dLon - lon0) / tile), x1 = Math.floor((lon + dLon - lon0) / tile);
  const y0 = Math.floor((lat - dLat - lat0) / tile), y1 = Math.floor((lat + dLat - lat0) / tile);
  const keys = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      const key = `${x}_${y}`;
      if (!tiles[key]) continue;
      // nearest point of the tile square to the start
      const w = lon0 + x * tile, s = lat0 + y * tile;
      const nx = Math.max(w, Math.min(lon, w + tile)), ny = Math.max(s, Math.min(lat, s + tile));
      if (Math.hypot((nx - lon) * kx, (ny - lat) * KM_PER_DEG_LAT) <= km) keys.push(key);
    }
  }
  return keys;
}

// is there any street data at this point?
export function covered(manifest, lon, lat) {
  const x = Math.floor((lon - manifest.lon0) / manifest.tile), y = Math.floor((lat - manifest.lat0) / manifest.tile);
  return Boolean(manifest.tiles[`${x}_${y}`]);
}

export function parseTile(buffer) {
  const view = new DataView(buffer);
  const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 4));
  if (magic !== "DTT1") throw new Error(`bad tile file: ${magic}`);
  const start = view.getUint32(4, true), n = view.getUint32(8, true), m = view.getUint32(12, true);
  let off = 16;
  const take = (Type, len) => {
    const arr = new Type(buffer.slice(off, off + len * Type.BYTES_PER_ELEMENT));
    off += len * Type.BYTES_PER_ELEMENT;
    return arr;
  };
  return {
    start, n, m,
    coords: take(Float32Array, n * 2), offsets: take(Uint32Array, n + 1),
    targets: take(Uint32Array, m), costs: take(Float32Array, m), kinds: take(Uint8Array, m),
  };
}

// Stitch tiles into one DTR2 buffer. Edges into tiles that aren't loaded are dropped:
// they lead further than anyone can walk in the time limit.
// Returns the buffer and toLocal(globalId) → local id, or -1 when not loaded.
export function assemble(parsed) {
  const tiles = parsed.slice().sort((a, b) => a.start - b.start);
  const base = [];
  let n = 0;
  for (const t of tiles) { base.push(n); n += t.n; }
  const toLocal = (g) => {
    let lo = 0, hi = tiles.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, t = tiles[mid];
      if (g < t.start) hi = mid - 1;
      else if (g >= t.start + t.n) lo = mid + 1;
      else return base[mid] + g - t.start;
    }
    return -1;
  };
  // count kept edges first
  let m = 0;
  for (const t of tiles) for (let e = 0; e < t.m; e++) if (toLocal(t.targets[e]) >= 0) m++;
  const bytes = 12 + n * 8 + (n + 1) * 4 + m * 4 + m * 4 + m;
  const buffer = new ArrayBuffer(bytes);
  new Uint8Array(buffer, 0, 4).set([68, 84, 82, 50]); // "DTR2"
  const view = new DataView(buffer);
  view.setUint32(4, n, true);
  view.setUint32(8, m, true);
  let off = 12;
  const coords = new Float32Array(buffer, off, n * 2); off += n * 8;
  const offsets = new Uint32Array(buffer, off, n + 1); off += (n + 1) * 4;
  const targets = new Uint32Array(buffer, off, m); off += m * 4;
  const costs = new Float32Array(buffer, off, m); off += m * 4;
  const kinds = new Uint8Array(buffer, off, m);
  let node = 0, edge = 0;
  for (const t of tiles) {
    coords.set(t.coords, node * 2);
    for (let i = 0; i < t.n; i++) {
      offsets[node++] = edge;
      for (let e = t.offsets[i]; e < t.offsets[i + 1]; e++) {
        const v = toLocal(t.targets[e]);
        if (v < 0) continue;
        targets[edge] = v;
        costs[edge] = t.costs[e];
        kinds[edge] = t.kinds[e];
        edge++;
      }
    }
  }
  offsets[n] = edge;
  return { buffer, toLocal, n, m };
}
