#!/usr/bin/env python3
"""Build the walking graph and places for central Bangalore from OpenStreetMap.

Input: an OSM extract that covers Bangalore, e.g.
  https://download.openstreetmap.fr/extracts/asia/india/karnataka-latest.osm.pbf
saved as scripts/.cache/pbf/karnataka.osm.pbf (or pass a path as the first arg).

Writes (the city is cut into square tiles so the app only downloads what is in walking range):
  public/data/tiles.json        manifest: tile size, grid origin, bounds, per-tile id ranges
  public/data/tiles/g_X_Y.bin   one tile of the walking graph (format below)
  public/data/tiles/p_X_Y.json  places snapped to nodes in that tile

Nodes are numbered city-wide and grouped by tile, so each tile owns one
contiguous range of global ids [start, start + n). Edges keep global ids, so
the app can stitch any set of tiles back into one graph (src/tiles.js).

TILE FORMAT (little endian):
  magic   4 bytes  b"DTT1"
  start   uint32   global id of this tile's first node
  n       uint32   node count
  m       uint32   directed edge count out of this tile's nodes
  coords  float32[n*2]   lon, lat per node
  offsets uint32[n+1]    CSR row offsets (local)
  targets uint32[m]      neighbour node, global id
  costs   float32[m]     walking seconds along the edge
  kinds   uint8[m]       street character: 0 ordinary, 1 pleasant (footpath,
                         pedestrian, park path), 2 main road, 3 steps;
                         plus 16 (PRIVATE) on campus, gated-community and
                         office roads: walkable out of when you start inside,
                         never cut through (see dijkstra in src/graph.js)

Needs pyosmium:  python3 -m venv .venv && .venv/bin/pip install osmium
Run:             .venv/bin/python scripts/build_data.py
"""
import json
import math
import struct
import sys
from array import array
from collections import defaultdict, deque
from pathlib import Path

import osmium

ROOT = Path(__file__).resolve().parent.parent
PBF = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "scripts" / ".cache" / "pbf" / "karnataka.osm.pbf"
OUT = ROOT / "public" / "data"

# south, west, north, east: greater Bengaluru, from Electronic City to Yelahanka
# and from Kengeri to Whitefield.
BBOX = (12.820, 77.440, 13.160, 77.800)
TILE = 0.025  # degrees, about 2.8 km; the app loads tiles within walking range
LON0, LAT0 = BBOX[1], BBOX[0]


def tile_of(lon, lat):
    return (int((lon - LON0) / TILE), int((lat - LAT0) / TILE))

WALK_SPEED = 1.3  # m/s, about 4.7 km/h; keep in sync with src/config.js
HIGHWAYS = set(
    "footway path pedestrian steps living_street residential service unclassified "
    "tertiary tertiary_link secondary secondary_link primary primary_link trunk "
    "trunk_link track corridor road cycleway".split()
)
PLEASANT = {"footway", "path", "pedestrian", "living_street", "track", "cycleway"}
MAIN = {"trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link"}


def street_kind(hw, tags):
    if hw == "steps":
        return 3
    if hw in MAIN:
        return 2
    # a mapped sidewalk runs beside the road, so it is no calmer than the road
    if hw in PLEASANT and tags.get("footway") not in ("sidewalk", "crossing"):
        return 1
    return 0


# Slower or less pleasant ways cost more time than their length suggests.
FACTOR = {"steps": 1.8, "trunk": 1.15, "trunk_link": 1.15, "primary": 1.1, "track": 1.1}

CATS = [
    # (category, tag key, values)
    ("coffee", "amenity", "cafe"),
    ("coffee", "shop", "coffee tea"),
    ("food", "amenity", "restaurant fast_food food_court ice_cream"),
    ("food", "shop", "bakery confectionery pastry"),
    ("drinks", "amenity", "bar pub biergarten"),
    ("parks", "leisure", "park garden"),
    ("shops", "shop", "books supermarket convenience mall department_store gift stationery"),
    ("essentials", "amenity", "pharmacy atm bank toilets drinking_water"),
    ("culture", "amenity", "library theatre cinema arts_centre"),
    ("culture", "tourism", "museum attraction viewpoint gallery"),
]
CATS = [(c, k, set(v.split())) for c, k, v in CATS]
UNNAMED_OK = {"atm", "toilets", "drinking_water"}


def inside(lon, lat, pad=0.0):
    s, w, n, e = BBOX
    return s - pad <= lat <= n + pad and w - pad <= lon <= e + pad


