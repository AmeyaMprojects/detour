import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { parseGraph, buildIndex, nearestNode, dijkstra, pathTo, oneWayBudget } from "../src/graph.js";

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

const BIN = new URL("../public/data/graph.bin", import.meta.url);
test("real Bangalore graph: symmetry and monotonic reach", { skip: !existsSync(BIN) }, () => {
  const buf = readFileSync(BIN);
  const g = parseGraph(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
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
