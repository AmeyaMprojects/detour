import { parseGraph, pathTo, oneWayBudget, metres } from "./graph.js";
import { ReachLayer } from "./reachLayer.js";
import { buildGrid, isoline } from "./contour.js";
import { rank as rankPlaces, INTENTS, neighbourCounts } from "./rank.js";
import { WALK_SPEED, MAX_ONE_WAY_MIN, MAX_TOTAL_MIN, CENTER, BOUNDS } from "./config.js";

const CATS = {
  coffee: { label: "Coffee", color: "#a24c12", text: "#8a3f0c", glyph: "☕" },
  food: { label: "Food", color: "#f04a24", text: "#b02b0b", glyph: "🍴" },
  drinks: { label: "Drinks", color: "#d81b72", text: "#b0145c", glyph: "🍸" },
  parks: { label: "Parks", color: "#13994f", text: "#0a6634", glyph: "🌳" },
  shops: { label: "Shops", color: "#0098b8", text: "#00657a", glyph: "🛍" },
  essentials: { label: "Essentials", color: "#4b5563", text: "#3b4350", glyph: "+" },
  culture: { label: "Culture", color: "#7b3fe4", text: "#6a2fd2", glyph: "🏛" },
};

// Pastel infographic palette: soft flat grounds, one bold cobalt for reach.
// The full spec and contrast checks live in design/colour-sheet.html.
const THEME = {
  ground: "#f4efe7", land: "#efe8f7", water: "#bfe1f6", park: "#c8ecd6",
  building: "#e4def2", building3d: "#ddd6ee", road: "#ffffff", major: "#fff3d6", casing: "#e2d9cc",
  label: "#3d3a52", halo: "#ffffff",
  outline: "#1a2bb8", fill: "#3355ff", rings: "#5b6cff", route: "#16151f",
  sky: "#cfe3ff", horizon: "#ffd9c2", fog: "#efe7dd",
};

// words people type that OSM tags spell differently
const ALIASES = {
  dosa: "south indian", idli: "south indian", vada: "south indian", meals: "south indian", darshini: "south indian",
  chai: "tea", beer: "pub", brewery: "pub", drinks: "bar", medicine: "pharmacy", chemist: "pharmacy",
  medical: "pharmacy", loo: "toilets", toilet: "toilets", washroom: "toilets", cash: "atm", water: "drinking water",
  groceries: "supermarket", grocery: "supermarket", movie: "cinema", movies: "cinema", garden: "park",
};

const PITCH_3D = 70;
const $ = (id) => document.getElementById(id);
const ui = {
  total: $("total"), roundTrip: $("roundTrip"), stay: $("stay"), stayRow: $("stayRow"),
  reachLine: $("reachLine"), results: $("results"), settings: $("settings"), query: $("query"),
  cats: $("cats"), list: $("list"), hint: $("hint"), toast: $("toast"), stats: $("stats"),
  rankNote: $("rankNote"), chip: $("chip"), chipText: $("chipText"), clear: $("clear"),
};

const state = {
  origin: CENTER.slice(),
  heading: 0, // compass bearing from origin to the handle, degrees
  total: 15, // minutes, fractional while dragging
  roundTrip: true,
  stay: 5,
  reach: null,
  grid: null,
  dragging: false,
  intent: "coffee", // what the ranking is tuned for; set by the presets
  sort: "best", // best | walk | closest
  cat: "all",
  query: "",
  selected: null,
};

let map, layer, graph, places = [], requestId = 0, popup, originMarker, handle, handleEl;
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

// ---------- time maths ----------
const budgetMin = () =>
  Math.min(MAX_ONE_WAY_MIN, oneWayBudget(state.total, { roundTrip: state.roundTrip, stayMin: state.stay }));
const budgetSec = () => budgetMin() * 60;
const fmtClock = (minFromNow) =>
  new Date(Date.now() + minFromNow * 60000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const minTotal = () => (state.roundTrip ? state.stay + 1 : 1);
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60}` : ""}` : `${m} min`);
const walkIcon = (size = 15) => `<svg width="${size}" height="${size}" aria-hidden="true"><use href="#walk" /></svg>`;

