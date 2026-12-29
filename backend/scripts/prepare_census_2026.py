#!/usr/bin/env python3
"""Prepare 2026 Census generalized boundary layers for the site.

    uv run --with shapely --with numpy \
      python3 backend/scripts/prepare_census_2026.py [--level pr ...] [--refresh]

Raw GeoJSON is fetched per level from the official Statistics Canada 2026
Generalized cartographic boundary files ArcGIS REST service (cached under
/tmp/opencode/census2026/ by default; $SMC_CENSUS_CACHE overrides):

  https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_cartographic_boundary_files/MapServer
  layers 0=pr, 1=car, 2=er, 3=fed, 4=cd, 5=ccs, 6=csd, 7=ada, 8=da, 9=db

Source licence: Open Government Licence – Canada; credit "Statistics Canada,
2026 Census Boundary Files".  Raw files are fetched in lon/lat (NAD83) with
`f=geojson&outSR=4326` and projected with the vectorised GRS80 Elections
Canada 2025 LCC formula (same map space as prepare_land.py /
prepare_city_water.py); this is equivalent to EPSG:3347 -> app LCC.

Default levels: all 10 released boundary levels:
  pr, car, er, fed, cd, ccs, csd, ada, da (full levels) and db (tiled).
  DA uses area-adaptive simplification (clamp 75..1000 m, 40*sqrt(area))
  so all 59,604 urban/rural picks stay correct within the ~4 MB border budget.
  DB (508,248 features) is written under db/tiles/<tile_id>/ on a fixed 30 km
  map-space grid (grid origin [-2700000, -2800000]); each feature is assigned
  to every tile its simplified bbox intersects (geometry not clipped; local
  pick/features indices per tile; see db/manifest.json). Remote multi-tile
  Arctic blocks are coarsened (per-feature points * intersecting tiles cap)
  to keep duplication/size bounded while retaining every feature.
  Pass --level <id> (repeatable) to rebuild selected levels, or --manifest-only
  to rewrite index.json from existing level metadata/files.

Outputs under backend/data/derived/census/2026/:
  <level>/borders.bin   SMCG kind 17 LINES, vertices f32 x,y + u8 r,g,b,a
                        (colour RGB(55,65,120) alpha 210), rings closed as
                        line pairs (p0,p1),(p1,p2),...,(p_last,p0), map space.
  <level>/pick.bin      SMCP pick index: 16-byte header "SMCP" + version 1 at
                        offset 4 + u32 feature count at offset 8; per feature
                        24-byte record (u32 feature index, f32 bbox xmin,ymin,
                        xmax,ymax, u32 ring_count) then per ring u32 n +
                        n * (f32 x, f32 y); even-odd rings, no repeated close.
  <level>/features.json {level, features:[{uid,dguid,name,name_fr,type?,
                        province?,land_area_m2}]} in pick index order.
  index.json            manifest (year, title, source, geometry, levels,
                        omitted_levels, tolerances/filters).

The script filters tiny coastal islands/holes and simplifies per feature in
map metres (each feature keeps at least its largest polygon and >= 3 points
per kept ring), writes .br/.gz siblings via scripts/compress_files.mjs, and
records actual compressed sizes in index.json.  Run compress_assets.mjs after
if desired (it will also compress index.json).
"""

import argparse
import concurrent.futures as cf
import gzip
import json
import math
import multiprocessing as mp
import os
import pickle
import re
import shutil
import ssl
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request

import numpy as np
import shapely
from shapely.geometry import Polygon

HERE = os.path.dirname(os.path.abspath(__file__))


def _make_ssl_context():
    # NixOS/uv Python may not see the system CA bundle by default; load it explicitly.
    for p in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/certs/ca-bundle.crt",
              "/etc/pki/tls/certs/ca-bundle.crt"):
        if os.path.exists(p):
            try:
                return ssl.create_default_context(cafile=p)
            except Exception:  # noqa: BLE001
                pass
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:  # noqa: BLE001
        return ssl.create_default_context()


SSL_CONTEXT = _make_ssl_context()
BACKEND = os.path.dirname(HERE)
OUT_DIR = os.environ.get("SMC_CENSUS_OUT") or os.path.join(BACKEND, "data", "derived", "census", "2026")
RAW_CACHE = os.environ.get("SMC_CENSUS_CACHE") or "/tmp/opencode/census2026"
SERVICE_URL = "https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_cartographic_boundary_files/MapServer"
USER_AGENT = "SMC-census-2026-prep/1.0 (static map data prep; Statistics Canada OGL-Canada)"
COMPRESS_SCRIPT = os.path.join(HERE, "compress_files.mjs")

# SMCG / SMCP constants (keep in sync with backend/smcg.blood and CONTRACT.md)
BORDER_RGB = (55, 65, 120)   # indigo
BORDER_ALPHA = 210
BORDER_KIND = 17

# Elections Canada 2025 LCC projection + shared map-space origin (same as
# prepare_land.py / prepare_city_water.py; GRS80, 2SP).
A = 6378137.0
F = 1.0 / 298.257222101
E2 = 2 * F - F * F
E = math.sqrt(E2)
LAT0 = math.radians(63.390675)
LON0 = math.radians(-91.86666666666666)
LAT1 = math.radians(49.0)
LAT2 = math.radians(77.0)
FE = 6200000.0
FN = 3000000.0
ORIGIN_X = 6338679.0
ORIGIN_Y = 3370939.0


def _m(phi):
    return np.cos(phi) / np.sqrt(1 - E2 * np.sin(phi) ** 2)


def _t(phi):
    s = np.sin(phi)
    return np.tan(np.pi / 4 - phi / 2) / ((1 - E * s) / (1 + E * s)) ** (E / 2)


_M1 = float(_m(LAT1))
_M2 = float(_m(LAT2))
_T0 = float(_t(LAT0))
_T1 = float(_t(LAT1))
_T2 = float(_t(LAT2))
_N = (math.log(_M1) - math.log(_M2)) / (math.log(_T1) - math.log(_T2))
_FC = _M1 / (_N * _T1 ** _N)
_RHO0 = A * _FC * _T0 ** _N


def project_xy(x, y):
    """Vectorised lon/lat degrees -> origin-relative LCC map space (metres)."""
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    phi = np.radians(y)
    lam = np.radians(x)
    rho = A * _FC * np.power(_t(phi), _N)
    theta = _N * (lam - LON0)
    px = FE + rho * np.sin(theta)
    py = FN + _RHO0 - rho * np.cos(theta)
    return px - ORIGIN_X, py - ORIGIN_Y