def haversine(lon1, lat1, lon2, lat2):
    r = 6371008.8
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def classify(tags):
    for cat, key, values in CATS:
        val = tags.get(key)
        if val in values:
            return cat, val
    return None, None


def place_flags(tags):
    """Bitmask: 1 chain brand, 2 established (website, phone or hours listed),
    4 outdoor seating."""
    f = 0
    if tags.get("brand") or tags.get("brand:wikidata"):
        f |= 1
    if any(tags.get(k) for k in ("website", "contact:website", "phone", "contact:phone", "opening_hours")):
        f |= 2
    if tags.get("outdoor_seating") == "yes":
        f |= 4
    return f


PRIVATE = 16  # flag on top of the street kind


def walkable(tags):
    """(highway, private) for a way people can walk on, else None."""
    hw = tags.get("highway")
    if hw not in HIGHWAYS or tags.get("area") == "yes":
        return None
    foot, access = tags.get("foot"), tags.get("access")
    if foot in ("yes", "designated", "permissive"):
        return hw, False
    if foot == "no" or access in ("no", "military"):
        return None
    # campuses, gated communities and tech parks: kept so a start inside them works
    return hw, foot == "private" or access in ("private", "customers", "permit", "delivery")


def read_pbf():
    """One pass over the extract: walkable ways and places inside the box."""
    print(f"reading {PBF.name} ({PBF.stat().st_size / 1e6:.0f} MB) ...", flush=True)
    coords = {}
    adj = defaultdict(dict)
    raw_places = []
    fp = (
        osmium.FileProcessor(str(PBF), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.KeyFilter("highway", "amenity", "shop", "leisure", "tourism"))
    )
    for obj in fp:
        tags = obj.tags
        if obj.is_node():
            if not obj.location.valid():
                continue
            lon, lat = obj.location.lon, obj.location.lat
            if not inside(lon, lat):
                continue
            cat, kind = classify(tags)
            if cat:
                raw_places.append((tags.get("name:en") or tags.get("name"), cat, kind, lon, lat, tags.get("cuisine", ""), place_flags(tags)))
            continue
        # ways
        locs = [(nd.ref, nd.lon, nd.lat) for nd in obj.nodes if nd.location.valid()]
        if not locs or not any(inside(lon, lat) for _, lon, lat in locs):
            continue
        walk = walkable(tags)
        if walk:
            hw, private = walk
            f = FACTOR.get(hw, 1.0)
            sk = street_kind(hw, tags) | (PRIVATE if private else 0)
            for (a, alon, alat), (b, blon, blat) in zip(locs, locs[1:]):
                if a == b:
                    continue
                # keep segments that touch the box (pad keeps edge streets whole)
                if not (inside(alon, alat, 0.003) and inside(blon, blat, 0.003)):
                    continue
                coords[a] = (alon, alat)
                coords[b] = (blon, blat)
                sec = haversine(alon, alat, blon, blat) / WALK_SPEED * f
                if b not in adj[a] or adj[a][b][0] > sec:
                    adj[a][b] = (sec, sk)
                    adj[b][a] = (sec, sk)
        cat, kind = classify(tags)
        if cat:  # parks, malls and so on mapped as outlines: use the centroid
            lon = sum(p[1] for p in locs) / len(locs)
            lat = sum(p[2] for p in locs) / len(locs)
            if inside(lon, lat):
                raw_places.append((tags.get("name:en") or tags.get("name"), cat, kind, lon, lat, tags.get("cuisine", ""), place_flags(tags)))
    print(f"  {len(adj)} street nodes, {len(raw_places)} raw places", flush=True)
    return coords, adj, raw_places