function placeCost(p) {
  const d = state.reach.dist[p.node];
  return d === Infinity ? Infinity : d + p.off / WALK_SPEED;
}

// point at `m` metres from `origin` along compass bearing `deg`
function destination([lon, lat], deg, m) {
  const a = (deg * Math.PI) / 180;
  const k = Math.cos((lat * Math.PI) / 180);
  return [lon + (m * Math.sin(a)) / (111195 * k), lat + (m * Math.cos(a)) / 111195];
}
function bearingTo([lon1, lat1], [lon2, lat2]) {
  const k = Math.cos((lat1 * Math.PI) / 180);
  return (Math.atan2((lon2 - lon1) * k, lat2 - lat1) * 180) / Math.PI;
}

// ---------- boot ----------
async function boot() {
  const [buf, placesRaw] = await Promise.all([
    fetch("public/data/graph.bin").then((r) => r.arrayBuffer()),
    fetch("public/data/places.json").then((r) => r.json()),
  ]);
  graph = parseGraph(buf);
  places = placesRaw.map(([name, cat, kind, node, lon, lat, off, cuisine = "", flags = 0], i) => ({
    i, name, cat, kind, node, lon, lat, off, cuisine, flags,
    generic: name.toLowerCase() === kind, // unnamed ATM, toilets...
    text: `${name} ${kind} ${cat} ${cuisine}`.toLowerCase(),
  }));
  neighbourCounts(places).forEach((n, i) => (places[i].lively = n));
  const ready = new Promise((r) => worker.addEventListener("message", (e) => e.data.type === "ready" && r()));
  worker.postMessage({ type: "init", buffer: buf }, [buf]);

  map = new maplibregl.Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/liberty",
    center: CENTER,
    zoom: 15.2,
    pitch: 0,
    bearing: 0,
    minZoom: 12,
    maxZoom: 18.5,
    maxPitch: 78,
    maxBounds: [[BOUNDS[0] - 0.08, BOUNDS[1] - 0.07], [BOUNDS[2] + 0.08, BOUNDS[3] + 0.07]],
    attributionControl: { compact: true },
  });

  await new Promise((r) => map.on("load", r));
  map.setPadding({ top: 0, bottom: 70, left: 0, right: 0 });
  paintMap();
  requestAnimationFrame(() => document.body.classList.add("ready"));
  // keep the credits collapsed to the (i) button so they don't cover the UI
  document.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  setupLayers();
  setupMarkers();
  setupControls();
  const narrow = window.innerWidth <= 720;
  state.heading = narrow ? -24 : 16; // straight up on phones, up and right on wide screens
  await ready;
  setOrigin(state.origin);
  // load flat (few tiles), then tilt into the 3D view
  map.easeTo({ pitch: PITCH_3D, bearing: -24, zoom: narrow ? 15.5 : 16.1, duration: 2200, easing: (x) => 1 - Math.pow(1 - x, 3) });
  ui.hint.hidden = false;
}

// ---------- pastel map ----------
function paintMap() {
  const T = THEME;
  const set = (id, prop, value) => { try { map.setPaintProperty(id, prop, value); } catch {} };
  const hide = (id) => map.setLayoutProperty(id, "visibility", "none");
  for (const l of map.getStyle().layers) {
    const { id, type } = l;
    const src = l["source-layer"];
    if (type === "background") set(id, "background-color", T.ground);
    else if (type === "raster") hide(id);
    else if (id === "water") set(id, "fill-color", T.water);
    else if (src === "waterway") set(id, "line-color", T.water);
    else if (id.startsWith("park") || id === "landcover_wood" || id === "landcover_grass") {
      if (type === "fill") { set(id, "fill-color", T.park); set(id, "fill-opacity", 1); }
      else hide(id);
    } else if (src === "landuse" || src === "landcover") { if (type === "fill") set(id, "fill-color", T.land); }
    else if (src === "transportation" && type === "line") {
      if (/hatching|rail/.test(id)) hide(id);
      else if (/casing/.test(id)) { set(id, "line-color", T.casing); set(id, "line-opacity", 1); }
      else { set(id, "line-color", /trunk|motorway|secondary/.test(id) ? T.major : T.road); set(id, "line-opacity", 1); }
    } else if (src === "transportation" && type === "fill") hide(id);
    else if (id === "building") set(id, "fill-color", T.building);
    else if (id === "building-3d") {
      set(id, "fill-extrusion-color", T.building3d);
      set(id, "fill-extrusion-opacity", 0.55); // see-through so reach streets show between blocks
    } else if (src === "boundary" || src === "aeroway") hide(id);
    else if (type === "symbol") {
      if (/^poi|one_way|shield|airport/.test(id)) hide(id);
      else {
        set(id, "text-color", T.label);
        set(id, "text-halo-color", T.halo);
        set(id, "text-halo-width", 1.4);
      }
    }
  }
  if (map.setSky) {
    map.setSky({
      "sky-color": T.sky,
      "horizon-color": T.horizon,
      "fog-color": T.fog,
      "sky-horizon-blend": 0.8,
      "horizon-fog-blend": 0.6,
      "fog-ground-blend": 0.6,
    });
  }
}

