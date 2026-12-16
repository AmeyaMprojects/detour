import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { tilesNear, parseTile, assemble, NEED_KM } from "../src/tiles.js";
import { MAX_ONE_WAY_MIN } from "../src/config.js";
import { PRIVATE, parseGraph, buildIndex, nearestNode, dijkstra, pathTo, oneWayBudget } from "../src/graph.js";

// Tiny hand-made graph:  0 --10-- 1 --10-- 2
//                         \               /
//                          ------50-------
function toy() {
  const edges = [[0, 1, 10], [1, 2, 10], [0, 2, 50], [2, 3, 5]];
  const n = 4;
  const adj = Array.from({ length: n }, () => []);
  for (const [a, b, c] of edges) { adj[a].push([b, c]); adj[b].push([a, c]); }
  const offsets = new Uint32Array(n + 1), targets = [], costs = [];
  adj.forEach((list, i) => { list.forEach(([v, c]) => { targets.push(v); costs.push(c); }); offsets[i + 1] = targets.length; });
  const coords = new Float32Array([77.60, 12.97, 77.601, 12.97, 77.602, 12.97, 77.603, 12.97]);
  return { n, m: targets.length, coords, offsets, targets: new Uint32Array(targets), costs: new Float32Array(costs) };
}

test("dijkstra takes the cheaper two-hop route", () => {
  const { dist, pred } = dijkstra(toy(), 0, 1000);
  assert.deepEqual([...dist], [0, 10, 20, 25]);
  assert.deepEqual(pathTo(pred, 3), [0, 1, 2, 3]);
});

test("private roads: walk out of the one you start in, never cut through one", () => {
  // 0 -private- 1 -public- 2 -private- 3 -private- 4, and 2 -public(100)- 4
  const n = 5, edges = [[0, 1, 10, PRIVATE], [1, 2, 10, 0], [2, 3, 10, PRIVATE], [3, 4, 10, PRIVATE], [2, 4, 100, 0]];
  const adj = Array.from({ length: n }, () => []);
  for (const [a, b, c, k] of edges) { adj[a].push([b, c, k]); adj[b].push([a, c, k]); }
  const offsets = new Uint32Array(n + 1), targets = [], costs = [], kinds = [];
  adj.forEach((l, i) => { l.forEach(([v, c, k]) => { targets.push(v); costs.push(c); kinds.push(k); }); offsets[i + 1] = targets.length; });
  const g = { n, m: targets.length, coords: new Float32Array(n * 2), offsets, targets: new Uint32Array(targets), costs: new Float32Array(costs), kinds: new Uint8Array(kinds) };
  const fromInside = dijkstra(g, 0, 1000).dist;
  assert.equal(fromInside[2], 20); // out through the campus gate
  assert.equal(fromInside[3], Infinity); // but not into the next compound
  assert.equal(fromInside[4], 120); // so it goes the long way round
  const fromOutside = dijkstra(g, 4, 1000).dist;
  assert.equal(fromOutside[1], 110);
  assert.equal(fromOutside[0], Infinity);
  assert.equal(fromOutside[3], Infinity); // a start at a gate doesn't walk in either
});

test("limit cuts off nodes beyond the budget", () => {
  const { dist } = dijkstra(toy(), 0, 15);
  assert.equal(dist[1], 10);
  assert.equal(dist[2], Infinity);
  assert.equal(dist[3], Infinity);
});

test("start cost shifts every distance", () => {
  const { dist } = dijkstra(toy(), 0, 1000, 7);
  assert.deepEqual([...dist], [7, 17, 27, 32]);
});

test("round-trip budget halves time left after the stay", () => {
  assert.equal(oneWayBudget(15, { roundTrip: true, stayMin: 5 }), 5);
  assert.equal(oneWayBudget(15, { roundTrip: false }), 15);
  assert.equal(oneWayBudget(4, { roundTrip: true, stayMin: 10 }), 0);
});

test("nearest node on toy grid", () => {
  const g = toy();
  const idx = buildIndex(g);
  assert.equal(nearestNode(g, idx, 77.6021, 12.9701).node, 2);
});

