# Detour

**Got 15 minutes? See everywhere you can walk, and still be back in time.**

**[Try it live](https://ameyamprojects.github.io/detour/)**

[![Dragging the handle: every street you can reach turns cobalt as the walking time grows](docs/demo.gif)](docs/demo.mp4)

[![The full 21-second demo: pick a time, drag the handle, search only what you can reach, pick a preset like lunch or a stroll](docs/demo-full.gif)](docs/demo.mp4)

[Watch the 21-second demo with sound](docs/demo.mp4)

Detour is a walking-time map of Bengaluru. Drag the handle out from where you are to set how long you have. Every street you can reach turns blue, and the search shows only places you can actually get to: a coffee between meetings, lunch, a pharmacy before a call.

![Detour: tilted 3D map of Bengaluru with a 15-minute walking reach in cobalt, place pins and the drag handle](docs/screenshots/hero.jpg)

Covers greater Bengaluru, from Yelahanka to Electronic City and Kengeri to Whitefield: about 570,000 street junctions. It runs entirely in the browser with no backend. The street graph is prebuilt from OpenStreetMap, cut into small tiles, and only the tiles within walking range of your start are downloaded. All routing happens on your device.

## Features

### Drag the time on the map

- **Drag the handle** away from your spot to set the time, from 1 to 90 minutes. The pill above the handle shows the time and when you'll be back ("15 min · back 15:47").
- **Grab the outline itself** anywhere along its edge, or drag out from your blue dot. After you let go, the handle snaps onto the reach edge.
- **Live reach while you drag.** Every reachable street lights up and the outline redraws every frame. Partly reached streets are cut at the exact point you can get to.
- **Minute rings.** Dashed rings mark every 5 minutes (every 10 minutes for long walks), each labelled.
- **Keyboard.** Arrow keys change the time by 1 minute and Page Up / Page Down by 5 minutes when the handle has focus.

### Your time, your way

| Settings sheet | Results |
| --- | --- |
| ![Settings sheet: I have 45 min, need to be back, spending 25 min there, presets](docs/screenshots/settings.jpg) | ![Results sheet: coffee search ranked by best fit with reasons](docs/screenshots/results.jpg) |

- **Round trip or one way.** With "Need to be back here" on, Detour halves the time you have left after your stay, so a 45-minute lunch with 25 minutes at the table gives 10 minutes each way.
- **Time spent there.** Set how long you'll stay; the walking budget adjusts.
- **Presets.** Coffee break (15 min), Before a call (10), Lunch (45, 25 there), Stroll (30) and One way (20). Each preset also changes how places are ranked.
- **Pick where you start.** The first screen asks "Where are you starting from?": use your location, search about 4,000 areas, metro and railway stations, landmarks, campuses, hospitals and main roads (offline, from OpenStreetMap); short forms like "iisc", "iim", "rvce" or "mahe blr" work too, tap a quick pick, or tap the map. Detour only asks the browser for your location when you tap "Use my location", and reuses it without asking if you've allowed it before.
- **Remembers your spot.** The next visit starts where you left off. The "From Indiranagar · Change" pill at the top shows where the reach is measured from and reopens the picker.
- **Starts inside campuses.** University campuses, tech parks and gated communities are often mapped as private roads. Detour lets you walk out of the one you start in, but never routes a shortcut through someone else's.
- **Move your start.** Tap anywhere on a road, use the locate button, or drag the blue dot. Moving across the city loads that area's streets on the fly.

### Find places in reach

- **Search** by name, type or cuisine. Local words work too: dosa, idli, chai, medical, cash, loo.
- **Category chips** (Coffee, Food, Drinks, Parks, Shops, Essentials, Culture) with live counts of what's in reach.
- **Three sorts:**
  - **Best fit** weighs how well the walk uses your time, how well the category suits the preset, local places over chains, how calm the route is and how lively the spot is. It then mixes categories and streets so the top of the list isn't ten cafés in a row.
  - **Nicest walk** favours routes on footpaths and quiet lanes over main roads.
  - **Closest** sorts by walking time.
- **Every result says why** it ranked: "4 min to spare · Local · Lots nearby".
- **Pick a place** from the list or the map to draw the walking route to it, with walking time and back-by time.

![Nicest-walk sort, ranking routes on calm streets first](docs/screenshots/nicest-walk.jpg)

### Map and views

- **Tilted 3D city** with see-through buildings so reach streets stay visible between blocks, and a soft sky at the horizon.
- **2D / 3D toggle**, a compass button that shows the current heading and turns back to north, and a recenter button that fits your whole reach on screen.
- **Works on phones.** Touch dragging, safe-area padding, and a layout that keeps the handle clear of the sheets.

| Flat 2D view | Phone |
| --- | --- |
| ![Flat 2D view of a 45-minute reach around MG Road](docs/screenshots/flat-2d.jpg) | <img src="docs/screenshots/mobile.jpg" alt="Detour on a phone" width="300"> |

## Design

Detour uses a pastel infographic palette: sand ground, lilac buildings, mint parks, sky-blue water and white streets, with one bold cobalt for reach and strong colours for place categories. The interface is flat white cards with ink outlines.

- All map colours live in the `THEME` and `CATS` objects at the top of `src/app.js`; interface colours are CSS variables at the top of `src/style.css`.
- `design/colour-sheet.html` compares this palette with the earlier dark "night and gold" look, role by role, with live contrast checks. Every label colour clears 4.5:1 on the map ground.

## How it works

- **Data pipeline** (`scripts/build_data.py`): reads an OpenStreetMap extract, keeps walkable ways, weights each edge by walking time (steps and big roads are slower), keeps the largest connected component (568k junctions, 646k street segments) and tags each street as pleasant, ordinary, main road or steps. Nodes are numbered city-wide and grouped into 2.8 km tiles, so each tile is one contiguous id range: 210 tiles, 18.5 MB in all, the largest 300 KB. About 14,000 named places are snapped to their nearest street node and split by tile too. `scripts/build_areas.py` writes the start-point search index.
- **Tiles** (`src/tiles.js`): a 45-minute walk covers at most 3.5 km of street plus 400 m to snap to the nearest road, so the app loads every tile within 4 km of the start (a little more, so small moves need no reload) and stitches them into one graph. Edges into tiles that weren't loaded are dropped; nobody could walk that far in time. A test checks the stitched reach is identical to the whole-city graph.
- **Routing** (`src/graph.js`, `src/worker.js`): one bounded Dijkstra per origin, using a binary heap with lazy deletion, runs in a Web Worker (about 10 to 25 ms). Dragging never routes again: it only moves a time threshold over the stored result.
- **Rendering** (`src/reachLayer.js`): a MapLibre custom WebGL2 layer uploads every loaded street once. Each pixel works out its exact walking time as `min(cost[u] + along, cost[v] + len - along)`, so streets reached from both ends or only partly reached are drawn correctly. A drag changes one uniform.
- **Outline** (`src/contour.js`): walking times are rasterised onto a 25 m grid (streets sampled along their length, a steep off-street penalty in between via a two-pass chamfer distance transform), then marching squares traces the iso-time lines, which are stitched into polylines and smoothed. Nested rings become the filled reach area, with unreachable pockets as holes. Tracing runs every drag frame in about a millisecond.
- **Round trips**: with "need to be back" on, the one-way budget is `(total - time spent there) / 2`.
- **Ranking** (`src/rank.js`): "Best fit" blends a time-fit score (peaks around half the budget, drops at the edge), per-preset category weights, independents over chains (OSM `brand`), route calmness, and how many other places are within 100 m, then re-ranks greedily for variety. "Nicest walk" uses the share of the route on footpaths versus main roads, which Dijkstra tracks along the shortest-path tree at no extra cost.

## Project layout

```
index.html            page shell: map, rails, sheets, search bar
src/app.js            map setup, theme, layers, drag, search, results
src/graph.js          graph parsing, spatial index, Dijkstra, budgets
src/worker.js         routing in a Web Worker
src/reachLayer.js     WebGL2 layer that draws reachable streets
src/contour.js        grid, distance transform, marching squares
src/rank.js           ranking, diversity re-rank, reasons
src/style.css         interface styles
public/data/          tiles.json manifest, tiles/ (graph and places per tile), areas.json (start search)
src/tiles.js          picks the tiles near a start and stitches them into one graph
scripts/build_data.py OpenStreetMap to tiled graph pipeline
scripts/build_areas.py areas, stations, landmarks and roads for the start search
scripts/screenshots.cjs captures the README screenshots
design/colour-sheet.html palette comparison sheet
test/                 node:test suites
```

## Run

```bash
npm run dev
```

Then open http://localhost:5173. Any static file server works; there is no build step.

## Tests

```bash
npm test
```

The tests cover Dijkstra on a toy graph, the round-trip budget, nearest-node lookup and ranking. On the real city data they check that A-to-B equals B-to-A, that reach(10 min) is always inside reach(20 min), and that the tiles loaded around a start (Yelahanka, Whitefield, a tile corner) give exactly the same 45-minute reach as the whole-city graph.

## Rebuild the data

```bash
python3 -m venv .venv && .venv/bin/pip install osmium
curl -L -o scripts/.cache/pbf/karnataka.osm.pbf --create-dirs https://download.openstreetmap.fr/extracts/asia/india/karnataka-latest.osm.pbf
.venv/bin/python scripts/build_data.py
.venv/bin/python scripts/build_areas.py
```

## Update the screenshots

With the dev server running and Playwright installed (`npm i -D playwright && npx playwright install chromium`):

```bash
node scripts/screenshots.cjs
```

## Credits

Map data © OpenStreetMap contributors. Base map by OpenFreeMap. Rendering by MapLibre GL JS.