// ---------- layers ----------
function setupLayers() {
  const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  const empty = { type: "FeatureCollection", features: [] };
  for (const id of ["contour", "contourFill", "contourInner", "route", "places"]) map.addSource(id, { type: "geojson", data: empty });

  layer = new ReachLayer(graph, CENTER);
  map.addLayer(layer, map.getLayer("building-3d") ? "building-3d" : firstSymbol);

  // tinted fill under everything that sits on the ground
  map.addLayer({
    id: "contour-fill", type: "fill", source: "contourFill",
    paint: { "fill-color": THEME.fill, "fill-opacity": 0.16 },
  }, map.getLayer("building") ? "building" : firstSymbol);
  map.addLayer({
    id: "contour-inner", type: "line", source: "contourInner",
    paint: { "line-color": THEME.rings, "line-width": 1.3, "line-opacity": 0.7, "line-dasharray": [2, 2] },
  }, firstSymbol);
  map.addLayer({
    id: "contour-glow", type: "line", source: "contour",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": "#ffffff", "line-width": 7, "line-opacity": 0.9 },
  });
  map.addLayer({
    id: "contour", type: "line", source: "contour",
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": THEME.outline, "line-width": 3 },
  });
  // wide invisible copy of the outline: lets you grab the ring anywhere
  map.addLayer({
    id: "contour-hit", type: "line", source: "contour",
    paint: { "line-color": "#000", "line-width": 30, "line-opacity": 0.001 },
  });
  map.addLayer({
    id: "contour-labels", type: "symbol", source: "contourInner",
    layout: {
      "symbol-placement": "line", "text-field": ["get", "label"], "text-size": 11,
      "text-font": ["Noto Sans Bold"], "symbol-spacing": 420, "text-max-angle": 30,
    },
    paint: { "text-color": THEME.outline, "text-halo-color": "#ffffff", "text-halo-width": 2 },
  });

  map.addLayer({
    id: "route-glow", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 13, 6, 17, 11] },
  });
  map.addLayer({
    id: "route-line", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": THEME.route, "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 17, 5] },
  });

  const catColor = (k) => ["match", ["get", "cat"], ...Object.entries(CATS).flatMap(([c, v]) => [c, v[k]]), "#999"];
  map.addLayer({
    id: "places", type: "circle", source: "places",
    paint: {
      "circle-color": catColor("color"),
      "circle-radius": ["case", ["==", ["get", "sel"], 1], 10, ["<", ["get", "rank"], 24], 6.5, 2.2],
      "circle-opacity": ["case", ["<", ["get", "rank"], 24], 1, 0.55],
      "circle-stroke-color": "#fff",
      "circle-stroke-width": ["case", ["==", ["get", "sel"], 1], 3, ["<", ["get", "rank"], 24], 1.5, 0],
      "circle-pitch-alignment": "viewport",
    },
  });
  map.addLayer({
    id: "place-labels", type: "symbol", source: "places",
    filter: ["<", ["get", "rank"], 24],
    layout: {
      "text-field": ["format",
        ["get", "name"], { "text-color": catColor("text"), "font-scale": 1 },
        "\n", {},
        ["get", "time"], { "text-color": THEME.label, "font-scale": 0.85 }],
      "text-font": ["Noto Sans Bold"],
      "text-size": 12,
      "text-anchor": "left",
      "text-justify": "left",
      "text-offset": [0.9, 0],
      "text-max-width": 10,
      "symbol-sort-key": ["get", "rank"],
      "text-pitch-alignment": "viewport",
    },
    paint: { "text-halo-color": "#ffffff", "text-halo-width": 1.8 },
  });

  map.on("click", "places", (e) => {
    e.preventDefault();
    select(places[e.features[0].properties.i], { fly: false, open: true });
  });
  for (const id of ["places", "contour-hit"]) {
    map.on("mouseenter", id, () => { if (!state.dragging) map.getCanvas().style.cursor = id === "places" ? "pointer" : "grab"; });
    map.on("mouseleave", id, () => { if (!state.dragging) map.getCanvas().style.cursor = ""; });
  }
  map.on("click", (e) => {
    if (e.defaultPrevented || justDragged) return;
    if (!ui.settings.hidden || !ui.results.hidden) { closeSheets(); return; }
    setOrigin([e.lngLat.lng, e.lngLat.lat]);
  });

  // grab the outline itself to resize
  const grabOutline = (e) => {
    const p = e.point;
    const hits = map.queryRenderedFeatures([[p.x - 6, p.y - 6], [p.x + 6, p.y + 6]], { layers: ["contour-hit"] });
    if (!hits.length) return;
    e.preventDefault();
    const pt = e.originalEvent.touches ? e.originalEvent.touches[0] : e.originalEvent;
    startDrag(pt.clientX, pt.clientY);
  };
  map.on("mousedown", grabOutline);
  map.on("touchstart", (e) => e.points.length === 1 && grabOutline(e));
  map.on("rotate", updateCompass);
  map.on("pitch", () => ($("dim").textContent = map.getPitch() > 5 ? "2D" : "3D"));
}

