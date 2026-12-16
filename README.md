# Detour

**Got 15 minutes? See everywhere you can walk, and still be back in time.**

Grab the glowing handle (or the outline itself) on a tilted 3D night map of the city and drag it to set how long you have. Every street you can reach lights up, a gold outline marks the edge, and faint rings show 5, 10, 15 minutes out. Let go and the search shows only places you can actually get to: a coffee between meetings, lunch, a pharmacy before a call.

Covers central Bengaluru (MG Road, Indiranagar, Koramangala, Jayanagar, Malleshwaram and around).

## How it works

- **Data pipeline** (`scripts/build_data.py`): reads an OpenStreetMap extract, keeps walkable ways, weights each edge by walking time (steps and big roads are slower), keeps the largest connected component and writes a compact CSR graph (`graph.bin`, about 127k junctions and 152k street segments). Places are snapped to their nearest street node.
- **Routing** (`src/graph.js`, `src/worker.js`): one bounded Dijkstra per origin, using a binary heap with lazy deletion, runs in a Web Worker (about 10 to 25 ms). Dragging never routes again: it only moves a time threshold over the stored result.
- **Rendering** (`src/reachLayer.js`): a MapLibre custom WebGL2 layer uploads every street once. Each pixel works out its exact walking time as `min(cost[u] + along, cost[v] + len - along)`, so streets reached from both ends or only partly reached are drawn correctly. A drag changes one uniform.
- **Outline** (`src/contour.js`): walking times are rasterised onto a 25 m grid (streets sampled along their length, a steep off-street penalty in between via a two-pass chamfer distance transform), then marching squares traces the iso-time lines, which are stitched into polylines and smoothed. Tracing runs every drag frame in about a millisecond.
- **Round trips**: with "need to be back" on, the one-way budget is `(total - time spent there) / 2`.
- **Ranking** (`src/rank.js`): "Best fit" blends how well the walk uses your time (peaks around half the budget, drops at the edge), how well the category suits the preset (coffee break, lunch, stroll...), independents over chains (OSM `brand`), how calm the route is, and how many other places are close by, then re-ranks greedily for variety across categories and streets. "Nicest walk" sorts by the share of the route on footpaths versus main roads, which Dijkstra tracks along the shortest-path tree at no extra cost. Every place shows why it ranked: "4 min to spare · Local · Calm walk".
- **Search**: filters reachable places by name, type and cuisine, with aliases for local words (dosa, chai, medical).

## Run

```bash
python3 -m http.server 5173
```

Then open http://localhost:5173.

## Tests

```bash
node --test test/*.test.js
```

The tests cover Dijkstra on a toy graph, the round-trip budget, nearest-node lookup, and on the real graph: A-to-B equals B-to-A, and reach(10 min) is always inside reach(20 min).

## Rebuild the data

```bash
python3 -m venv .venv && .venv/bin/pip install osmium
curl -L -o scripts/.cache/pbf/karnataka.osm.pbf --create-dirs https://download.openstreetmap.fr/extracts/asia/india/karnataka-latest.osm.pbf
.venv/bin/python scripts/build_data.py
```

Map data © OpenStreetMap contributors. Base map by OpenFreeMap.
