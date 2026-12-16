import { test } from "node:test";
import assert from "node:assert/strict";
import { rank, fitScore, walkScore, neighbourCounts } from "../src/rank.js";
import { dijkstra } from "../src/graph.js";

const place = (name, cat, extra = {}) => ({ name, cat, kind: cat, lon: 77.6 + Math.random() * 0.01, lat: 12.97 + Math.random() * 0.01, flags: 0, lively: 0, ...extra });

test("fit prefers a walk that uses the time over the nearest door", () => {
  const B = 600;
  assert.ok(fitScore(330, B) > fitScore(30, B));
  assert.ok(fitScore(330, B) > fitScore(590, B));
  assert.ok(fitScore(590, B) < 0.3);
});

test("walk score: footpaths beat main roads", () => {
  assert.ok(walkScore(300, 0, 300) > 0.9);
  assert.ok(walkScore(0, 300, 300) < 0.1);
  assert.equal(walkScore(0, 0, 300), 0.5);
});

test("best fit is not just the closest", () => {
  const near = { p: place("Next door", "coffee"), t: 20 };
  const good = { p: place("Good spot", "coffee"), t: 160 };
  const out = rank([near, good], { budget: 300, intent: "coffee", roundTrip: true });
  assert.equal(out[0].p.name, "Good spot");
  const closest = rank([near, good], { budget: 300, mode: "closest" });
  assert.equal(closest[0].p.name, "Next door");
});

test("intent changes the winner and chains rank below locals", () => {
  const cafe = { p: place("Cafe", "coffee"), t: 160 };
  const meal = { p: place("Meals", "food"), t: 160 };
  assert.equal(rank([cafe, meal], { budget: 300, intent: "coffee" })[0].p.name, "Cafe");
  assert.equal(rank([{ ...cafe }, { ...meal }], { budget: 300, intent: "lunch" })[0].p.name, "Meals");
  const chain = { p: place("Chain", "coffee", { flags: 1 }), t: 160 };
  const indie = { p: place("Indie", "coffee"), t: 160 };
  assert.equal(rank([chain, indie], { budget: 300, intent: "coffee" })[0].p.name, "Indie");
});

test("variety: the top of the list mixes categories", () => {
  const cands = [];
  for (let i = 0; i < 8; i++) cands.push({ p: place(`ATM ${i}`, "essentials", { kind: "atm" }), t: 150 });
  cands.push({ p: place("Park", "parks"), t: 170 });
  const out = rank(cands, { budget: 300, intent: "errand" });
  assert.ok(out.slice(0, 3).some((c) => c.p.name === "Park"));
});

test("neighbour counts", () => {
  const a = { lon: 77.6, lat: 12.97 }, b = { lon: 77.6003, lat: 12.97 }, c = { lon: 77.62, lat: 12.97 };
  assert.deepEqual(neighbourCounts([a, b, c]), [1, 1, 0]);
});

test("dijkstra accumulates footpath and main-road seconds along the tree", () => {
  // 0 -footpath 10- 1 -main road 20- 2
  const g = {
    n: 3, coords: new Float32Array(6),
    offsets: new Uint32Array([0, 1, 3, 4]),
    targets: new Uint32Array([1, 0, 2, 1]),
    costs: new Float32Array([10, 10, 20, 20]),
    kinds: new Uint8Array([1, 1, 2, 2]),
  };
  const { nice, rough } = dijkstra(g, 0, 100);
  assert.deepEqual([...nice], [0, 10, 10]);
  assert.deepEqual([...rough], [0, 0, 20]);
});

test("nicest walk: a longer footpath walk beats a one-minute hop", () => {
  const hop = { p: place("Hop", "coffee"), t: 40, nice: 0, rough: 0 };
  const calm = { p: place("Park walk", "coffee"), t: 240, nice: 220, rough: 0 };
  const busy = { p: place("Main road", "coffee"), t: 240, nice: 0, rough: 220 };
  const out = rank([hop, busy, calm], { budget: 300, mode: "walk" }).map((c) => c.p.name);
  assert.deepEqual(out, ["Park walk", "Hop", "Main road"]);
});