// ---------- markers & drag ----------
function setupMarkers() {
  const dot = document.createElement("div");
  dot.className = "origin";
  dot.title = "Drag out from here to set your time";
  originMarker = new maplibregl.Marker({ element: dot }).setLngLat(state.origin).addTo(map);

  handleEl = document.createElement("div");
  handleEl.className = "handle idle";
  handleEl.innerHTML = `<div class="pill glass"></div><div class="ring" role="slider" tabindex="0" aria-label="Walking time. Drag, or use arrow keys"></div>`;
  handle = new maplibregl.Marker({ element: handleEl }).setLngLat(state.origin).addTo(map);

  for (const el of [dot, handleEl.querySelector(".ring")]) {
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      startDrag(e.clientX, e.clientY);
    });
    el.addEventListener("click", (e) => e.stopPropagation());
  }
  handleEl.querySelector(".ring").addEventListener("keydown", (e) => {
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 5, PageDown: -5 }[e.key];
    if (!step) return;
    e.preventDefault();
    setTotal(state.total + step);
  });
}

let raf = 0, pointer = null, justDragged = false;
function startDrag(x, y) {
  state.dragging = true;
  handleEl.classList.add("dragging");
  handleEl.classList.remove("idle");
  ui.hint.hidden = true;
  markPreset(null);
  clearSelection();
  map.dragPan.disable();
  map.getCanvas().style.cursor = "grabbing";
  pointer = { x, y };
  frame();
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", endDrag, { once: true });
  window.addEventListener("pointercancel", endDrag, { once: true });
}
function onMove(e) {
  pointer = { x: e.clientX, y: e.clientY };
  if (!raf) raf = requestAnimationFrame(frame);
}
function frame() {
  raf = 0;
  const rect = map.getContainer().getBoundingClientRect();
  const ll = map.unproject([pointer.x - rect.left, pointer.y - rect.top]);
  const at = [ll.lng, ll.lat];
  state.heading = bearingTo(state.origin, at);
  const d = metres(state.origin[0], state.origin[1], at[0], at[1]);
  const oneWay = Math.min(MAX_ONE_WAY_MIN, d / (WALK_SPEED * 60));
  const total = state.roundTrip ? 2 * oneWay + state.stay : oneWay;
  state.total = Math.min(MAX_TOTAL_MIN, Math.max(minTotal(), total));
  update();
}
function endDrag() {
  window.removeEventListener("pointermove", onMove);
  if (!state.dragging) return;
  state.dragging = false;
  handleEl.classList.remove("dragging");
  map.dragPan.enable();
  map.getCanvas().style.cursor = "";
  state.total = Math.max(minTotal(), Math.round(state.total));
  justDragged = true;
  setTimeout(() => (justDragged = false), 50);
  update();
}