def write_graph(coords, adj):
    # keep only the largest connected component: islands make dead pins
    seen, best = set(), []
    for start in adj:
        if start in seen:
            continue
        comp, dq = [], deque([start])
        seen.add(start)
        while dq:
            u = dq.popleft()
            comp.append(u)
            for v in adj[u]:
                if v not in seen:
                    seen.add(v)
                    dq.append(v)
        if len(comp) > len(best):
            best = comp
    keep = set(best)
    print(f"largest component: {len(keep)} of {len(adj)} nodes")

    # group nodes by tile (each tile = one contiguous global id range), then by row band
    ids = sorted(keep, key=lambda i: (tile_of(*coords[i]), round(coords[i][1] * 200), coords[i][0]))
    index = {osm_id: k for k, osm_id in enumerate(ids)}
    (OUT / "tiles").mkdir(parents=True, exist_ok=True)
    for old in (OUT / "tiles").glob("*"):
        old.unlink()
    for old in ("graph.bin", "places.json"):
        (OUT / old).unlink(missing_ok=True)
    assert sys.byteorder == "little"
    tiles, total_m, i = {}, 0, 0
    while i < len(ids):
        t = tile_of(*coords[ids[i]])
        j = i
        while j < len(ids) and tile_of(*coords[ids[j]]) == t:
            j += 1
        offsets, targets, costs, kinds = array("I", [0]), array("I"), array("f"), array("B")
        for osm_id in ids[i:j]:
            for v, (sec, sk) in adj[osm_id].items():
                if v in index:
                    targets.append(index[v])
                    costs.append(sec)
                    kinds.append(sk)
            offsets.append(len(targets))
        flat = array("f", (c for k in ids[i:j] for c in coords[k]))
        path = OUT / "tiles" / f"g_{t[0]}_{t[1]}.bin"
        with open(path, "wb") as f:
            f.write(b"DTT1")
            f.write(struct.pack("<III", i, j - i, len(targets)))
            for arr in (flat, offsets, targets, costs, kinds):
                arr.tofile(f)
        tiles[f"{t[0]}_{t[1]}"] = [i, j - i, path.stat().st_size, 0]
        total_m += len(targets)
        i = j
    lons = [coords[k][0] for k in ids]
    lats = [coords[k][1] for k in ids]
    manifest = {
        "v": 1, "tile": TILE, "lon0": LON0, "lat0": LAT0, "nodes": len(ids), "segments": total_m // 2,
        "bounds": [round(min(lons), 4), round(min(lats), 4), round(max(lons), 4), round(max(lats), 4)],
        "tiles": tiles,
    }
    size = sum(t[2] for t in tiles.values())
    print(f"tiles: {len(tiles)} tiles, {len(ids)} nodes, {total_m // 2} segments, {size / 1e6:.1f} MB")
    # places snap only to junctions on a public street, so they stay reachable from outside
    public = [any(not sk & PRIVATE for v, (_, sk) in adj[k].items() if v in index) for k in ids]
    return [coords[k] for k in ids], public, manifest


def write_places(node_coords, public, raw_places, manifest):
    cell = 0.002
    grid = defaultdict(list)
    for k, (lon, lat) in enumerate(node_coords):
        if not public[k]:
            continue
        grid[(int(lon / cell), int(lat / cell))].append(k)

    def nearest(lon, lat):
        cx, cy = int(lon / cell), int(lat / cell)
        best, bd = -1, 1e18
        for r in range(4):
            for gx in range(cx - r, cx + r + 1):
                for gy in range(cy - r, cy + r + 1):
                    if max(abs(gx - cx), abs(gy - cy)) != r:
                        continue
                    for k in grid.get((gx, gy), ()):
                        d = haversine(lon, lat, *node_coords[k])
                        if d < bd:
                            best, bd = k, d
            if best >= 0 and r >= 1:
                break
        return best, bd

    places, seen = [], set()
    for name, cat, kind, lon, lat, cuisine, flags in raw_places:
        if not name:
            if kind not in UNNAMED_OK:
                continue
            name = "ATM" if kind == "atm" else kind.replace("_", " ").capitalize()
        node, dist = nearest(lon, lat)
        if node < 0 or dist > 250:  # too far from any street we know
            continue
        key = (name.lower(), round(lon, 3), round(lat, 3))
        if key in seen:
            continue
        seen.add(key)
        cuisine = cuisine.replace("_", " ").replace(";", ", ").lower()
        places.append([name, cat, kind.replace("_", " "), node, round(lon, 6), round(lat, 6), round(dist), cuisine, flags])

    by_tile = defaultdict(list)
    for p in places:
        t = tile_of(*node_coords[p[3]])
        by_tile[f"{t[0]}_{t[1]}"].append(p)
    for key, rows in by_tile.items():
        (OUT / "tiles" / f"p_{key}.json").write_text(json.dumps(rows, ensure_ascii=False, separators=(",", ":")))
        manifest["tiles"][key][3] = len(rows)
    by_cat = defaultdict(int)
    for p in places:
        by_cat[p[1]] += 1
    print(f"places: {len(places)} in {len(by_tile)} tiles {dict(by_cat)}")


if __name__ == "__main__":
    coords, adj, raw = read_pbf()
    nodes, public, manifest = write_graph(coords, adj)
    write_places(nodes, public, raw, manifest)
    (OUT / "tiles.json").write_text(json.dumps(manifest, separators=(",", ":")))
    print("tiles.json written")