# ---------------------------------------------------------------- level config
# tolerance_m, min_polygon_area_km2, min_hole_area_km2 tuned against the
# per-level borders.bin Brotli budgets (<=0.5 MB for pr/car/er/fed/cd,
# <=1.5 MB for ccs/csd/ada, <=2.5 MB for da).
LEVELS = [
    {
        "id": "pr", "layer": 0, "name": "Provinces and territories", "group": "Administrative",
        "raw": "pr.geojson", "tolerance_m": 620.0,
        "min_polygon_area_km2": 5.0, "min_hole_area_km2": 5.0,
    },
    {
        "id": "car", "layer": 1, "name": "Census agricultural regions", "group": "Statistical",
        "raw": "car.geojson", "tolerance_m": 650.0,
        "min_polygon_area_km2": 5.0, "min_hole_area_km2": 5.0,
    },
    {
        "id": "er", "layer": 2, "name": "Economic regions", "group": "Statistical",
        "raw": "er.geojson", "tolerance_m": 650.0,
        "min_polygon_area_km2": 5.0, "min_hole_area_km2": 5.0,
    },
    {
        "id": "fed", "layer": 3, "name": "Federal electoral districts", "group": "Federal",
        "raw": "fed.geojson", "tolerance_m": 680.0,
        "min_polygon_area_km2": 5.0, "min_hole_area_km2": 5.0,
        "description": "Federal electoral districts (2023 Representation Order)",
    },
    {
        "id": "cd", "layer": 4, "name": "Census divisions", "group": "Administrative",
        "raw": "cd.geojson", "tolerance_m": 680.0,
        "min_polygon_area_km2": 5.0, "min_hole_area_km2": 5.0,
    },
    {
        "id": "ccs", "layer": 5, "name": "Census consolidated subdivisions", "group": "Statistical",
        "raw": "ccs.geojson", "tolerance_m": 300.0,
        "min_polygon_area_km2": 1.0, "min_hole_area_km2": 1.0,
    },
    {
        "id": "csd", "layer": 6, "name": "Census subdivisions", "group": "Administrative",
        "raw": "csd.geojson", "tolerance_m": 300.0,
        "min_polygon_area_km2": 1.0, "min_hole_area_km2": 1.0,
    },
    {
        "id": "ada", "layer": 7, "name": "Aggregate dissemination areas", "group": "Statistical",
        "raw": "ada.geojson", "tolerance_m": 300.0,
        "min_polygon_area_km2": 1.0, "min_hole_area_km2": 1.0,
    },
    {
        "id": "da", "layer": 8, "name": "Dissemination areas", "group": "Statistical",
        "raw": "da.geojson", "tolerance_m": 75.0,
        "min_polygon_area_km2": 0.5, "min_hole_area_km2": 0.5,
        "adaptive_tolerance": {"min_tol": 75.0, "max_tol": 1000.0, "k": 40.0},
        "description": "Dissemination areas (59,604 features; no names)",
    },
    {
        "id": "db", "layer": 9, "name": "Dissemination blocks", "group": "Statistical",
        "tiled": True, "raw": "db_pages/", "tolerance_m": 25.0,
        "min_polygon_area_km2": 0.01, "min_hole_area_km2": 0.05,
        "description": "Dissemination blocks (508,248 features; tiled, no names)",
    },
]
LEVEL_BY_ID = {l["id"]: l for l in LEVELS}

# DB tiled level config (must match process_db_pages logic below)
DB_PAGE_SIZE = 2000
DB_LEVEL = 9
DB_TILE_M = 30000.0
DB_GRID_ORIGIN_X = -2700000.0
DB_GRID_ORIGIN_Y = -2800000.0
DB_MIN_POLY_KM2 = 0.01
DB_MIN_HOLE_KM2 = 0.05
DB_MAX_POLYS = 20
DB_MIN_TOL = 25.0
DB_MAX_TOL = 500.0
DB_K_TOL = 20.0
DB_MAX_FEATURE_ASSIGNED_POINTS = 300
DB_ROW_ATTRS = (
    "OBJECTID", "DBUID", "DGUID", "LANDAREA", "PRUID",
)

PR_ABBR = {
    "10": "NL", "11": "PE", "12": "NS", "13": "NB", "24": "QC", "35": "ON",
    "46": "MB", "47": "SK", "48": "AB", "59": "BC", "60": "YT", "61": "NT", "62": "NU",
}

SOURCE_INFO = {
    "name": "Statistics Canada",
    "dataset_url": "https://www12.statcan.gc.ca/census-recensement/2026/geo/sip-pis/boundary-limites/index2026-eng.cfm?year=26",
    "open_data_url": "https://open.canada.ca/data/en/dataset/edf21f3a-33c2-4602-9694-d6e1361692a9",
    "service_url": SERVICE_URL,
    "licence": "Open Government Licence – Canada",
    "licence_url": "https://open.canada.ca/en/open-government-licence-canada",
    "attribution": "Statistics Canada, 2026 Census Boundary Files",
}


def log(*a):
    print(*a, flush=True)


# ---------------------------------------------------------------- raw fetch
def fetch_raw_level(cfg, refresh=False):
    """Return GeoJSON features for one level, cached under RAW_CACHE."""
    path = os.path.join(RAW_CACHE, cfg["raw"])
    if os.path.exists(path) and os.path.getsize(path) > 1000 and not refresh:
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
        feats = d.get("features", [])
        log(f"  cached {cfg['raw']}: {len(feats)} features ({os.path.getsize(path)/1e6:.1f} MB)")
        return feats
    os.makedirs(RAW_CACHE, exist_ok=True)
    feats = []
    offset = 0
    page = 2000
    t0 = time.time()
    while True:
        params = {
            "where": "1=1", "outFields": "*", "returnGeometry": "true",
            "f": "geojson", "outSR": "4326", "orderByFields": "OBJECTID",
            "resultOffset": str(offset), "resultRecordCount": str(page),
        }
        url = f"{SERVICE_URL}/{cfg['layer']}/query"
        req = urllib.request.Request(url, data=urllib.parse.urlencode(params).encode(),
                                     headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=300, context=SSL_CONTEXT) as r:
            b = r.read()
        d = json.loads(b)
        if isinstance(d, dict) and d.get("error"):
            raise RuntimeError(f"StatCan query error layer {cfg['layer']}: {d['error']}")
        fs = d.get("features") or []
        feats.extend(fs)
        offset += len(fs)
        log(f"  fetched {cfg['id']} offset {offset-len(fs)}: {len(fs)} features ({len(b)/1e6:.1f} MB)")
        if len(fs) < page:
            break
    if not feats:
        raise RuntimeError(f"no features fetched for {cfg['id']}")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"type": "FeatureCollection", "features": feats}, f)
    os.replace(tmp, path)
    log(f"  wrote {path}: {len(feats)} features in {time.time()-t0:.1f}s ({os.path.getsize(path)/1e6:.1f} MB)")
    return feats


# ---------------------------------------------------------------- geometry filtering
def ring_area_km2(ring):
    """Fast approximate planar ring area in km² from lon/lat ring coords."""
    n = len(ring)
    if n < 4:
        return 0.0
    s = 0.0
    px, py = ring[0][0], ring[0][1]
    latsum = 0.0
    for i in range(1, n):
        x, y = ring[i][0], ring[i][1]
        s += px * y - x * py
        px, py = x, y
        latsum += y
    lat = latsum / (n - 1)
    return abs(s) * 0.5 * (111.32 * math.cos(math.radians(lat))) * 110.54


def _project_ring(ring):
    arr = np.asarray(ring, dtype=np.float64)
    x, y = project_xy(arr[:, 0], arr[:, 1])
    return np.column_stack((x, y))