// ---------- origin & routing ----------
function setOrigin(lngLat, { fly = false } = {}) {
  const id = ++requestId;
  state.origin = lngLat;
  originMarker.setLngLat(lngLat);
  clearSelection();
  if (fly) map.flyTo({ center: lngLat, zoom: Math.max(map.getZoom(), 15) });
  worker.postMessage({ type: "origin", id, lon: lngLat[0], lat: lngLat[1] });
}

worker.addEventListener("message", (e) => {
  const msg = e.data;
  if (msg.id !== undefined && msg.id !== requestId) return; // stale
  if (msg.type === "outside") {
    toast("Detour covers central Bengaluru for now. Tap a spot in the city centre.");
    return;
  }
  if (msg.type === "reach") {
    state.reach = msg;
    layer.setCosts(msg.dist);
    const t0 = performance.now();
    state.grid = buildGrid({
      coords: graph.coords, segU: layer.segU, segV: layer.segV, segLen: layer.segLen, count: layer.count,
      dist: msg.dist, speed: WALK_SPEED, horizon: MAX_ONE_WAY_MIN * 60,
    });
    const gridMs = performance.now() - t0;
    ui.stats.textContent = `Dijkstra: ${msg.settled.toLocaleString()} junctions in ${msg.ms.toFixed(0)} ms · contour grid ${gridMs.toFixed(0)} ms · ${layer.count.toLocaleString()} street segments on the GPU`;
    update();
  }
});

// ---------- render ----------
function update() {
  const b = budgetSec();
  const total = Math.round(state.total);
  ui.total.textContent = total;
  ui.chipText.textContent = `Within ${fmtMin(total)}`;
  layer?.setBudget(b);

  // handle sits on the crow-flies distance for this time, along the drag direction
  const r = b * WALK_SPEED;
  const along = state.dragging || !state.grid ? r : edgeAlong(state.heading, b, r);
  handle.setLngLat(destination(state.origin, state.heading, Math.max(along, 30)));
  const sub = state.roundTrip ? `back ${fmtClock(total)}` : "one way";
  handleEl.querySelector(".pill").innerHTML = `${walkIcon(16)}${fmtMin(total)} <small>${sub}</small>`;

  drawContours(b);
  if (state.reach && !state.dragging) renderResults();
}

// how far along `deg` the reachable area extends (metres), read off the contour grid
function edgeAlong(deg, b, maxM) {
  const { g, W, H, lon0, lat0, mx, my, cell } = state.grid;
  let last = 0;
  for (let m = 0; m <= maxM * 1.05; m += cell / 2) {
    const [lon, lat] = destination(state.origin, deg, m);
    const x = Math.round(((lon - lon0) * mx) / cell), y = Math.round(((lat - lat0) * my) / cell);
    if (x < 0 || y < 0 || x >= W || y >= H) break;
    if (g[y * W + x] <= b) last = m;
  }
  return last;
}

function drawContours(b) {
  if (!state.grid || b <= 0) {
    map.getSource("contour").setData({ type: "FeatureCollection", features: [] });
    map.getSource("contourInner").setData({ type: "FeatureCollection", features: [] });
    map.getSource("contourFill").setData({ type: "FeatureCollection", features: [] });
    return;
  }
  const outer = isoline(state.grid, b);
  map.getSource("contourFill").setData({ type: "Feature", geometry: ringsToMultiPolygon(outer), properties: {} });
  map.getSource("contour").setData({
    type: "FeatureCollection",
    features: outer.map((c) => ({ type: "Feature", geometry: { type: "LineString", coordinates: c }, properties: {} })),
  });
  const oneWay = b / 60;
  const step = oneWay > 32 ? 10 : 5;
  const inner = [];
  for (let m = step; m < oneWay - 1.5; m += step) {
    for (const c of isoline(state.grid, m * 60)) {
      inner.push({ type: "Feature", geometry: { type: "LineString", coordinates: c }, properties: { label: `${m} min` } });
    }
  }
  map.getSource("contourInner").setData({ type: "FeatureCollection", features: inner });
}

