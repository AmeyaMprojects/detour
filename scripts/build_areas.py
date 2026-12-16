#!/usr/bin/env python3
"""Build the start-point search index: areas, stations, landmarks and main roads.

Reads the same OpenStreetMap extract and box as build_data.py and writes
public/data/areas.json, one row per spot: [name, kind, lon, lat].
Used by the "Where are you starting from?" card, so it works with no geocoding service.
"""
import json
import re
from collections import defaultdict

import osmium

from build_data import BBOX, PBF, ROOT, haversine, inside

OUT = ROOT / "public" / "data" / "areas.json"
GENERIC = re.compile(r"^\d+(st|nd|rd|th)?\s+(cross|main|a cross|b cross|block|stage|phase)", re.I)


def kind_of(tags):
    place = tags.get("place")
    if place in ("suburb", "neighbourhood", "quarter", "locality"):
        return "Area"
    if tags.get("railway") == "station" or tags.get("public_transport") == "station":
        if tags.get("station") == "subway" or tags.get("subway") == "yes" or "metro" in (tags.get("network") or "").lower():
            return "Metro station"
        if tags.get("railway") == "station" and tags.get("station") not in ("light_rail", "monorail"):
            return "Railway station"
    if tags.get("amenity") == "bus_station":
        return "Bus station"
    if tags.get("tourism") in ("attraction", "museum") or tags.get("historic") in ("monument", "memorial", "palace", "castle", "building"):
        return "Landmark"
    if tags.get("leisure") == "stadium":
        return "Stadium"
    if tags.get("amenity") in ("university", "college"):
        return "Campus"
    if tags.get("shop") == "mall":
        return "Mall"
    return None


def main():
    rows = {}
    roads = defaultdict(lambda: (0.0, None))  # name -> (longest length, midpoint)
    fp = (
        osmium.FileProcessor(str(PBF), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.KeyFilter("place", "railway", "public_transport", "amenity", "tourism", "historic", "leisure", "shop", "highway"))
    )
    for obj in fp:
        tags = obj.tags
        name = tags.get("name:en") or tags.get("name")
        if not name:
            continue
        if obj.is_node():
            if not obj.location.valid():
                continue
            lon, lat = obj.location.lon, obj.location.lat
        else:
            pts = [(n.lon, n.lat) for n in obj.nodes if n.location.valid()]
            if not pts:
                continue
            hw = tags.get("highway")
            if hw in ("trunk", "primary", "secondary", "tertiary") and not GENERIC.match(name):
                length = sum(haversine(*a, *b) for a, b in zip(pts, pts[1:]))
                mid = pts[len(pts) // 2]
                if inside(*mid) and length > roads[name][0]:
                    roads[name] = (length, mid)
                continue
            lon = sum(p[0] for p in pts) / len(pts)
            lat = sum(p[1] for p in pts) / len(pts)
        if not inside(lon, lat):
            continue
        k = kind_of(tags)
        if k:
            rows.setdefault((name.strip(), k), (round(lon, 6), round(lat, 6)))
    for name, (length, mid) in roads.items():
        if length > 300:  # skip stubs
            rows.setdefault((name.strip(), "Road"), (round(mid[0], 6), round(mid[1], 6)))
    order = {"Area": 0, "Metro station": 1, "Railway station": 2, "Landmark": 3, "Mall": 4, "Stadium": 5, "Campus": 6, "Bus station": 7, "Road": 8}
    out = sorted(([n, k, lon, lat] for (n, k), (lon, lat) in rows.items()), key=lambda r: (order[r[1]], r[0]))
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    counts = defaultdict(int)
    for r in out:
        counts[r[1]] += 1
    print(f"{len(out)} start points -> {OUT.relative_to(ROOT)} ({OUT.stat().st_size / 1e3:.0f} KB)", dict(counts))


if __name__ == "__main__":
    main()