def prepare_features(features, cfg):
    """Filter tiny islands/holes and project kept polygons to map space."""
    min_poly = float(cfg["min_polygon_area_km2"])
    min_hole = float(cfg["min_hole_area_km2"])
    out = []
    stats = {
        "raw_polygons": 0, "raw_holes": 0, "kept_polygons": 0, "kept_holes": 0,
        "dropped_polygons": 0, "dropped_holes": 0, "invalid_source_geoms": 0,
    }
    for ft in features:
        props = ft["properties"]
        g = ft["geometry"]
        if g is None:
            raise RuntimeError(f"{cfg['id']}: feature OBJECTID {props.get('OBJECTID')} has no geometry")
        polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        recs = []
        best_i = -1
        best_a = -1.0
        for i, poly in enumerate(polys):
            outer = poly[0]
            a = ring_area_km2(outer)
            recs.append((a, outer, poly[1:]))
            if a > best_a:
                best_a = a
                best_i = i
            stats["raw_polygons"] += 1
            stats["raw_holes"] += max(0, len(poly) - 1)
        kept = []
        for i, (a, outer, holes) in enumerate(recs):
            if a < min_poly and i != best_i:
                stats["dropped_polygons"] += 1
                continue
            kh = []
            for h in holes:
                if ring_area_km2(h) >= min_hole:
                    kh.append(h)
                else:
                    stats["dropped_holes"] += 1
            kept.append((a, outer, kh))
        built = []
        for a, outer, kh in kept:
            try:
                shell = _project_ring(outer)
                harr = [_project_ring(h) for h in kh]
                p = Polygon(shell, harr)
            except Exception:  # noqa: BLE001 - malformed source ring
                continue
            if p.is_empty:
                continue
            if not p.is_valid:
                stats["invalid_source_geoms"] += 1
                p = shapely.make_valid(p)
            parts = []
            if p.geom_type == "Polygon":
                parts = [p]
            elif p.geom_type in ("MultiPolygon", "GeometryCollection"):
                parts = [q for q in shapely.get_parts(p) if q.geom_type == "Polygon" and not q.is_empty]
            if parts:
                stats["kept_polygons"] += len(parts)
                stats["kept_holes"] += sum(len(q.interiors) for q in parts)
                built.extend(parts)
        if not built:
            # Guaranteed fallback: largest source polygon, unfiltered holes, projected.
            a, outer, holes = max(recs, key=lambda r: r[0])
            p = Polygon(_project_ring(outer), [_project_ring(h) for h in holes])
            if not p.is_valid:
                p = shapely.make_valid(p)
            parts = [p] if p.geom_type == "Polygon" else [
                q for q in shapely.get_parts(p) if q.geom_type == "Polygon" and not q.is_empty]
            built = parts
        out.append({"props": props, "polys": built})
    return out, stats


def _clean_ring_coords(ring):
    """Closed shapely ring -> open float32 ring (n,2) with consecutive dupes removed."""
    coords = np.asarray(ring.coords, dtype=np.float64)
    if len(coords) >= 2 and np.array_equal(coords[0], coords[-1]):
        coords = coords[:-1]
    if len(coords) < 3:
        return None
    keep = np.ones(len(coords), dtype=bool)
    keep[1:] = np.any(coords[1:] != coords[:-1], axis=1)
    coords = coords[keep]
    if len(coords) < 3:
        return None
    if np.array_equal(coords[0], coords[-1]):
        coords = coords[:-1]
    if len(coords) < 3:
        return None
    return coords.astype("<f4")


def simplify_features(prepared, tol, adaptive=None):
    """Simplify kept polygons per feature; return rings per feature + stats.

    adaptive: optional {"min_tol", "max_tol", "k"} -> per-polygon tolerance
    clamp(min_tol, max_tol, k * sqrt(area_km2)) (used for DA).
    """
    out = []
    stats = {"rings": 0, "points": 0, "fallback_features": 0}

    def rings_for_poly(poly, ptol):
        rings = []
        if poly.is_empty:
            return rings
        s = poly.simplify(ptol, preserve_topology=True) if ptol > 0 else poly
        if s.is_empty:
            s = poly
        if not s.is_valid:
            s = shapely.make_valid(s)
        if s.geom_type == "Polygon":
            ps = [s]
        elif s.geom_type in ("MultiPolygon", "GeometryCollection"):
            ps = [q for q in shapely.get_parts(s) if q.geom_type == "Polygon" and not q.is_empty]
        else:
            ps = []
        for q in ps:
            if q.is_empty:
                continue
            rr = []
            outer = _clean_ring_coords(q.exterior)
            if outer is None:
                continue
            rr.append(outer)
            for h in q.interiors:
                hc = _clean_ring_coords(h)
                if hc is not None:
                    rr.append(hc)
            if rr:
                rings.extend(rr)
        return rings

    def poly_tol(poly):
        if not adaptive:
            return tol
        area_km2 = poly.area / 1e6
        return min(float(adaptive["max_tol"]),
                   max(float(adaptive["min_tol"]),
                       float(adaptive["k"]) * math.sqrt(max(area_km2, 0.0))))

    for f in prepared:
        rings = []
        for poly in f["polys"]:
            rings.extend(rings_for_poly(poly, poly_tol(poly)))
        if not rings:
            # fallback: unsimplified projected largest polygon
            stats["fallback_features"] += 1
            for poly in f["polys"]:
                rings.extend(rings_for_poly(poly, poly_tol(poly)))
        if not rings:
            # extremely degenerate source polygon: keep first 3 distinct points of largest ring
            p = f["polys"][0]
            base = _clean_ring_coords(p.exterior)
            if base is None:
                coords = np.asarray(p.exterior.coords, dtype="<f4")
                base = coords[:3]
            rings = [base.astype("<f4")]
        out.append(rings)
        stats["rings"] += len(rings)
        stats["points"] += sum(len(r) for r in rings)
    return out, stats


# ---------------------------------------------------------------- binary writers
def build_borders_bin(features_rings):
    """SMCG kind 17 line buffer: closed rings as (p_i, p_{i+1}) line pairs."""
    total_pts = sum(len(r) for rings in features_rings for r in rings)
    n_verts = 2 * total_pts
    header = struct.pack("<4sBBHII", b"SMCG", 1, BORDER_KIND, 0, n_verts, 0)
    dt = np.dtype([("x", "<f4"), ("y", "<f4"), ("rgba", "u1", (4,))])
    out = bytearray(header)
    rgba = np.array(BORDER_RGB + (BORDER_ALPHA,), dtype=np.uint8)
    # append feature by feature / ring by ring to bound temporary memory
    for rings in features_rings:
        for ring in rings:
            n = len(ring)
            v = np.empty(2 * n, dtype=dt)
            v["x"][0::2] = ring[:, 0]
            v["y"][0::2] = ring[:, 1]
            nxt = np.roll(ring, -1, axis=0)
            v["x"][1::2] = nxt[:, 0]
            v["y"][1::2] = nxt[:, 1]
            v["rgba"][:] = rgba
            out.extend(v.tobytes())
    assert len(out) == 16 + 12 * n_verts
    return bytes(out), n_verts


def build_pick_bin(features_rings):
    """SMCP pick index: header + per-feature bbox/rings in feature order."""
    n_features = len(features_rings)
    out = bytearray(struct.pack("<4sBBHII", b"SMCP", 1, 0, 0, n_features, 0))
    for idx, rings in enumerate(features_rings):
        if not rings:
            raise RuntimeError(f"feature index {idx} has no rings")
        xmin = ymin = float("inf")
        xmax = ymax = float("-inf")
        for r in rings:
            x0 = float(np.float32(r[:, 0].min()))
            x1 = float(np.float32(r[:, 0].max()))
            y0 = float(np.float32(r[:, 1].min()))
            y1 = float(np.float32(r[:, 1].max()))
            if x0 < xmin:
                xmin = x0
            if y0 < ymin:
                ymin = y0
            if x1 > xmax:
                xmax = x1
            if y1 > ymax:
                ymax = y1
        out.extend(struct.pack("<IffffI", idx, xmin, ymin, xmax, ymax, len(rings)))
        for r in rings:
            n = len(r)
            out.extend(struct.pack("<I", n))
            out.extend(np.ascontiguousarray(r, dtype="<f4").tobytes())
    return bytes(out)


# ---------------------------------------------------------------- feature metadata
def _norm_text(v):
    if v is None:
        return ""
    return str(v).strip()


def _split_bilingual(fallback):
    if " / " in fallback:
        a, b = fallback.split(" / ", 1)
        return a.strip(), b.strip()
    return fallback.strip(), fallback.strip()


def _pick_names(props, name_key, en_key=None, fr_key=None):
    fallback = _norm_text(props.get(name_key))
    en = _norm_text(props.get(en_key)) if en_key else ""
    fr = _norm_text(props.get(fr_key)) if fr_key else ""
    if en:
        name = en
    else:
        name = _split_bilingual(fallback)[0]
    if fr:
        name_fr = fr
    else:
        name_fr = _split_bilingual(fallback)[1]
    return name, name_fr