// Closed iso-lines become polygons: a ring inside an odd number of other rings
// is a hole (a pocket you can't reach) in the smallest ring around it.
function ringsToMultiPolygon(lines) {
  const rings = lines.filter((l) => l.length > 3 && l[0][0] === l[l.length - 1][0] && l[0][1] === l[l.length - 1][1]);
  const inside = ([x, y], ring) => {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  const area = (r) => Math.abs(r.reduce((a, [x, y], i) => { const [x2, y2] = r[(i + 1) % r.length]; return a + x * y2 - x2 * y; }, 0));
  const parents = rings.map((r) => rings.filter((o) => o !== r && inside(r[0], o)));
  const polys = new Map();
  rings.forEach((r, i) => { if (parents[i].length % 2 === 0) polys.set(r, [r]); });
  rings.forEach((r, i) => {
    if (parents[i].length % 2 === 1) {
      const host = parents[i].filter((o) => polys.has(o)).sort((a, z) => area(a) - area(z))[0];
      if (host) polys.get(host).push(r);
    }
  });
  return { type: "MultiPolygon", coordinates: [...polys.values()] };
}

function streetsKm(b) {
  const { segU, segV, segLen, count } = layer;
  const dist = state.reach.dist;
  let sec = 0;
  for (let s = 0; s < count; s++) {
    const cu = dist[segU[s]], cv = dist[segV[s]];
    if (cu > b && cv > b) continue;
    sec += Math.min(segLen[s], Math.max(0, b - cu) + Math.max(0, b - cv));
  }
  return (sec * WALK_SPEED) / 1000;
}

function renderResults() {
  const b = budgetSec();
  const oneWay = Math.round(budgetMin());
  const { nice, rough } = state.reach;
  const reachable = [];
  for (const p of places) {
    const t = placeCost(p);
    if (t <= b) reachable.push({ p, t, nice: nice?.[p.node] || 0, rough: rough?.[p.node] || 0 });
  }

  const km = streetsKm(b);
  const total = Math.round(state.total);
  if (b <= 0) {
    ui.reachLine.innerHTML = `No time left to walk. Spend less time there, or add minutes.`;
  } else if (state.roundTrip) {
    const stay = state.stay ? `, ${state.stay} there` : "";
    ui.reachLine.innerHTML = `<strong>${oneWay} min</strong> out${stay}, ${oneWay} back · home by <strong>${fmtClock(total)}</strong> · ${km.toFixed(1)} km of streets`;
  } else {
    ui.reachLine.innerHTML = `<strong>${oneWay} min</strong> on foot · ${km.toFixed(1)} km of streets`;
  }

  const counts = { all: reachable.length };
  for (const { p } of reachable) counts[p.cat] = (counts[p.cat] || 0) + 1;
  if (state.cat !== "all" && !counts[state.cat]) state.cat = "all";
  ui.cats.innerHTML = [["all", "All"], ...Object.entries(CATS).map(([k, v]) => [k, v.label])]
    .filter(([k]) => k === "all" || counts[k])
    .map(([k, label]) => `<button type="button" data-cat="${k}" class="${state.cat === k ? "on" : ""}">${label}<span class="n">${counts[k] || 0}</span></button>`)
    .join("");

  const q = state.query.trim().toLowerCase();
  const filtered = reachable.filter(({ p }) =>
    (state.cat === "all" || p.cat === state.cat) &&
    (!q || p.text.includes(q) || (ALIASES[q] && p.text.includes(ALIASES[q]))));
  const shown = rankPlaces(filtered, {
    budget: b, intent: state.intent, roundTrip: state.roundTrip, mode: state.sort,
    explicit: state.cat !== "all" || !!q,
  });
  state.ranked = new Map(shown.map((c) => [c.p, c]));
  document.querySelectorAll("#sortBar button").forEach((btn) => btn.classList.toggle("on", btn.dataset.sort === state.sort));
  ui.rankNote.textContent = state.sort === "best"
    ? `Best fit for ${state.cat !== "all" || q ? "your search" : INTENTS[state.intent].label}: uses your time well, local first, varied`
    : state.sort === "walk" ? "Calmest walks first: footpaths and quiet lanes over main roads" : "Nearest first";

  map.getSource("places").setData({
    type: "FeatureCollection",
    features: shown.map(({ p, t }, rank) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [p.lon, p.lat] },
      properties: {
        i: p.i, cat: p.cat, name: p.name, rank, sel: state.selected === p ? 1 : 0,
        time: `${Math.max(1, Math.round(t / 60))} min walk`,
      },
    })),
  });

  if (!shown.length) {
    ui.list.innerHTML = `<li class="empty">${q ? `Nothing like “${escapeHtml(state.query)}” within reach. Drag the ring out, or try another word.` : "Nothing mapped within reach. Drag the ring out."}</li>`;
    return;
  }
  ui.list.innerHTML = shown.slice(0, 200).map(({ p, t, reasons }) => {
    const m = Math.max(1, Math.round(t / 60));
    const sub = state.roundTrip ? `back ${fmtClock(2 * m + state.stay)}` : "one way";
    const c = CATS[p.cat];
    return `<li data-i="${p.i}" class="${state.selected === p ? "sel" : ""}">
      <span class="dot" style="background:${c.color}">${c.glyph}</span>
      <span><div class="name">${escapeHtml(p.name)}</div><div class="kind">${escapeHtml(p.cuisine ? `${p.kind} · ${p.cuisine}` : p.kind)}</div>${reasons.length ? `<div class="why">${reasons.map(escapeHtml).join(" · ")}</div>` : ""}</span>
      <span class="t">${m} min<small>${sub}</small></span></li>`;
  }).join("");
}