const DATA = new URL("../public/data/", import.meta.url);
const hasTiles = existsSync(new URL("tiles.json", DATA));
const manifest = hasTiles ? JSON.parse(readFileSync(new URL("tiles.json", DATA), "utf8")) : null;
const tile = (key) => {
  const b = readFileSync(new URL(`tiles/g_${key}.bin`, DATA));
  return parseTile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};
const graphAround = (lon, lat, km) => parseGraph(assemble(tilesNear(manifest, lon, lat, km).map(tile)).buffer);

test("real Bangalore graph: symmetry and monotonic reach", { skip: !hasTiles }, () => {
  const g = graphAround(77.624, 12.976, 6);
  const idx = buildIndex(g);
  const a = nearestNode(g, idx, 77.6075, 12.9735).node; // MG Road
  const b = nearestNode(g, idx, 77.6408, 12.9784).node; // Indiranagar
  const fromA = dijkstra(g, a, 60 * 60).dist;
  const fromB = dijkstra(g, b, 60 * 60).dist;
  // walking is undirected: A to B equals B to A
  assert.ok(Math.abs(fromA[b] - fromB[a]) < 1, `${fromA[b]} vs ${fromB[a]}`);
  // reach(10 min) is a subset of reach(20 min)
  const small = dijkstra(g, a, 600).dist, big = dijkstra(g, a, 1200).dist;
  for (let i = 0; i < g.n; i++) if (small[i] !== Infinity) assert.ok(big[i] <= small[i] + 1e-3);
  // sanity: MG Road to Indiranagar is ~4 km, so 40 to 70 minutes on foot
  const min = fromA[b] / 60;
  assert.ok(min > 40 && min < 70, `${min} min`);
});

test("tiles around a start give the same 45-minute reach as the whole city", { skip: !hasTiles }, () => {
  const city = parseGraph(assemble(Object.keys(manifest.tiles).map(tile)).buffer);
  const cityIdx = buildIndex(city);
  // Yelahanka, Whitefield, a tile corner near Koramangala
  for (const [lon, lat] of [[77.5963, 13.1007], [77.7499, 12.9698], [77.615, 12.945]]) {
    const local = graphAround(lon, lat, NEED_KM);
    const li = buildIndex(local);
    const s1 = nearestNode(local, li, lon, lat), s2 = nearestNode(city, cityIdx, lon, lat);
    assert.ok(s1.distance < 400 && Math.abs(s1.distance - s2.distance) < 1e-6);
    // start both from the same junction (two OSM nodes can share a spot and tie for nearest)
    const key = (g, i) => `${g.coords[2 * i]},${g.coords[2 * i + 1]}`;
    let start = -1;
    for (let i = 0; i < local.n && start < 0; i++) if (key(local, i) === key(city, s2.node) && local.offsets[i + 1] - local.offsets[i] === city.offsets[s2.node + 1] - city.offsets[s2.node]) start = i;
    assert.ok(start >= 0);
    const H = MAX_ONE_WAY_MIN * 60;
    const d1 = dijkstra(local, start, H).dist, d2 = dijkstra(city, s2.node, H).dist;
    // compare by coordinates: every junction reached in the city graph is reached the same in the tiles
    // several junctions can share a spot (a flyover over a road), so compare the sorted times per spot
    const times = (g, d) => {
      const m = new Map();
      for (let i = 0; i < g.n; i++) if (d[i] !== Infinity) { const k = key(g, i); (m.get(k) || m.set(k, []).get(k)).push(d[i]); }
      for (const v of m.values()) v.sort((x, y) => x - y);
      return m;
    };
    const t1 = times(local, d1), t2 = times(city, d2);
    let reached = 0;
    for (const [k, v2] of t2) {
      const v1 = t1.get(k) || [];
      reached += v2.length;
      assert.equal(v1.length, v2.length, `spot ${k}`);
      v2.forEach((x, j) => assert.ok(Math.abs(x - v1[j]) < 1e-3, `spot ${k}: ${v1[j]} vs ${x}`));
    }
    assert.equal(t1.size, t2.size);
    assert.ok(reached > 500, `only ${reached} junctions reached near ${lon},${lat}`);
  }
});