def feature_record(cid, p):
    pr = PR_ABBR.get(str(p.get("PRUID")), str(p.get("PRUID") or ""))
    prov = pr if pr else None
    if cid == "pr":
        uid = str(p.get("PRUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "PRNAME", "PRENAME", "PRFNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
    elif cid == "car":
        uid = str(p.get("CARUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "CARNAME", "CARENAME", "CARFNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
    elif cid == "er":
        uid = str(p.get("ERUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "ERNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
    elif cid == "fed":
        uid = str(p.get("FEDUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "FEDNAME", "FEDENAME", "FEDFNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
    elif cid == "cd":
        uid = str(p.get("CDUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "CDNAME", "CDENAME", "CDFNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
        if _norm_text(p.get("CDTYPE")):
            rec["type"] = _norm_text(p.get("CDTYPE"))
    elif cid == "ccs":
        uid = str(p.get("CCSUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "CCSNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
    elif cid == "csd":
        uid = str(p.get("CSDUID"))
        dguid = p.get("DGUID")
        name, name_fr = _pick_names(p, "CSDNAME", "CSDENAME", "CSDFNAME")
        rec = {"uid": uid, "dguid": dguid, "name": name, "name_fr": name_fr}
        if _norm_text(p.get("CSDTYPE")):
            rec["type"] = _norm_text(p.get("CSDTYPE"))
    elif cid == "ada":
        uid = str(p.get("ADAUID"))
        dguid = p.get("DGUID")
        rec = {"uid": uid, "dguid": dguid, "name": f"ADA {uid}", "name_fr": f"ADA {uid}"}
    elif cid == "da":
        uid = str(p.get("DAUID"))
        dguid = p.get("DGUID")
        rec = {"uid": uid, "dguid": dguid, "name": f"DA {uid}", "name_fr": f"DA {uid}"}
    else:
        raise ValueError(cid)
    if prov:
        rec["province"] = prov
    if cid == "pr":
        rec["province"] = pr
    try:
        la = float(p.get("LANDAREA"))
    except (TypeError, ValueError):
        la = None
    if la is not None and math.isfinite(la):
        rec["land_area_m2"] = int(round(la * 1_000_000.0))
    return rec


# ---------------------------------------------------------------- compression helpers
def _compress_files(paths):
    if not paths:
        return
    cmd = ["node", COMPRESS_SCRIPT] + paths
    r = subprocess.run(cmd, cwd=os.path.dirname(os.path.dirname(HERE)), capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"compress_files.mjs failed: {r.stderr[-2000:]}")
    for line in r.stdout.strip().splitlines():
        log("  " + line)


def _file_meta(path):
    d = {"bytes": os.path.getsize(path)}
    for ext in ("br", "gz"):
        sib = f"{path}.{ext}"
        d[f"{ext}_bytes"] = os.path.getsize(sib) if os.path.exists(sib) else None
    return d


# ---------------------------------------------------------------- build level
def build_level(cfg, refresh=False, compress=True):
    cid = cfg["id"]
    t0 = time.time()
    log(f"== {cid} ({cfg['name']}) layer {cfg['layer']}")
    raw_feats = fetch_raw_level(cfg, refresh=refresh)
    # deterministic feature order: ascending OBJECTID
    raw_feats = sorted(raw_feats, key=lambda ft: int(ft["properties"].get("OBJECTID", 0)))
    oids = [int(ft["properties"].get("OBJECTID", 0)) for ft in raw_feats]
    if len(set(oids)) != len(oids):
        raise RuntimeError(f"{cid}: duplicate OBJECTID in raw features")
    log(f"  raw features={len(raw_feats)} unique OBJECTIDs={len(set(oids))}")
    prepared, pstats = prepare_features(raw_feats, cfg)
    log(f"  filter: raw polys={pstats['raw_polygons']} holes={pstats['raw_holes']} -> kept polys={pstats['kept_polygons']} holes={pstats['kept_holes']} (dropped {pstats['dropped_polygons']} islands / {pstats['dropped_holes']} holes); invalid source={pstats['invalid_source_geoms']}")
    features_rings, sstats = simplify_features(
        prepared, float(cfg["tolerance_m"]), adaptive=cfg.get("adaptive_tolerance"))
    if any(not r for r in features_rings):
        raise RuntimeError(f"{cid}: some feature has no rings")
    if cfg.get("adaptive_tolerance"):
        at = cfg["adaptive_tolerance"]
        log(f"  simplify adaptive clamp({at['min_tol']:.0f}..{at['max_tol']:.0f} m, {at['k']}*sqrt(area_km2)): "
            f"rings={sstats['rings']} points={sstats['points']} fallbacks={sstats['fallback_features']}")
    else:
        log(f"  simplify {cfg['tolerance_m']} m: rings={sstats['rings']} points={sstats['points']} fallbacks={sstats['fallback_features']}")
    borders, n_verts = build_borders_bin(features_rings)
    pick = build_pick_bin(features_rings)
    feats_out = [feature_record(cid, f["props"]) for f in prepared]
    if len(feats_out) != len(features_rings):
        raise RuntimeError(f"{cid}: feature metadata/ring count mismatch")
    features_doc = {"level": cid, "features": feats_out}
    features_raw = json.dumps(features_doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    out_dir = os.path.join(OUT_DIR, cid)
    os.makedirs(out_dir, exist_ok=True)
    paths = {
        "borders": os.path.join(out_dir, "borders.bin"),
        "pick": os.path.join(out_dir, "pick.bin"),
        "features": os.path.join(out_dir, "features.json"),
    }
    for key, data in (("borders", borders), ("pick", pick), ("features", features_raw)):
        tmp = paths[key] + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, paths[key])
    if compress:
        _compress_files(list(paths.values()))
    bmeta = _file_meta(paths["borders"])
    pmeta = _file_meta(paths["pick"])
    fmeta = _file_meta(paths["features"])
    count = len(feats_out)
    desc = cfg.get("description") or f"{cfg['name']} ({count:,})"
    meta = {
        "id": cid,
        "name": cfg["name"],
        "group": cfg["group"],
        "description": desc,
        "count": count,
        "point_count": int(sstats["points"]),
        "ring_count": int(sstats["rings"]),
        "tolerance_m": float(cfg["tolerance_m"]),
        "min_polygon_area_km2": float(cfg["min_polygon_area_km2"]),
        "min_hole_area_km2": float(cfg["min_hole_area_km2"]),
        **({"adaptive_tolerance": cfg["adaptive_tolerance"]} if cfg.get("adaptive_tolerance") else {}),
        "border_bytes": bmeta["bytes"],
        "border_br_bytes": bmeta["br_bytes"],
        "border_gz_bytes": bmeta["gz_bytes"],
        "pick_bytes": pmeta["bytes"],
        "pick_br_bytes": pmeta["br_bytes"],
        "pick_gz_bytes": pmeta["gz_bytes"],
        "features_bytes": fmeta["bytes"],
        "features_br_bytes": fmeta["br_bytes"],
        "features_gz_bytes": fmeta["gz_bytes"],
        "files": {
            "borders": f"{cid}/borders.bin",
            "pick": f"{cid}/pick.bin",
            "features": f"{cid}/features.json",
        },
        "raw_stats": {
            **pstats,
            **sstats,
            "raw_obj_count": len(raw_feats),
            "raw_polygon_count": pstats["raw_polygons"],
            "raw_hole_count": pstats["raw_holes"],
            "dropped_polygon_count": pstats["dropped_polygons"],
            "dropped_hole_count": pstats["dropped_holes"],
        },
    }
    log(f"  wrote {cid}: count={count} pts={sstats['points']} rings={sstats['rings']} "
        f"borders={bmeta['bytes']} (br {bmeta['br_bytes']}) pick={pmeta['bytes']} (br {pmeta['br_bytes']}) "
        f"features={fmeta['bytes']} (br {fmeta['br_bytes']}) in {time.time()-t0:.1f}s")
    return meta


# ---------------------------------------------------------------- DB tiled level
def _http_get_bytes(url, timeout=180, tries=5, label=""):
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout, context=SSL_CONTEXT) as r:
                return r.read()
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2 + 2 * attempt)
    raise RuntimeError(f"GET failed ({label or url}): {last}")


def fetch_db_pages(refresh=False):
    """Ensure gzip-cached DB pages (page_000..page_NNN.geojson.gz) exist."""
    page_dir = os.path.join(RAW_CACHE, "db_pages")
    os.makedirs(page_dir, exist_ok=True)
    count_params = urllib.parse.urlencode({"where": "1=1", "returnCountOnly": "true", "f": "json"})
    raw = _http_get_bytes(f"{SERVICE_URL}/{DB_LEVEL}/query?{count_params}", timeout=60,
                          label="DB count")
    count = int(json.loads(raw).get("count", 0))
    if count <= 0:
        raise RuntimeError("DB service returned count 0")
    npages = (count + DB_PAGE_SIZE - 1) // DB_PAGE_SIZE
    log(f"  DB service count={count}, pages={npages} ({DB_PAGE_SIZE}/page)")
    todo = []
    for i in range(npages):
        path = os.path.join(page_dir, f"page_{i:03d}.geojson.gz")
        if refresh or not os.path.exists(path) or os.path.getsize(path) < 100:
            todo.append((i, path))
    cache_hits = npages - len(todo)

    def fetch_one(item):
        i, path = item
        params = {
            "where": "1=1", "outFields": "*", "returnGeometry": "true", "f": "geojson",
            "outSR": "4326", "orderByFields": "OBJECTID",
            "resultOffset": str(i * DB_PAGE_SIZE), "resultRecordCount": str(DB_PAGE_SIZE),
        }
        url = f"{SERVICE_URL}/{DB_LEVEL}/query?{urllib.parse.urlencode(params)}"
        b = _http_get_bytes(url, timeout=240, label=f"DB page {i}")
        d = json.loads(b)
        fs = d.get("features")
        if fs is None:
            raise RuntimeError(f"DB page {i} error: {str(d)[:200]}")
        tmp = path + ".tmp"
        with gzip.open(tmp, "wb", compresslevel=6) as f:
            f.write(b)
        os.replace(tmp, path)
        return i, len(fs), len(b)

    if todo:
        log(f"  DB pages: {cache_hits} cached, fetching {len(todo)} from StatCan ...")
        t0 = time.time()
        done = 0
        with cf.ThreadPoolExecutor(max_workers=5) as ex:
            futs = [ex.submit(fetch_one, it) for it in todo]
            for fut in cf.as_completed(futs):
                i, n, nb = fut.result()
                done += 1
                if done % 20 == 0 or done == len(todo):
                    log(f"    fetched {done}/{len(todo)} pages ({time.time()-t0:.0f}s)")
    # verify cached page counts
    total = 0
    for i in range(npages):
        path = os.path.join(page_dir, f"page_{i:03d}.geojson.gz")
        if not os.path.exists(path):
            raise RuntimeError(f"missing DB page cache {path}")
        if not refresh:
            # cheap count without keeping JSON in memory
            with gzip.open(path, "rb") as f:
                d = json.loads(f.read())
            total += len(d.get("features", []))
            del d
        else:
            total = count
            break
    if total and total != count:
        raise RuntimeError(f"DB cached pages feature sum {total} != service count {count}")
    log(f"  DB raw pages ready: {npages} pages, {count} features ({sum(os.path.getsize(os.path.join(page_dir, f'page_{i:03d}.geojson.gz')) for i in range(npages))/1e6:.1f} MB gz)")
    return page_dir, npages, count


def _db_rings_bbox(rings):
    xs = np.concatenate([r[:, 0] for r in rings])
    ys = np.concatenate([r[:, 1] for r in rings])
    return (float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max()))


def _db_tile_span(bbox):
    x0, y0, x1, y1 = bbox
    nx = int(np.floor((x1 - DB_GRID_ORIGIN_X) / DB_TILE_M)) - int(np.floor((x0 - DB_GRID_ORIGIN_X) / DB_TILE_M)) + 1
    ny = int(np.floor((y1 - DB_GRID_ORIGIN_Y) / DB_TILE_M)) - int(np.floor((y0 - DB_GRID_ORIGIN_Y) / DB_TILE_M)) + 1
    return max(1, nx) * max(1, ny)


def _db_simplify_polys(polys, tol):
    rings = []
    for p in polys:
        s = p.simplify(tol, preserve_topology=True) if tol > 0 else p
        if s.is_empty:
            s = p
        if not s.is_valid:
            s = shapely.make_valid(s)
        ps = [s] if s.geom_type == "Polygon" else (
            [q for q in shapely.get_parts(s) if q.geom_type == "Polygon" and not q.is_empty]
            if s.geom_type in ("MultiPolygon", "GeometryCollection") else [])
        for q in ps:
            if q.is_empty:
                continue
            o = _clean_ring_coords(q.exterior)
            if o is None:
                continue
            rings.append(o)
            for h in q.interiors:
                hc = _clean_ring_coords(h)
                if hc is not None:
                    rings.append(hc)
    return rings, sum(len(r) for r in rings)


def _db_cap_for_tiles(built, initial_rings, stats):
    """Coarsen a DB feature if points * intersecting tiles exceeds the budget."""
    bbox = _db_rings_bbox(initial_rings)
    span = _db_tile_span(bbox)
    npts = sum(len(r) for r in initial_rings)
    if span == 1 or npts * span <= DB_MAX_FEATURE_ASSIGNED_POINTS:
        return initial_rings, bbox
    stats["cost_capped_features"] += 1
    polys_sorted = sorted(built, key=lambda p: -p.area)

    def try_seq(k_list, tols):
        for k in k_list:
            for tol in tols:
                rr, pp = _db_simplify_polys(polys_sorted[:k], tol)
                if not rr:
                    continue
                bb = _db_rings_bbox(rr)
                sp = _db_tile_span(bb)
                if pp * sp <= DB_MAX_FEATURE_ASSIGNED_POINTS:
                    return rr, bb
        return None

    tols = [300, 600, 1200, 2400, 4800, 9600, 19200, 38400, 76800, 153600, 307200, 614400, 1228800, 2457600]
    if span > 50 or len(polys_sorted) == 1:
        res = try_seq([1], tols)
    else:
        ks = sorted(set([len(polys_sorted), max(1, len(polys_sorted) // 4), max(1, len(polys_sorted) // 16), 1]), reverse=True)
        res = try_seq(ks, tols)
    if res is not None:
        stats["cost_capped_features_reduced"] += 1
        return res
    # final fallback: triangle from convex hull extremes
    hull = polys_sorted[0].convex_hull
    if hull.geom_type == "Polygon":
        h = np.asarray(hull.exterior.coords, dtype=np.float64)[:-1]
        if len(h) >= 3:
            i0 = 0
            i1 = int(np.argmax(np.hypot(h[:, 0] - h[i0, 0], h[:, 1] - h[i0, 1])))
            d1 = h - h[i0]
            d2 = h - h[i1]
            cross = np.abs(d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0])
            i2 = int(np.argmax(cross))
            tri = np.array([h[i0], h[i1], h[i2]], dtype="<f4")
            if len({tuple(tri[0]), tuple(tri[1]), tuple(tri[2])}) == 3:
                stats["cost_capped_features_triangle"] += 1
                return [tri], _db_rings_bbox([tri])
    stats["cost_capped_features_unreduced"] += 1
    return initial_rings, bbox


def _db_process_feature(ft, stats):
    props = ft["properties"]
    g = ft["geometry"]
    polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
    recs = []
    best_i = -1
    best_a = -1.0
    for i, poly in enumerate(polys):
        a = ring_area_km2(poly[0])
        recs.append((a, poly))
        stats["raw_polys"] += 1
        stats["raw_holes"] += max(0, len(poly) - 1)
        stats["raw_pts"] += sum(len(r) - 1 for r in poly)
        if a > best_a:
            best_a = a
            best_i = i
    order = sorted(range(len(recs)), key=lambda i: -recs[i][0])
    keep = set(order[:DB_MAX_POLYS])
    built = []
    for i, (a, poly) in enumerate(recs):
        if i not in keep:
            stats["dropped_polys"] += 1
            continue
        if a < DB_MIN_POLY_KM2 and i != best_i:
            stats["dropped_polys"] += 1
            continue
        outer = poly[0]
        kh = []
        for h in poly[1:]:
            if ring_area_km2(h) >= DB_MIN_HOLE_KM2:
                kh.append(h)
            else:
                stats["dropped_holes"] += 1
        try:
            p = Polygon(_project_ring(outer), [_project_ring(h) for h in kh])
        except Exception:  # noqa: BLE001
            continue
        if p.is_empty:
            continue
        if not p.is_valid:
            stats["invalid_raw"] += 1
            p = shapely.make_valid(p)
        parts = [p] if p.geom_type == "Polygon" else (
            [q for q in shapely.get_parts(p) if q.geom_type == "Polygon" and not q.is_empty]
            if p.geom_type in ("MultiPolygon", "GeometryCollection") else [])
        built.extend(parts)
    if not built:
        a, poly = recs[best_i]
        p = Polygon(_project_ring(poly[0]))
        if not p.is_valid:
            p = shapely.make_valid(p)
        if p.geom_type == "Polygon":
            built.append(p)
    rings = []
    for p in built:
        area_km2 = p.area / 1e6
        tl = min(DB_MAX_TOL, max(DB_MIN_TOL, DB_K_TOL * math.sqrt(max(area_km2, 0.0))))
        rr, _ = _db_simplify_polys([p], tl)
        rings.extend(rr)
    if not rings:
        o = _clean_ring_coords(built[0].exterior)
        if o is not None:
            rings.append(o)
    if not rings:
        raise RuntimeError(f"DB feature {props.get('DBUID')} has no rings")
    rings, bbox = _db_cap_for_tiles(built, rings, stats)
    if not rings:
        raise RuntimeError(f"DB feature {props.get('DBUID')} has no rings after cap")
    uid = str(props.get("DBUID"))
    la = props.get("LANDAREA")
    land_m2 = int(round(float(la) * 1_000_000.0)) if la is not None else 0
    prov = PR_ABBR.get(str(props.get("PRUID")), str(props.get("PRUID") or ""))
    stats["kept_features"] += 1
    stats["kept_rings"] += len(rings)
    stats["kept_pts"] += sum(len(r) for r in rings)
    return {
        "uid": uid, "dguid": props.get("DGUID"), "province": prov,
        "land_area_m2": land_m2, "bbox": bbox, "rings": rings,
    }


def _db_process_page_worker(args):
    i, page_dir, proc_dir, force = args
    out_path = os.path.join(proc_dir, f"page_{i:03d}.pkl")
    if os.path.exists(out_path) and os.path.getsize(out_path) > 100 and not force:
        with open(out_path, "rb") as f:
            recs, stats = pickle.load(f)
        return i, len(recs), stats
    path = os.path.join(page_dir, f"page_{i:03d}.geojson.gz")
    with gzip.open(path, "rb") as f:
        d = json.loads(f.read())
    feats = sorted(d["features"], key=lambda ft: int(ft["properties"].get("OBJECTID", 0)))
    stats = {
        "raw_feats": len(feats), "raw_polys": 0, "raw_holes": 0, "raw_pts": 0,
        "dropped_polys": 0, "dropped_holes": 0, "kept_features": 0, "kept_rings": 0,
        "kept_pts": 0, "invalid_raw": 0, "cost_capped_features": 0,
        "cost_capped_features_reduced": 0, "cost_capped_features_triangle": 0,
        "cost_capped_features_unreduced": 0,
    }
    recs = [_db_process_feature(ft, stats) for ft in feats]
    tmp = out_path + ".tmp"
    with open(tmp, "wb") as f:
        pickle.dump((recs, stats), f, protocol=4)
    os.replace(tmp, out_path)
    return i, len(recs), stats


def ensure_db_processed(refresh=False):
    page_dir, npages, count = fetch_db_pages(refresh=refresh)
    proc_dir = os.path.join(RAW_CACHE, "db_processed")
    os.makedirs(proc_dir, exist_ok=True)
    # detect complete cache
    cached_complete = all(
        os.path.exists(os.path.join(proc_dir, f"page_{i:03d}.pkl"))
        and os.path.getsize(os.path.join(proc_dir, f"page_{i:03d}.pkl")) > 100
        for i in range(npages))
    if cached_complete and not refresh:
        log(f"  DB processed page cache present ({npages} pages) — reusing")
    t0 = time.time()
    workers = max(1, min(6, os.cpu_count() or 1))
    args_list = [(i, page_dir, proc_dir, refresh) for i in range(npages)]
    total = {
        "raw_feats": 0, "raw_polys": 0, "raw_holes": 0, "raw_pts": 0,
        "dropped_polys": 0, "dropped_holes": 0, "kept_features": 0, "kept_rings": 0,
        "kept_pts": 0, "invalid_raw": 0, "cost_capped_features": 0,
        "cost_capped_features_reduced": 0, "cost_capped_features_triangle": 0,
        "cost_capped_features_unreduced": 0,
    }
    if cached_complete and not refresh:
        # read stats quickly from each pickle (also checks integrity counts)
        for i in range(npages):
            with open(os.path.join(proc_dir, f"page_{i:03d}.pkl"), "rb") as f:
                recs, stats = pickle.load(f)
            for k in total:
                total[k] += stats.get(k, 0)
            if len(recs) != stats.get("raw_feats"):
                raise RuntimeError(f"DB processed cache page {i} count mismatch")
    else:
        ctx = mp.get_context("fork") if "fork" in mp.get_all_start_methods() else mp.get_context()
        done = 0
        with ctx.Pool(workers) as pool:
            for i, n, stats in pool.imap_unordered(_db_process_page_worker, args_list, chunksize=1):
                for k in total:
                    total[k] += stats.get(k, 0)
                done += 1
                if done % 20 == 0 or done == npages:
                    log(f"  DB processed {done}/{npages} pages ({time.time()-t0:.0f}s) kept_feats={total['kept_features']} pts={total['kept_pts']}")
    if total["raw_feats"] != count or total["kept_features"] != count:
        raise RuntimeError(f"DB feature count mismatch: raw={total['raw_feats']} kept={total['kept_features']} service={count}")
    log(f"  DB processed cache ready: {total['kept_features']} features, {total['kept_rings']} rings, "
        f"{total['kept_pts']} unique pts, {total['cost_capped_features']} cost-capped "
        f"(reduced {total['cost_capped_features_reduced']}, triangle {total['cost_capped_features_triangle']})")
    return proc_dir, npages, count, total


def _run_compress_assets():
    script = os.path.join(HERE, "compress_assets.mjs")
    if not os.path.exists(script):
        return
    r = subprocess.run(["node", script], cwd=os.path.dirname(os.path.dirname(HERE)),
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"compress_assets.mjs failed: {r.stderr[-2000:]}")
    for line in r.stdout.strip().splitlines():
        log("  " + line)


def build_db_tiled(cfg, refresh=False, compress=True):
    cid = "db"
    t0 = time.time()
    log(f"== {cid} ({cfg['name']}) layer {cfg['layer']} [TILED tile_m={int(DB_TILE_M)}m origin=({DB_GRID_ORIGIN_X:.0f},{DB_GRID_ORIGIN_Y:.0f})]")
    proc_dir, npages, count, raw_stats = ensure_db_processed(refresh=refresh)
    db_dir = os.path.join(OUT_DIR, "db")
    if os.path.exists(db_dir):
        shutil.rmtree(db_dir)
    tiles_dir = os.path.join(db_dir, "tiles")
    os.makedirs(tiles_dir, exist_ok=True)
    tiles = {}  # (ix,iy) -> list[rec]
    n_recs = 0
    uids = set()
    t1 = time.time()
    for p in range(npages):
        with open(os.path.join(proc_dir, f"page_{p:03d}.pkl"), "rb") as f:
            recs, _stats = pickle.load(f)
        for rec in recs:
            n_recs += 1
            uid = rec["uid"]
            if uid in uids:
                raise RuntimeError(f"DB duplicate uid {uid}")
            uids.add(uid)
            x0, y0, x1, y1 = rec["bbox"]
            ix0 = int(np.floor((x0 - DB_GRID_ORIGIN_X) / DB_TILE_M))
            ix1 = int(np.floor((x1 - DB_GRID_ORIGIN_X) / DB_TILE_M))
            iy0 = int(np.floor((y0 - DB_GRID_ORIGIN_Y) / DB_TILE_M))
            iy1 = int(np.floor((y1 - DB_GRID_ORIGIN_Y) / DB_TILE_M))
            if ix0 > ix1:
                ix0, ix1 = ix1, ix0
            if iy0 > iy1:
                iy0, iy1 = iy1, iy0
            for ix in range(ix0, ix1 + 1):
                for iy in range(iy0, iy1 + 1):
                    tiles.setdefault((ix, iy), []).append(rec)
    if n_recs != count:
        raise RuntimeError(f"DB processed records {n_recs} != count {count}")
    tile_keys = sorted(tiles.keys(), key=lambda k: (k[0], k[1]))
    log(f"  DB assigned {n_recs} features into {len(tile_keys)} tiles "
        f"({sum(len(v) for v in tiles.values())} feature occurrences) in {time.time()-t1:.1f}s")
    tile_meta = []
    raw_paths = []
    total_feat_occ = 0
    total_pts = 0
    for ti, key in enumerate(tile_keys):
        ix, iy = key
        recs = tiles[key]
        tid = f"{ix}_{iy}"
        tdir = os.path.join(tiles_dir, tid)
        os.makedirs(tdir, exist_ok=True)
        feats_meta = []
        rings_list = []
        for rec in recs:
            uid = rec["uid"]
            feats_meta.append({
                "uid": uid, "dguid": rec["dguid"], "name": f"DB {uid}", "name_fr": f"DB {uid}",
                "province": rec["province"], "land_area_m2": rec["land_area_m2"],
            })
            rings_list.append(rec["rings"])
        borders, _nverts = build_borders_bin(rings_list)
        pick = build_pick_bin(rings_list)
        fdoc = {"level": "db", "tile": tid, "features": feats_meta}
        fjson = json.dumps(fdoc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        bpaths = {
            "borders": os.path.join(tdir, "borders.bin"),
            "pick": os.path.join(tdir, "pick.bin"),
            "features": os.path.join(tdir, "features.json"),
        }
        for k, data in (("borders", borders), ("pick", pick), ("features", fjson)):
            with open(bpaths[k], "wb") as f:
                f.write(data)
            raw_paths.append(bpaths[k])
        npts = sum(sum(len(r) for r in rings) for rings in rings_list)
        total_feat_occ += len(recs)
        total_pts += npts
        tile_meta.append({
            "id": tid,
            "bbox": [DB_GRID_ORIGIN_X + ix * DB_TILE_M, DB_GRID_ORIGIN_Y + iy * DB_TILE_M,
                     DB_GRID_ORIGIN_X + (ix + 1) * DB_TILE_M, DB_GRID_ORIGIN_Y + (iy + 1) * DB_TILE_M],
            "features": len(recs),
            "point_count": npts,
            "border_bytes": len(borders),
            "pick_bytes": len(pick),
            "features_bytes": len(fjson),
            "files": {
                "borders": f"db/tiles/{tid}/borders.bin",
                "pick": f"db/tiles/{tid}/pick.bin",
                "features": f"db/tiles/{tid}/features.json",
            },
        })
        if (ti + 1) % 2000 == 0 or (ti + 1) == len(tile_keys):
            log(f"  DB wrote {ti+1}/{len(tile_keys)} raw tiles ({time.time()-t1:.0f}s)")
    if compress:
        t2 = time.time()
        _run_compress_assets()
        log(f"  DB compressed tiles in {time.time()-t2:.0f}s")
    for tm in tile_meta:
        tdir = os.path.join(tiles_dir, tm["id"])
        for k, fn in (("border", "borders.bin"), ("pick", "pick.bin"), ("features", "features.json")):
            p = os.path.join(tdir, fn)
            for ext in ("br", "gz"):
                sib = f"{p}.{ext}"
                if not os.path.exists(sib):
                    raise RuntimeError(f"missing compressed sibling {sib}")
                tm[f"{k}_{ext}_bytes"] = os.path.getsize(sib)
    totals = {
        "border_bytes": sum(t["border_bytes"] for t in tile_meta),
        "border_br_bytes": sum(t["border_br_bytes"] for t in tile_meta),
        "border_gz_bytes": sum(t["border_gz_bytes"] for t in tile_meta),
        "pick_bytes": sum(t["pick_bytes"] for t in tile_meta),
        "pick_br_bytes": sum(t["pick_br_bytes"] for t in tile_meta),
        "pick_gz_bytes": sum(t["pick_gz_bytes"] for t in tile_meta),
        "features_bytes": sum(t["features_bytes"] for t in tile_meta),
        "features_br_bytes": sum(t["features_br_bytes"] for t in tile_meta),
        "features_gz_bytes": sum(t["features_gz_bytes"] for t in tile_meta),
    }
    db_manifest = {
        "level": "db",
        "tiled": True,
        "tile_m": int(DB_TILE_M),
        "grid": {
            "tile_m": int(DB_TILE_M),
            "origin": [DB_GRID_ORIGIN_X, DB_GRID_ORIGIN_Y],
            "crs": "origin-relative Elections Canada 2025 LCC map space (metres)",
            "index_rule": "ix = floor((x - origin_x) / tile_m); iy = floor((y - origin_y) / tile_m)",
            "bbox_rule": "tile bbox = [origin_x + ix*tile_m, origin_y + iy*tile_m, origin_x + (ix+1)*tile_m, origin_y + (iy+1)*tile_m]",
            "assignment": "feature assigned to every tile its simplified map-space bbox intersects; geometry not clipped; duplicates share the same features.json/pick local order; point inside a feature implies the point's tile is among the feature's assigned tiles",
        },
        "tile_count": len(tile_meta),
        "feature_count": count,
        "feature_tile_occurrences": total_feat_occ,
        "point_count": total_pts,
        "tolerance": {
            "urban_min_m": DB_MIN_TOL, "adaptive_rule": f"clamp({DB_MIN_TOL:.0f} m, {DB_MAX_TOL:.0f} m, {DB_K_TOL:.0f}*sqrt(polygon_area_km2))",
            "max_polygons_per_feature": DB_MAX_POLYS, "min_polygon_area_km2": DB_MIN_POLY_KM2,
            "min_hole_area_km2": DB_MIN_HOLE_KM2,
            "max_feature_assigned_points": DB_MAX_FEATURE_ASSIGNED_POINTS,
            "note": "features whose points * intersecting-tile count exceed the budget are coarsened (largest polygon / higher tolerance) to cap multi-tile duplication of remote Arctic blocks",
        },
        "raw_stats": raw_stats,
        "totals": totals,
        "source": SOURCE_INFO,
        "files": "tiles/<tile_id>/{borders.bin,pick.bin,features.json}(+.br/.gz)",
        "tiles": tile_meta,
    }
    mpath = os.path.join(db_dir, "manifest.json")
    with open(mpath, "w", encoding="utf-8") as f:
        json.dump(db_manifest, f, separators=(",", ":"), ensure_ascii=False)
    if compress:
        _compress_files([mpath])
    desc = cfg.get("description") or f"{cfg['name']} ({count:,})"
    meta = {
        "id": "db",
        "name": cfg["name"],
        "group": cfg["group"],
        "description": desc,
        "tiled": True,
        "count": count,
        "feature_count": count,
        "tile_count": len(tile_meta),
        "tile_m": int(DB_TILE_M),
        "grid": db_manifest["grid"],
        "manifest": "db/manifest.json",
        "manifest_bytes": os.path.getsize(mpath),
        "manifest_br_bytes": os.path.getsize(mpath + ".br"),
        "manifest_gz_bytes": os.path.getsize(mpath + ".gz"),
        "feature_tile_occurrences": total_feat_occ,
        "point_count": total_pts,
        **totals,
        "tolerance_m": DB_MIN_TOL,
        "min_polygon_area_km2": DB_MIN_POLY_KM2,
        "min_hole_area_km2": DB_MIN_HOLE_KM2,
        "max_feature_assigned_points": DB_MAX_FEATURE_ASSIGNED_POINTS,
        "files_pattern": "db/tiles/<tile_id>/{borders.bin,pick.bin,features.json}",
        "raw_stats": raw_stats,
    }
    log(f"  wrote db: tiles={len(tile_meta)} features={count} occurrences={total_feat_occ} pts={total_pts} "
        f"borders raw={totals['border_bytes']} (br {totals['border_br_bytes']}) pick raw={totals['pick_bytes']} "
        f"(br {totals['pick_br_bytes']}) features raw={totals['features_bytes']} (br {totals['features_br_bytes']}) "
        f"in {time.time()-t0:.1f}s")
    return meta


def write_manifest(levels_meta):
    omitted = []
    manifest = {
        "year": 2026,
        "title": "2026 Census boundary files",
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": SOURCE_INFO,
        "geometry": {
            "crs": "origin-relative Elections Canada 2025 LCC map space (GRS80 2SP, lat0=63.390675, lon0=-91.86666666666666, lat1=49, lat2=77; FE=6200000, FN=3000000; origin=6338679,3370939)",
            "more": "source files EPSG:3347 NAD83 Statistics Canada Lambert, fetched as lon/lat (outSR=4326) and projected vectorised to app LCC",
            "encoding": "SMCG kind 17 LINES: 16-byte header ('SMCG', version 1, kind 17, u16 reserved 0, u32 vertex count, u32 reserved 0); 12-byte vertices (f32 x, f32 y in origin-relative LCC metres, u8 r, u8 g, u8 b, u8 a); closed rings emitted as line-pair segments (p0,p1),(p1,p2),...,(p_last,p0) over the same open ring vertices stored in pick.bin",
            "kind": BORDER_KIND,
            "colour": {"r": BORDER_RGB[0], "g": BORDER_RGB[1], "b": BORDER_RGB[2], "a": BORDER_ALPHA},
            "units": "metres, origin-relative LCC map space",
            "pick_format": "SMCP: 16-byte header ('SMCP', version 1 at offset 4, u32 feature count at offset 8); per feature 24-byte record (u32 feature index 0..N-1, f32 bbox xmin,ymin,xmax,ymax, u32 ring_count); then per ring u32 n + n*(f32 x, f32 y); even-odd rings, no repeated closing vertex; feature order matches features.json",
            "features_format": "{level, features:[{uid,dguid,name,name_fr,type?,province?,land_area_m2}]}; province is 2-letter abbreviation; land_area_m2 is integer m2 (StatCan LANDAREA km2 * 1e6); tiled level files also carry tile:<id>",
            "simplification": "per-feature Douglas-Peucker in map metres (shapely preserve_topology) after dropping outer polygons and holes below per-level km2 thresholds; each feature keeps at least its largest polygon; borders and pick use identical simplified rings (float32 map coords); DA uses area-adaptive tolerance clamp(75..1000 m, 40*sqrt(area_km2)); DB is tiled with 30 km map-space grid and area-adaptive/per-feature cost-capped simplification (see db/manifest.json)",
            "tiled_levels": ["db"],
            "tile_grid": {"level": "db", "tile_m": int(DB_TILE_M), "origin": [DB_GRID_ORIGIN_X, DB_GRID_ORIGIN_Y],
                          "manifest": "db/manifest.json", "index_rule": "ix=floor((x-origin_x)/tile_m), iy=floor((y-origin_y)/tile_m)", "tile_id": "<ix>_<iy>"},
        },
        "levels": levels_meta,
        "omitted_levels": omitted,
        "notes": "All 10 boundary levels released in the November 18, 2026 release are included: 8 full levels + DA (full, adaptive tolerance) + DB (tiled, 30 km map-space grid; see db/manifest.json). No released level is omitted.",
    }
    idx_path = os.path.join(OUT_DIR, "index.json")
    tmp = idx_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, separators=(",", ":"), ensure_ascii=False)
    os.replace(tmp, idx_path)
    _compress_files([idx_path])
    log(f"wrote {idx_path}: {os.path.getsize(idx_path)} B, .br {os.path.getsize(idx_path+'.br')} B, .gz {os.path.getsize(idx_path+'.gz')} B")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--level", action="append", help="level id to build (repeatable; default all 10 released levels)")
    ap.add_argument("--refresh", action="store_true", help="refetch raw GeoJSON from StatCan and reprocess (ignore cache)")
    ap.add_argument("--manifest-only", action="store_true", help="rewrite index.json from existing level metadata/files without rebuilding")
    ap.add_argument("--no-compress", action="store_true", help="skip compression (not recommended)")
    args = ap.parse_args()
    all_cfgs = LEVELS
    if args.level:
        ids = args.level
        for cid in ids:
            if cid not in LEVEL_BY_ID:
                ap.error(f"unknown level {cid!r}; choose from {[l['id'] for l in all_cfgs]}")
        cfgs = [LEVEL_BY_ID[cid] for cid in ids]
    else:
        cfgs = all_cfgs
    # Load existing manifest metadata so partial rebuilds preserve other levels.
    idx_path = os.path.join(OUT_DIR, "index.json")
    existing = {}
    if os.path.exists(idx_path):
        try:
            old = json.load(open(idx_path))
            for lv in old.get("levels", []):
                existing[lv["id"]] = lv
        except Exception:  # noqa: BLE001
            existing = {}
    t0 = time.time()
    if args.manifest_only:
        for cfg in cfgs:
            if cfg["id"] not in existing:
                ap.error(f"--manifest-only: no existing metadata for level {cfg['id']}")
        levels_meta = [existing[l["id"]] for l in all_cfgs if l["id"] in existing]
        write_manifest(levels_meta)
        log(f"rewrote manifest only in {time.time()-t0:.1f}s")
        return
    for cfg in cfgs:
        if cfg.get("tiled"):
            meta = build_db_tiled(cfg, refresh=args.refresh, compress=not args.no_compress)
        else:
            meta = build_level(cfg, refresh=args.refresh, compress=not args.no_compress)
        existing[cfg["id"]] = meta
    levels_meta = [existing[l["id"]] for l in all_cfgs if l["id"] in existing]
    if levels_meta:
        write_manifest(levels_meta)
    log(f"done in {time.time()-t0:.1f}s")


if __name__ == "__main__":
    main()