function select(p, { fly = true, open = false } = {}) {
  state.selected = p;
  const path = pathTo(state.reach.pred, p.node);
  const coords = path.map((v) => [graph.coords[2 * v], graph.coords[2 * v + 1]]);
  coords.unshift(state.origin);
  coords.push([p.lon, p.lat]);
  map.getSource("route").setData({ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} });
  const m = Math.max(1, Math.round(placeCost(p) / 60));
  popup?.remove();
  popup = new maplibregl.Popup({ offset: 14, closeButton: false, className: "pop" })
    .setLngLat([p.lon, p.lat])
    .setHTML(`<b>${escapeHtml(p.name)}</b><span>${walkIcon(12)} ${m} min${state.roundTrip ? ` · back by ${fmtClock(2 * m + state.stay)}` : ""}</span>${state.ranked?.get(p)?.reasons.length ? `<em>${state.ranked.get(p).reasons.map(escapeHtml).join(" · ")}</em>` : ""}`)
    .addTo(map);
  if (fly) {
    const bounds = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
    map.fitBounds(bounds, { padding: sheetPadding(), maxZoom: 17, duration: 700, pitch: map.getPitch(), bearing: map.getBearing() });
  }
  if (open) openResults();
  renderResults();
}

function clearSelection() {
  state.selected = null;
  popup?.remove();
  map?.getSource("route")?.setData({ type: "FeatureCollection", features: [] });
}

function sheetPadding() {
  const dock = document.querySelector(".dock").getBoundingClientRect();
  return { top: 70, left: 70, right: 70, bottom: Math.max(40, window.innerHeight - dock.top - 50) };
}

function fitReach() {
  const r = budgetSec() * WALK_SPEED;
  if (r <= 0) return;
  // zoom where the reach radius takes about a third of the screen (512px tiles)
  const c = map.getContainer();
  const px = 0.3 * Math.min(c.clientWidth, c.clientHeight);
  const zoom = Math.log2((78271.5 * Math.cos((state.origin[1] * Math.PI) / 180) * px) / r);
  map.easeTo({ center: state.origin, zoom: Math.min(17, Math.max(13, zoom)), duration: 800 });
}

