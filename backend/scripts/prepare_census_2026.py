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

Default levels: pr, car, er, fed, cd, ccs, csd, ada (8 layers).  DA was
evaluated (see omitted_levels in index.json) and is omitted from the default
set: it needs ~2.9 MB border br (634k pts) for reliable urban pick coverage,
or 2.27 MB br (484k pts) at 400 m tolerance which still leaves shared-boundary
pick gaps in dense cities; DB (508k features) is far beyond budget.  Pass
--include-da to build DA anyway for experiments, or --manifest-only to rewrite
index.json from existing level files/metadata.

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
import json
import math
import os
import re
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
        "raw": "da.geojson", "tolerance_m": 800.0,
        "min_polygon_area_km2": 0.5, "min_hole_area_km2": 0.5,
        "description": "Dissemination areas (no names; large level)",
    },
]
LEVEL_BY_ID = {l["id"]: l for l in LEVELS}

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
        with urllib.request.urlopen(req, timeout=300) as r:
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


def simplify_features(prepared, tol):
    """Simplify kept polygons per feature; return rings per feature + stats."""
    out = []
    stats = {"rings": 0, "points": 0, "fallback_features": 0}

    def rings_for_poly(poly):
        rings = []
        if poly.is_empty:
            return rings
        s = poly.simplify(tol, preserve_topology=True) if tol > 0 else poly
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

    for f in prepared:
        rings = []
        for poly in f["polys"]:
            rings.extend(rings_for_poly(poly))
        if not rings:
            # fallback: unsimplified projected largest polygon
            stats["fallback_features"] += 1
            for poly in f["polys"]:
                rings.extend(rings_for_poly(poly))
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
    features_rings, sstats = simplify_features(prepared, float(cfg["tolerance_m"]))
    if any(not r for r in features_rings):
        raise RuntimeError(f"{cid}: some feature has no rings")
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


def write_manifest(levels_meta, include_da=False):
    omitted = [
        {
            "id": "db",
            "name": "Dissemination blocks",
            "count_service": 508248,
            "reason": "508,248 features (service count): far beyond the modest point / compressed-size budgets; not included.",
        }
    ]
    if not include_da:
        omitted.insert(0, {
            "id": "da",
            "name": "Dissemination areas",
            "count_service": 59604,
            "reason": ("Evaluated and omitted from the default 8-level set (official service count 59,604; not 59,606). "
                       "At 800-1,000 m simplification border br is ~1.6-1.7 MB (347k pts) but urban pick gaps appear "
                       "(Toronto/Winnipeg/St. John's miss); 400 m tolerance gives ~2.27 MB br and 483,653 pts yet still "
                       "misses urban probes; ~250 m tolerance needs ~2.9 MB br and 634k pts, exceeding the <=2.5 MB "
                       "budget. Not practical within budget; DB (508,248 features) also omitted."),
        })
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
            "features_format": "{level, features:[{uid,dguid,name,name_fr,type?,province?,land_area_m2}]}; province is 2-letter abbreviation; land_area_m2 is integer m2 (StatCan LANDAREA km2 * 1e6)",
            "simplification": "per-feature Douglas-Peucker in map metres (shapely preserve_topology) after dropping outer polygons and holes below per-level km2 thresholds; each feature keeps at least its largest polygon; borders and pick use identical simplified rings (float32 map coords)",
        },
        "levels": levels_meta,
        "omitted_levels": omitted,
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
    ap.add_argument("--level", action="append", help="level id to build (repeatable; default the 8 standard levels)")
    ap.add_argument("--refresh", action="store_true", help="refetch raw GeoJSON from StatCan (ignore cache)")
    ap.add_argument("--include-da", action="store_true", help="also build DA (optional; evaluated as impractical for reliable pick within 2.5 MB br)")
    ap.add_argument("--manifest-only", action="store_true", help="rewrite index.json from existing level metadata/files without rebuilding")
    ap.add_argument("--no-compress", action="store_true", help="skip compress_files.mjs (not recommended)")
    args = ap.parse_args()
    include_da = bool(args.include_da)
    all_cfgs = [l for l in LEVELS if include_da or l["id"] != "da"]
    if args.level:
        ids = args.level
        for cid in ids:
            if cid not in LEVEL_BY_ID:
                ap.error(f"unknown level {cid!r}; choose from {[l['id'] for l in all_cfgs]}")
        if "da" in ids and not include_da:
            ap.error("--level da requires --include-da")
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
        levels_meta = [existing[l["id"]] for l in all_cfgs if l["id"] in existing and (include_da or l["id"] != "da")]
        write_manifest(levels_meta, include_da=include_da)
        log(f"rewrote manifest only in {time.time()-t0:.1f}s")
        return
    for cfg in cfgs:
        meta = build_level(cfg, refresh=args.refresh, compress=not args.no_compress)
        existing[cfg["id"]] = meta
    levels_meta = [existing[l["id"]] for l in all_cfgs if l["id"] in existing]
    if levels_meta:
        write_manifest(levels_meta, include_da=include_da)
    log(f"done in {time.time()-t0:.1f}s")


if __name__ == "__main__":
    main()
