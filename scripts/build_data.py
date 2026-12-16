#!/usr/bin/env python3
"""Build the walking graph and places for central Bangalore from OpenStreetMap.

Input: an OSM extract that covers Bangalore, e.g.
  https://download.openstreetmap.fr/extracts/asia/india/karnataka-latest.osm.pbf
saved as scripts/.cache/pbf/karnataka.osm.pbf (or pass a path as the first arg).

Writes:
  public/data/graph.bin   compact CSR walking graph (see FORMAT below)
  public/data/places.json places snapped to graph nodes

FORMAT (little endian):
  magic   4 bytes  b"DTR2"
  n       uint32   node count
  m       uint32   directed edge count (each street segment appears twice)
  coords  float32[n*2]   lon, lat per node
  offsets uint32[n+1]    CSR row offsets
  targets uint32[m]      neighbour node index
  costs   float32[m]     walking seconds along the edge
  kinds   uint8[m]       street character: 0 ordinary, 1 pleasant (footpath,
                         pedestrian, park path), 2 main road, 3 steps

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

# south, west, north, east: MG Road, Indiranagar, Koramangala, Jayanagar,
# Basavanagudi, Malleshwaram, Shivajinagar, Hebbal edge, HSR edge.
BBOX = (12.900, 77.550, 13.020, 77.680)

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


def walkable(tags):
    hw = tags.get("highway")
    if hw not in HIGHWAYS:
        return None
    if tags.get("foot") in ("no", "private") or tags.get("access") in ("no", "private"):
        if tags.get("foot") not in ("yes", "designated", "permissive"):
            return None
    if tags.get("area") == "yes":
        return None
    return hw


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
        hw = walkable(tags)
        if hw:
            f = FACTOR.get(hw, 1.0)
            sk = street_kind(hw, tags)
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

    # order nodes spatially (by row band) so neighbours sit close in memory
    ids = sorted(keep, key=lambda i: (round(coords[i][1] * 200), coords[i][0]))
    index = {osm_id: k for k, osm_id in enumerate(ids)}
    offsets, targets, costs, kinds = array("I", [0]), array("I"), array("f"), array("B")
    for osm_id in ids:
        for v, (sec, sk) in adj[osm_id].items():
            if v in index:
                targets.append(index[v])
                costs.append(sec)
                kinds.append(sk)
        offsets.append(len(targets))
    flat = array("f", (c for i in ids for c in coords[i]))

    n, m = len(ids), len(targets)
    OUT.mkdir(parents=True, exist_ok=True)
    assert sys.byteorder == "little"
    with open(OUT / "graph.bin", "wb") as f:
        f.write(b"DTR2")
        f.write(struct.pack("<II", n, m))
        for arr in (flat, offsets, targets, costs, kinds):
            arr.tofile(f)
    size = (OUT / "graph.bin").stat().st_size
    print(f"graph.bin: {n} nodes, {m // 2} segments, {size / 1e6:.1f} MB")
    return [coords[i] for i in ids]


def write_places(node_coords, raw_places):
    cell = 0.002
    grid = defaultdict(list)
    for k, (lon, lat) in enumerate(node_coords):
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

    (OUT / "places.json").write_text(json.dumps(places, ensure_ascii=False, separators=(",", ":")))
    by_cat = defaultdict(int)
    for p in places:
        by_cat[p[1]] += 1
    print(f"places.json: {len(places)} places {dict(by_cat)}")


if __name__ == "__main__":
    coords, adj, raw = read_pbf()
    nodes = write_graph(coords, adj)
    write_places(nodes, raw)