// ---------- controls ----------
function setTotal(v, { fit = false } = {}) {
  state.total = Math.min(MAX_TOTAL_MIN, Math.max(minTotal(), Math.round(v)));
  clearSelection();
  update();
  if (fit) fitReach();
}

function openSettings() {
  ui.results.hidden = true;
  ui.settings.hidden = !ui.settings.hidden;
  ui.chip.setAttribute("aria-expanded", String(!ui.settings.hidden));
}
function openResults() {
  ui.settings.hidden = true;
  ui.chip.setAttribute("aria-expanded", "false");
  ui.results.hidden = false;
}
function closeSheets() {
  ui.settings.hidden = true;
  ui.results.hidden = true;
  ui.chip.setAttribute("aria-expanded", "false");
}

function updateCompass() {
  const b = ((map.getBearing() % 360) + 360) % 360;
  $("compassLetter").textContent = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(b / 45) % 8];
}

function setupControls() {
  ui.chip.addEventListener("click", openSettings);
  ui.query.addEventListener("focus", openResults);
  ui.query.addEventListener("input", () => { state.query = ui.query.value; openResults(); renderResults(); });
  ui.clear.addEventListener("click", () => {
    ui.query.value = state.query = "";
    state.cat = "all";
    clearSelection();
    closeSheets();
    renderResults();
  });
  document.querySelectorAll("[data-step]").forEach((b) =>
    b.addEventListener("click", () => { markPreset(null); setTotal(state.total + Number(b.dataset.step)); }));
  ui.roundTrip.addEventListener("change", () => {
    state.roundTrip = ui.roundTrip.checked;
    ui.stayRow.setAttribute("aria-disabled", String(!state.roundTrip));
    markPreset(null);
    setTotal(state.total);
  });
  ui.stay.addEventListener("input", () => {
    state.stay = Math.max(0, Math.min(60, Number(ui.stay.value) || 0));
    markPreset(null);
    setTotal(Math.max(state.total, state.stay + 1));
  });
  document.querySelectorAll(".presets button").forEach((b) =>
    b.addEventListener("click", () => {
      state.roundTrip = b.dataset.back === "1";
      state.intent = b.dataset.intent;
      state.stay = Number(b.dataset.stay);
      ui.roundTrip.checked = state.roundTrip;
      ui.stay.value = state.stay;
      ui.stayRow.setAttribute("aria-disabled", String(!state.roundTrip));
      markPreset(b);
      setTotal(Number(b.dataset.total), { fit: true });
    }));
  $("sortBar").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    state.sort = b.dataset.sort;
    renderResults();
    ui.list.scrollTop = 0;
  });
  ui.cats.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    state.cat = b.dataset.cat;
    renderResults();
  });
  ui.list.addEventListener("click", (e) => {
    const li = e.target.closest("li[data-i]");
    if (li) select(places[Number(li.dataset.i)]);
  });

  $("compass").addEventListener("click", () => map.easeTo({ bearing: 0, duration: 600 }));
  $("dim").addEventListener("click", () => map.easeTo({ pitch: map.getPitch() > 5 ? 0 : PITCH_3D, duration: 700 }));
  $("recenter").addEventListener("click", fitReach);
  $("locate").addEventListener("click", () => {
    if (!navigator.geolocation) return toast("Location is not available in this browser.");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const ll = [pos.coords.longitude, pos.coords.latitude];
        const [w, s, e, n] = BOUNDS;
        if (ll[0] < w || ll[0] > e || ll[1] < s || ll[1] > n) return toast("You look to be outside central Bengaluru. Tap the map to pick a spot.");
        setOrigin(ll, { fly: true });
      },
      () => toast("Couldn't get your location. Tap the map to pick a spot."),
      { enableHighAccuracy: true, timeout: 8000 },
    );
  });
  updateCompass();
}

function markPreset(btn) {
  document.querySelectorAll(".presets button").forEach((b) => b.classList.toggle("on", b === btn));
}

let toastTimer;
function toast(text) {
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.hidden = true), 3500);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

boot().catch((err) => {
  console.error(err);
  toast("Could not load the map data. Run the data build (see README) and reload.");
});
