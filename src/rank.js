// Ranking places inside the reach. Pure functions so they can be tested.
//
// "best" blends five signals, then picks a varied list:
//   fit    how well the walk uses your time (not too close, not at the limit)
//   intent how well the category suits what you're doing (coffee, lunch...)
//   local  independents above chains
//   walk   share of the route on footpaths versus main roads
//   lively other places close by (a fallback if the first is full)
// "walk" sorts by the calmest route, "closest" by walking time.

import { metres } from "./graph.js";

export const INTENTS = {
  coffee: { label: "a coffee break", w: { coffee: 1, food: 0.7, parks: 0.55, culture: 0.45, shops: 0.4, drinks: 0.2, essentials: 0.2 } },
  call: { label: "a quick break", w: { coffee: 0.9, parks: 0.75, food: 0.5, essentials: 0.5, shops: 0.35, culture: 0.35, drinks: 0.1 } },
  lunch: { label: "lunch", w: { food: 1, coffee: 0.55, parks: 0.4, drinks: 0.3, culture: 0.3, shops: 0.3, essentials: 0.15 } },
  stroll: { label: "a stroll", w: { parks: 1, culture: 0.9, coffee: 0.7, shops: 0.55, food: 0.5, drinks: 0.4, essentials: 0.15 } },
  errand: { label: "getting somewhere", w: { shops: 0.8, food: 0.7, coffee: 0.7, essentials: 0.6, parks: 0.6, culture: 0.6, drinks: 0.5 } },
  evening: { label: "the evening", w: { food: 0.9, drinks: 0.9, culture: 0.6, parks: 0.5, coffee: 0.5, shops: 0.5, essentials: 0.15 } },
};

export function intentForHour(h) {
  if (h >= 6 && h < 11) return "coffee";
  if (h >= 11 && h < 15) return "lunch";
  if (h >= 15 && h < 18) return "stroll";
  return "evening";
}

const BRAND = 1, ESTABLISHED = 2, OUTDOOR = 4;
const LOCAL_CATS = new Set(["coffee", "food", "drinks", "shops"]);

// Score for how well a one-way walk of t seconds uses a budget of B seconds.
// Peaks around 55% of the budget, eases off closer in, drops hard at the edge.
export function fitScore(t, B) {
  const target = Math.max(60, 0.55 * B);
  if (t <= target) return 0.7 + 0.3 * (t / target);
  const x = (t - target) / Math.max(1, B - target);
  return Math.max(0, 1 - 0.85 * x * x);
}

// -1 (all main road) .. +1 (all footpath), mapped to 0..1
export function walkScore(nice, rough, t) {
  const share = (nice - rough) / Math.max(t, 60);
  return Math.min(1, Math.max(0, (share + 1) / 2));
}

// How many other places sit within ~100 m of each place: grid bucket count.
export function neighbourCounts(places, radius = 100) {
  const cell = radius / 111195;
  const grid = new Map();
  const key = (x, y) => `${x},${y}`;
  for (const p of places) {
    const k = key(Math.floor(p.lon / cell), Math.floor(p.lat / cell));
    (grid.get(k) || grid.set(k, []).get(k)).push(p);
  }
  return places.map((p) => {
    const cx = Math.floor(p.lon / cell), cy = Math.floor(p.lat / cell);
    let n = 0;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const q of grid.get(key(cx + dx, cy + dy)) || []) {
        if (q !== p && metres(p.lon, p.lat, q.lon, q.lat) <= radius) n++;
      }
    }
    return n;
  });
}

// cands: [{ p, t, nice, rough }] where p has cat, kind, name, flags, lively, lon, lat
// ctx:   { budget (s), intent, roundTrip, mode, explicit (category or query chosen) }
export function rank(cands, ctx) {
  const { budget: B, intent = "coffee", mode = "best", explicit = false } = ctx;
  const weights = INTENTS[intent]?.w || INTENTS.errand.w;
  for (const c of cands) {
    const { p, t } = c;
    const flags = p.flags || 0;
    c.fit = fitScore(t, B);
    c.walk = walkScore(c.nice || 0, c.rough || 0, t);
    c.local = flags & BRAND ? 0 : 1;
    c.livelyScore = Math.min(1, Math.log1p(p.lively || 0) / Math.log(12));
    const iw = explicit ? 1 : weights[p.cat] ?? 0.3;
    const generic = p.generic ? 0.6 : 1;
    c.score = Math.pow(iw, 0.8) * generic * (
      0.42 * c.fit + 0.2 * c.local + 0.14 * c.walk + 0.12 * c.livelyScore +
      0.07 * (flags & ESTABLISHED ? 1 : 0) + 0.05 * (flags & OUTDOOR ? 1 : 0));
    c.reasons = reasons(c, ctx);
  }
  if (mode === "closest") return cands.sort((a, b) => a.t - b.t);
  if (mode === "walk") {
    // a one-minute hop says little about the route, so weigh character by length
    const key = (c) => (c.walk - 0.5) * Math.min(1, c.t / (0.4 * B)) + 0.1 * c.fit;
    return cands.sort((a, b) => key(b) - key(a));
  }
  return diversify(cands.sort((a, b) => b.score - a.score));
}

// Greedy re-rank: each pick makes more of the same category, the same kind,
// or a spot right next door less attractive. Only the head of the list matters.
export function diversify(sorted, head = 60) {
  const pool = sorted.slice(0, head * 2);
  const rest = sorted.slice(head * 2);
  const picked = [];
  const catN = {}, kindN = {};
  while (picked.length < head && pool.length) {
    let best = -1, bestS = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      let s = c.score * Math.pow(0.72, catN[c.p.cat] || 0) * Math.pow(0.8, kindN[c.p.kind] || 0);
      for (const q of picked) {
        if (metres(c.p.lon, c.p.lat, q.p.lon, q.p.lat) < 60) { s *= 0.6; break; }
      }
      if (s > bestS) { bestS = s; best = i; }
    }
    const c = pool.splice(best, 1)[0];
    catN[c.p.cat] = (catN[c.p.cat] || 0) + 1;
    kindN[c.p.kind] = (kindN[c.p.kind] || 0) + 1;
    picked.push(c);
  }
  return picked.concat(pool, rest);
}

function reasons(c, { budget: B, roundTrip }) {
  const out = [];
  const flags = c.p.flags || 0;
  if (c.t > 0.9 * B) out.push("Tight on time");
  else if (roundTrip) {
    const spare = Math.floor((2 * (B - c.t)) / 60);
    if (spare >= 2) out.push(`${spare} min to spare`);
  }
  if (LOCAL_CATS.has(c.p.cat)) out.push(flags & BRAND ? "Chain" : "Local");
  if (c.walk >= 0.68) out.push("Calm walk");
  else if (c.walk <= 0.3) out.push("Busy roads");
  if (c.livelyScore >= 0.75) out.push("Lots nearby");
  if (flags & OUTDOOR) out.push("Outdoor seating");
  return out.slice(0, 3);
}
