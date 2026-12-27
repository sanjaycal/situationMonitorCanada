#!/usr/bin/env python3
"""Prepare city-scale official government water polygons and river lines.

    uv run --with shapely --with numpy --with matplotlib \
        python3 backend/scripts/prepare_city_water.py --city toronto
    uv run --with shapely --with numpy --with matplotlib \
        python3 backend/scripts/prepare_city_water.py --all
    uv run --with shapely --with numpy --with matplotlib \
        python3 backend/scripts/prepare_city_water.py --city ottawa --refresh

WHY
---
The coarse national base map is far too imprecise at city zoom.  This script
derives accurate official hydrography for the eight live-transit city regions:

    toronto, vancouver, victoria, montreal, ottawa, calgary, edmonton, waterloo

SOURCES (official government open data, provincial hydrography)
-----------------------------------------------------------------------
All raw features are fetched per city bbox from official ArcGIS REST services
and cached as GeoJSON in $SMC_CITY_WATER_CACHE
(default /tmp/opencode/city-water-official-cache):

  * Ontario (toronto, waterloo, ottawa):
      Ontario Hydro Network (OHN) — Waterbody + Watercourse, Geospatial Ontario
      / Land Information Ontario (LIO_OPEN_DATA/LIO_Open01 MapServer layers 25
      and 26), OGL-Ontario.  Scale 1:10,000 in Southern Ontario.
  * Québec (montreal, and the Gatineau/Québec side of ottawa):
      GRHQ — Géobase du réseau hydrographique du Québec, MRNF + MELCCFP,
      GRHQ_WMS MapServer layers 23 (surfaces 1:125k-1) and 15 (linear 1:50k-1),
      CC-BY 4.0.  Ottawa merges OHN (Ontario) + GRHQ (Québec).
  * British Columbia (vancouver, victoria):
      BC Freshwater Atlas (lakes, rivers, manmade waterbodies, stream network,
      bays & channels) + TRIM Enhanced Base Map Ocean, GeoBC/DataBC
      (bcgw_pub_whse_basemapping MapServer layers 20, 17, 30, 34, 66, 63),
      OGL-British Columbia.  The TRIM ocean layer also covers US waters and
      some US land (e.g. San Juan Island); US land is removed with the US
      Census TIGERweb Washington State polygon (public domain) so US land is
      never painted as water.  US-side water inside Washington is clipped out
      (the city region is effectively limited to Canadian water; the coarse
      base/background shows outside Canada).
  * Alberta (calgary, edmonton):
      Alberta Base Features Hydrography — Base Waterbody Polygon (20K) and
      Stream (20K), base_water_feature_gcs_nad83 MapServer layers 69 and 104,
      OGL-Alberta.  Ditches are excluded from river lines.

Fetching uses returnIdsOnly + parallel POST OBJECTID chunks and verifies
unique IDs == feature count.  Sequential resultOffset paging is avoided
because some servers truncate responses by size without flagging it, which
duplicates/skips features.  Cached raw files are reused on reruns unless
--refresh is passed.

GEOMETRY PIPELINE
-----------------
  1. clip source water polygons to the city lon/lat bbox, project WGS84 ->
     origin-relative Elections Canada 2025 LCC map space, union, intersect
     the projected bbox outline, optionally subtract a land mask (BC US mask);
  2. drop tiny water bodies/holes, simplify with an area-adaptive tolerance
     (topology preserved), snap to the 0.1 m grid, orient outer CCW / holes CW,
     and encode rings as delta decimetres;
  3. rivers: merge source stream arcs per name (unnamed arcs merged as one
     class), drop stretches inside water polygons (2 m buffer), filter named
     >= 600 m / unnamed >= 1800 m, simplify, dedupe and fit the point budget;
  4. adapt the simplification tolerance / minimum areas (and river tolerance /
     point budget per source) so each city stays within the gzip / total point
     budgets.  See SCENARIOS, CITY_PARAMS.

OUTPUT (backend/data/derived/city_water/)
------------------------------------------
  <city>.json    {city, name, bbox, map_bbox, water, rivers, source, ...}
                 Default encoding "delta": every ring/polyline is a flat
                 integer array in decimetres (0.1 m):
                     [x0, y0, dx1, dy1, dx2, dy2, ...]
                 cumulative sum * 0.1 -> metres in origin-relative LCC space.
                 water : [{outer: <ring>, holes: [<ring>, ...]}]  (outer CCW,
                         holes CW; holes are islands / land inside water)
                 rivers: [<ring>, ...]  open polylines
  index.json     manifest (cities, bboxes, map_bbox, suggested zoom thresholds,
                 counts, sizes, per-city source/attribution/licence, encoding +
                 JS decode snippet).  Does NOT include WebGL
                 buffer metadata; run prepare_city_water_buffers.mjs afterwards.

QA PNGs are written to /tmp/opencode/govt-city-water/<city>_qa.png unless
--no-qa is passed.
"""

import argparse
import concurrent.futures as cf
import gzip
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict

import numpy as np
import shapely
from shapely.geometry import (
    LineString,
    LinearRing,
    MultiLineString,
    MultiPolygon,
    Polygon,
    box,
    shape,
)
from shapely.ops import linemerge, polygonize, unary_union
from shapely.strtree import STRtree

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.dirname(HERE)
OUT_DIR = os.environ.get("SMC_CITY_WATER_OUT") or os.path.join(BACKEND, "data", "derived", "city_water")
QA_DIR = os.environ.get("SMC_CITY_WATER_QA_DIR") or "/tmp/opencode/govt-city-water"
CACHE_DIR = os.environ.get("SMC_CITY_WATER_CACHE") or "/tmp/opencode/city-water-official-cache"
USER_AGENT = "SMC-city-water/2.0 (static map data prep; official government open data)"

# ---------------------------------------------------------------- city regions
CITIES = [
    {
        "id": "toronto",
        "name": "Toronto",
        "province": "ON",
        "bbox": (-79.98, 43.25, -78.80, 44.07),
        "region": "Greater Toronto / Lake Ontario west end (Humber to Oshawa, "
                  "Hamilton/Burlington shore, full Toronto Harbour + Islands)",
        "sources": ["ON"],
    },
    {
        "id": "vancouver",
        "name": "Vancouver",
        "province": "BC",
        "bbox": (-123.55, 48.90, -122.30, 49.55),
        "region": "Metro Vancouver / Salish Sea (Burrard Inlet, Indian Arm, "
                  "English Bay, False Creek, Fraser River, Boundary Bay)",
        "sources": ["BC"],
    },
    {
        "id": "victoria",
        "name": "Victoria",
        "province": "BC",
        "bbox": (-124.00, 48.15, -122.90, 48.78),
        "region": "Greater Victoria / Salish Sea (James Bay, Oak Bay, "
                  "Esquimalt Harbour, Gorge, Saanich Inlet, Juan de Fuca)",
        "sources": ["BC"],
    },
    {
        "id": "montreal",
        "name": "Montréal",
        "province": "QC",
        "bbox": (-74.25, 45.20, -73.15, 45.88),
        "region": "Greater Montréal (Island of Montréal, Île Jésus, "
                  "St. Lawrence River, Rivière des Prairies, Lac Saint-Louis)",
        "sources": ["QC"],
    },
    {
        "id": "ottawa",
        "name": "Ottawa",
        "province": "ON",
        "bbox": (-76.40, 45.02, -75.00, 45.74),
        "region": "National Capital Region (Ottawa River, Rideau River/Canal, "
                  "Gatineau River, Lac Deschênes)",
        "sources": ["ON", "QC"],
    },
    {
        "id": "calgary",
        "name": "Calgary",
        "province": "AB",
        "bbox": (-114.65, 50.68, -113.45, 51.36),
        "region": "Calgary region (Bow River, Elbow River, Glenmore Reservoir, "
                  "Fish Creek)",
        "sources": ["AB"],
    },
    {
        "id": "edmonton",
        "name": "Edmonton",
        "province": "AB",
        "bbox": (-114.10, 53.20, -112.85, 53.85),
        "region": "Edmonton region (North Saskatchewan River, Sturgeon River, "
                  "Big Lake, Cooking Lake)",
        "sources": ["AB"],
    },
    {
        "id": "waterloo",
        "name": "Kitchener–Waterloo",
        "province": "ON",
        "bbox": (-81.05, 43.10, -80.05, 43.74),
        "region": "Waterloo Region / Grand River (Kitchener, Waterloo, "
                  "Cambridge, Guelph, Grand/Conestogo/Speed rivers)",
        "sources": ["ON"],
    },
]
CITY_BY_ID = {c["id"]: c for c in CITIES}

# ---------------------------------------------------------------- source metadata
ON_SOURCE = {
    "name": "Ontario Hydro Network (OHN) — Waterbody + Watercourse (Land Information Ontario / Geospatial Ontario, Government of Ontario)",
    "access": "Ontario GeoHub / LIO Open Data ArcGIS REST (LIO_OPEN_DATA/LIO_Open01 MapServer layers 25 & 26), per-city bbox extract (returnIdsOnly + parallel POST chunks)",
    "url": "https://geohub.lio.gov.on.ca/datasets/mnrf::ontario-hydro-network-ohn-waterbody",
    "service_url": "https://ws.lioservices.lrc.gov.on.ca/arcgis2/rest/services/LIO_OPEN_DATA/LIO_Open01/MapServer",
    "attribution": "Contains information licensed under the Open Government Licence – Ontario. © King's Printer for Ontario.",
    "license": "Open Government Licence – Ontario",
    "license_url": "https://www.ontario.ca/page/open-government-licence-ontario",
}
QC_SOURCE = {
    "name": "Géobase du réseau hydrographique du Québec (GRHQ) — surfaces et réseau linéaire (Ministère des Ressources naturelles et des Forêts / Ministère de l'Environnement, de la Lutte contre les changements climatiques, de la Faune et des Parcs, Gouvernement du Québec)",
    "access": "Données Québec / GRHQ_WMS ArcGIS REST (layer 23 surfaces [125K–1], layer 15 permanent linear hydrography [50K–1]), per-city bbox extract (returnIdsOnly + parallel POST chunks)",
    "url": "https://www.donneesquebec.ca/recherche/dataset/grhq",
    "service_url": "https://servicescarto.mrnf.gouv.qc.ca/pes/rest/services/Territoire/GRHQ_WMS/MapServer",
    "attribution": "Source : Ministère des Ressources naturelles et des Forêts (MRNF) et Ministère de l'Environnement, de la Lutte contre les changements climatiques, de la Faune et des Parcs (MELCCFP), Gouvernement du Québec — Géobase du réseau hydrographique du Québec (GRHQ), CC-BY 4.0.",
    "license": "Creative Commons Attribution 4.0 International (CC-BY 4.0)",
    "license_url": "https://creativecommons.org/licenses/by/4.0/",
    "notes": "Per-city extracts: surfaces SUP_HA >= 0.5 ha, permanent linear hydrography. For the Québec (Gatineau) side of the Ottawa bbox, surfaces are filtered to SUP_HA >= 10 ha and pre-simplified ~10 m to fit the city gzip/point budget alongside OHN.",
}
BC_SOURCE = {
    "name": "BC Freshwater Atlas (lakes, rivers, manmade waterbodies, stream network, bays & channels) + TRIM Enhanced Base Map Ocean (GeoBC / DataBC, Government of British Columbia)",
    "access": "DataBC ArcGIS REST (whse/bcgw_pub_whse_basemapping MapServer layers 20, 17, 30, 34, 66, 63), per-city bbox extract (returnIdsOnly + parallel POST chunks); US land clipped with US Census TIGERweb Washington State polygon (public domain)",
    "url": "https://catalogue.data.gov.bc.ca/dataset/freshwater-atlas",
    "service_url": "https://delivery.maps.gov.bc.ca/arcgis/rest/services/whse/bcgw_pub_whse_basemapping/MapServer",
    "attribution": "Contains information licensed under the Open Government Licence – British Columbia.",
    "license": "Open Government Licence – British Columbia",
    "license_url": "https://www2.gov.bc.ca/gov/content/data/open-data/open-government-licence-bc",
    "notes": "TRIM EBM Ocean covers Canadian and US waters and omits some US land holes; US land is removed using the US Census TIGERweb Washington State polygon (public domain) and US water inside Washington is clipped out. BC inland layers cover British Columbia only; cross-border US water is therefore omitted (base/background shows outside Canada).",
}
AB_SOURCE = {
    "name": "Alberta Base Features Hydrography — Base Waterbody Polygon (20K) + Stream (20K) (Alberta Environment and Protected Areas, Government of Alberta)",
    "access": "Alberta ArcGIS REST (base/base_water_feature_gcs_nad83 MapServer layers 69 & 104), per-city bbox extract (returnIdsOnly + parallel POST chunks)",
    "url": "https://geospatial.alberta.ca/titan/rest/services/base/base_water_feature_gcs_nad83/MapServer",
    "service_url": "https://geospatial.alberta.ca/titan/rest/services/base/base_water_feature_gcs_nad83/MapServer",
    "attribution": "Contains information licensed under the Open Government Licence – Alberta.",
    "license": "Open Government Licence – Alberta",
    "license_url": "https://open.alberta.ca/licence",
}
SOURCE_BY_CODE = {"ON": ON_SOURCE, "QC": QC_SOURCE, "BC": BC_SOURCE, "AB": AB_SOURCE}

COORD_FORMAT = {
    "delta": "flat integer arrays in decimetres (0.1 m): [x0, y0, dx1, dy1, ...]; first pair absolute, later pairs are deltas from the previous point; metres = cumulative_sum(pairs) * 0.1",
    "abs": "absolute [x, y] floats in metres with 0.1 m precision",
}

# ---------------------------------------------------------------- projection
# Elections Canada 2025 LCC (GRS80, 2SP) + origin, identical to geo.blood
# and scripts/prepare_land.py.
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


def project_geom(geom):
    def f(coords):
        px, py = project_xy(coords[:, 0], coords[:, 1])
        return np.column_stack((px, py))

    return shapely.transform(geom, f)


# ---------------------------------------------------------------- small helpers

def polys_only(geom):
    if geom is None or geom.is_empty:
        return []
    t = geom.geom_type
    if t == "Polygon":
        return [geom]
    if t in ("MultiPolygon", "GeometryCollection"):
        out = []
        for g in geom.geoms:
            out.extend(polys_only(g))
        return out
    return []


def lines_only(geom):
    if geom is None or geom.is_empty:
        return []
    t = geom.geom_type
    if t in ("LineString", "LinearRing"):
        return [LineString(geom)]
    if t in ("MultiLineString", "GeometryCollection"):
        out = []
        for g in geom.geoms:
            out.extend(lines_only(g))
        return out
    return []


def merge_lines(lines):
    """Node + linemerge a list of lines; returns list of LineStrings."""
    if not lines:
        return []
    u = unary_union(lines)
    if u.geom_type == "MultiLineString":
        u = linemerge(u)
    return lines_only(u)


def fix_polygons(geom):
    """Return valid polygons from an arbitrary geometry."""
    out = []
    for p in polys_only(geom):
        if not p.is_valid:
            p = shapely.make_valid(p)
        out.extend(polys_only(p))
    return [p for p in out if p.area > 0]


def m_per_deg(lat):
    return 111320.0 * math.cos(math.radians(lat)), 110540.0


def log(*a):
    print(*a, flush=True)


# ---------------------------------------------------------------- official fetch helpers

def _http_post_json(url, params, timeout=240, tries=4, label=""):
    body = urllib.parse.urlencode(params).encode()
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, data=body, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
            d = json.loads(raw)
            if isinstance(d, dict) and d.get("error"):
                raise RuntimeError(str(d["error"])[:200])
            return d
        except Exception as exc:  # noqa: BLE001 - network retry
            last = exc
            time.sleep(2 + 3 * attempt)
    raise RuntimeError(f"request failed ({label or url}): {last}")


def _query_url(service_url, layer):
    return f"{service_url.rstrip('/')}/{layer}/query"


def _rest_count(service_url, layer, bbox, where, label=""):
    d = _http_post_json(_query_url(service_url, layer), {
        "geometry": ",".join(f"{v:.6f}" for v in bbox),
        "geometryType": "esriGeometryEnvelope", "inSR": "4326",
        "spatialRel": "esriSpatialRelIntersects",
        "where": where or "1=1", "returnCountOnly": "true", "f": "json",
    }, timeout=240, tries=5, label=f"{label} count")
    return int(d.get("count", 0))


def _rest_ids(service_url, layer, bbox, where, label=""):
    last = None
    for attempt in range(6):
        try:
            d = _http_post_json(_query_url(service_url, layer), {
                "geometry": ",".join(f"{v:.6f}" for v in bbox),
                "geometryType": "esriGeometryEnvelope", "inSR": "4326",
                "spatialRel": "esriSpatialRelIntersects",
                "where": where or "1=1", "returnIdsOnly": "true", "f": "json",
            }, timeout=180, tries=3, label=f"{label} ids")
            ids = d.get("objectIds") or []
            ids = sorted(set(int(i) for i in ids))
            if ids:
                return ids
            last = "empty id list"
        except Exception as exc:  # noqa: BLE001
            last = exc
        time.sleep(2 + 2 * attempt)
    raise RuntimeError(f"no ids for {label}: {last}")


def _feature_oid(ft):
    if ft.get("id") is not None:
        try:
            return int(ft["id"])
        except Exception:  # noqa: BLE001
            pass
    props = ft.get("properties") or {}
    return int(props.get("OBJECTID"))


def _rest_layer_fetch(service_url, layer, path, bbox, where, fields, chunk_size,
                      refresh=False, label="", workers=4):
    """Fetch one ArcGIS REST layer for a bbox, cached as GeoJSON.

    Uses returnIdsOnly + parallel POST OBJECTID chunks; verifies unique IDs ==
    count and never relies on resultOffset paging.
    """
    if os.path.exists(path) and os.path.getsize(path) > 100 and not refresh:
        with open(path) as f:
            fc = json.load(f)
        feats = fc.get("features", [])
        ids = {_feature_oid(ft) for ft in feats}
        log(f"  cached {label}: {len(feats)} features ({os.path.getsize(path)/1e6:.1f} MB)")
        return feats
    os.makedirs(os.path.dirname(path), exist_ok=True)
    count = _rest_count(service_url, layer, bbox, where, label=label)
    ids = _rest_ids(service_url, layer, bbox, where, label=label)
    if len(ids) != count:
        # one coordinated retry for a flaky count/ids response
        count = _rest_count(service_url, layer, bbox, where, label=label)
        ids = _rest_ids(service_url, layer, bbox, where, label=label)
    if len(ids) != count:
        raise RuntimeError(f"{label}: count={count} but returnIdsOnly={len(ids)}")
    t0 = time.time()

    def fetch_chunk(chunk):
        where_in = "OBJECTID IN (" + ",".join(str(int(i)) for i in chunk) + ")"
        d = _http_post_json(_query_url(service_url, layer), {
            "where": where_in, "outFields": fields, "outSR": "4326",
            "f": "geojson", "returnGeometry": "true",
        }, timeout=240, label=f"{label} chunk")
        return d.get("features", [])

    def fetch_recursive(chunk, depth=0):
        fs = fetch_chunk(chunk)
        got = set()
        for ft in fs:
            try:
                got.add(_feature_oid(ft))
            except Exception:  # noqa: BLE001
                pass
        missing = [i for i in chunk if int(i) not in got]
        if not missing:
            return fs
        if len(chunk) == 1:
            raise RuntimeError(f"{label}: could not fetch OBJECTID {chunk[0]}")
        mid = len(chunk) // 2
        return fetch_recursive(chunk[:mid], depth + 1) + fetch_recursive(chunk[mid:], depth + 1)

    chunks = [ids[i:i + chunk_size] for i in range(0, len(ids), chunk_size)]
    feats = []
    if chunks:
        with cf.ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(fetch_recursive, ch) for ch in chunks]
            for fut in cf.as_completed(futs):
                feats.extend(fut.result())
    by = {}
    for ft in feats:
        oid = _feature_oid(ft)
        if oid in by:
            raise RuntimeError(f"{label}: duplicate OBJECTID {oid}")
        by[oid] = ft
    if len(by) != len(ids) or len(by) != count:
        raise RuntimeError(f"{label}: fetched {len(by)} unique features, expected {count}")
    fc = {"type": "FeatureCollection", "features": [by[i] for i in ids]}
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(fc, f)
    os.replace(tmp, path)
    log(f"  fetched {label}: {len(by)} features ({os.path.getsize(path)/1e6:.1f} MB) in {time.time()-t0:.1f}s")
    return fc["features"]


def _cache_path(city_id, name):
    return os.path.join(CACHE_DIR, city_id, name)


# --- source-specific fetchers -------------------------------------------------

ON_SERVICE = "https://ws.lioservices.lrc.gov.on.ca/arcgis2/rest/services/LIO_OPEN_DATA/LIO_Open01/MapServer"
ON_WB_FIELDS = "OBJECTID,OGF_ID,WATERBODY_TYPE,OFFICIAL_NAME_LABEL,PERMANENCY,LOCATION_ACCURACY,SYSTEM_CALCULATED_AREA,GEOMETRY_UPDATE_DATETIME"
ON_WC_FIELDS = "OBJECTID,OGF_ID,WATERCOURSE_TYPE,OFFICIAL_NAME_LABEL,PERMANENCY,FLOW_CLASSIFICATION,LOCATION_ACCURACY,SYSTEM_CALCULATED_LENGTH"


def fetch_ohn(city_cfg, refresh=False):
    cid = city_cfg["id"]
    bbox = city_cfg["bbox"]
    wb = _rest_layer_fetch(
        ON_SERVICE, 25, _cache_path(cid, "ohn_waterbody.geojson"), bbox,
        "SYSTEM_CALCULATED_AREA >= 5000", ON_WB_FIELDS, 120, refresh,
        label=f"{cid} OHN Waterbody layer 25")
    wc = _rest_layer_fetch(
        ON_SERVICE, 26, _cache_path(cid, "ohn_watercourse.geojson"), bbox,
        "WATERCOURSE_TYPE='Stream'", ON_WC_FIELDS, 500, refresh,
        label=f"{cid} OHN Watercourse layer 26")
    return wb, wc


QC_SERVICE = "https://servicescarto.mrnf.gouv.qc.ca/pes/rest/services/Territoire/GRHQ_WMS/MapServer"
QC_SURF_FIELDS = "OBJECTID,UDH,TYPECE,PERENNITE,TOPONYME,SUP_HA,LARGE_MOYEN_CALCU,LONGU_MOYEN_CALCU,CODE_PRODU,DATE_MAJ"
QC_LIN_FIELDS = "OBJECTID,UDH,TYPECE,PERENNITE,TOPONYME,LONGUEUR_M,CODE_PRODU,DATE_MAJ"


def fetch_grhq(city_cfg, refresh=False):
    cid = city_cfg["id"]
    bbox = city_cfg["bbox"]
    surf = _rest_layer_fetch(
        QC_SERVICE, 23, _cache_path(cid, "grhq_surface.geojson"), bbox,
        "SUP_HA >= 0.5", QC_SURF_FIELDS, 100, refresh,
        label=f"{cid} GRHQ surfaces layer 23")
    lin = _rest_layer_fetch(
        QC_SERVICE, 15, _cache_path(cid, "grhq_linear.geojson"), bbox,
        "PERENNITE='P'", QC_LIN_FIELDS, 500, refresh,
        label=f"{cid} GRHQ linear layer 15")
    return surf, lin


BC_SERVICE = "https://delivery.maps.gov.bc.ca/arcgis/rest/services/whse/bcgw_pub_whse_basemapping/MapServer"
BC_LAYERS = [
    (20, "bc_lakes.geojson", "1=1", "OBJECTID,AREA_HA,WATERBODY_TYPE,GNIS_NAME_1", 100, "FWA Lakes"),
    (17, "bc_rivers.geojson", "1=1", "OBJECTID,AREA_HA,WATERBODY_TYPE,GNIS_NAME_1", 50, "FWA Rivers"),
    (30, "bc_manmade.geojson", "1=1", "OBJECTID,AREA_HA,WATERBODY_TYPE,GNIS_NAME_1", 50, "FWA Manmade Waterbodies"),
    (34, "bc_streams.geojson", "1=1", "OBJECTID,GNIS_NAME,LENGTH_METRE,FEATURE_SOURCE,EDGE_TYPE,STREAM_ORDER", 400, "FWA Stream Network"),
    (66, "bc_bays.geojson", "1=1", "OBJECTID,AREA_HA,GNIS_NAME,BAY_CHANNEL_TYPE", 5, "FWA Bays and Channels"),
    (63, "bc_ocean.geojson", "1=1", "OBJECTID,FCODE,FEATURE_TYPE", 1, "TRIM EBM Ocean"),
]
TIGER_STATE_URL = "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/0"


def fetch_bc(city_cfg, refresh=False):
    cid = city_cfg["id"]
    bbox = city_cfg["bbox"]
    out = {}
    for lid, fname, where, fields, chunk, label in BC_LAYERS:
        out[fname.split("_")[1].split(".")[0]] = _rest_layer_fetch(
            BC_SERVICE, lid, _cache_path(cid, fname), bbox, where, fields, chunk,
            refresh, label=f"{cid} BC {label} layer {lid}")
    # Shared US Census TIGERweb Washington State polygon used only to keep
    # TRIM EBM Ocean from painting US land (e.g. San Juan Island) as water.
    wa_path = os.path.join(CACHE_DIR, "_shared", "wa_state.geojson")
    if os.path.exists(wa_path) and os.path.getsize(wa_path) > 100 and not refresh:
        with open(wa_path) as f:
            out["wa_state"] = json.load(f).get("features", [])
        log("  cached _shared/wa_state.geojson")
    else:
        os.makedirs(os.path.dirname(wa_path), exist_ok=True)
        d = _http_post_json(TIGER_STATE_URL + "/query", {
            "where": "STATE='53'", "outFields": "STATE,NAME,BASENAME",
            "returnGeometry": "true", "outSR": "4326", "f": "geojson",
        }, timeout=120, label="TIGERweb WA state")
        feats = d.get("features", [])
        if len(feats) != 1:
            raise RuntimeError(f"TIGERweb WA state: expected 1 feature, got {len(feats)}")
        with open(wa_path, "w") as f:
            json.dump({"type": "FeatureCollection", "features": feats}, f)
        log(f"  fetched _shared/wa_state.geojson ({os.path.getsize(wa_path)/1e6:.2f} MB)")
        out["wa_state"] = feats
    return out


AB_SERVICE = "https://geospatial.alberta.ca/titan/rest/services/base/base_water_feature_gcs_nad83/MapServer"
AB_WB_FIELDS = "OBJECTID,FEATURE_TYPE,NAME,SBFLAG"
AB_ST_FIELDS = "OBJECTID,FEATURE_TYPE,NAME,SOURCE,PS_FLOW,FEATURE_CODE"


def fetch_ab(city_cfg, refresh=False):
    cid = city_cfg["id"]
    bbox = city_cfg["bbox"]
    wb = _rest_layer_fetch(
        AB_SERVICE, 69, _cache_path(cid, "ab_waterbody.geojson"), bbox,
        "1=1", AB_WB_FIELDS, 100, refresh,
        label=f"{cid} Alberta Base Waterbody Polygon (20K) layer 69")
    st = _rest_layer_fetch(
        AB_SERVICE, 104, _cache_path(cid, "ab_stream.geojson"), bbox,
        "1=1", AB_ST_FIELDS, 200, refresh,
        label=f"{cid} Alberta Stream (20K) layer 104")
    return wb, st


# --- load / normalize source geometries ---------------------------------------

def _features_to_polys(feats, pred=None, stats=None, key="geom"):
    out = []
    n_used = 0
    for ft in feats:
        props = ft.get("properties") or {}
        if pred is not None and not pred(props):
            continue
        try:
            geom = shape(ft["geometry"])
        except Exception:  # noqa: BLE001
            continue
        ps = fix_polygons(geom)
        if not ps:
            continue
        n_used += 1
        out.extend(ps)
    if stats is not None:
        stats[key] = n_used
    return out


def _features_to_ways(feats, name_key, pred=None, stats=None, key="ways"):
    ways = []
    n_used = 0
    for ft in feats:
        props = ft.get("properties") or {}
        if pred is not None and not pred(props):
            continue
        try:
            geom = shape(ft["geometry"])
        except Exception:  # noqa: BLE001
            continue
        lines = lines_only(geom)
        if not lines:
            continue
        name = (props.get(name_key) or "").strip()
        n_used += 1
        for ln in lines:
            ways.append((name, "Stream", ln))
    if stats is not None:
        stats[key] = n_used
    return ways


def _combine_source(city_cfg):
    codes = city_cfg["sources"]
    if len(codes) == 1:
        return dict(SOURCE_BY_CODE[codes[0]])
    comps = [dict(SOURCE_BY_CODE[c]) for c in codes]
    return {
        "name": " + ".join(c["name"] for c in comps),
        "access": " + ".join(c["access"] for c in comps),
        "url": comps[0]["url"],
        "urls": [c["url"] for c in comps],
        "service_url": comps[0]["service_url"],
        "service_urls": [c["service_url"] for c in comps],
        "attribution": " ".join(c["attribution"] for c in comps),
        "license": "; ".join(c["license"] for c in comps),
        "license_url": comps[0]["license_url"],
        "license_urls": [c["license_url"] for c in comps],
        "components": comps,
    }


def load_source(city_cfg, refresh=False, verbose=True):
    """Fetch (cached) official source data and return lonlat polygons/ways."""
    cid = city_cfg["id"]
    if verbose:
        log(f"== {cid} official source(s)={city_cfg['sources']} bbox={city_cfg['bbox']}")
    water, ways = [], []
    masks = []
    stats = {}
    if cid in ("toronto", "waterloo"):
        wb, wc = fetch_ohn(city_cfg, refresh=refresh)
        stats["raw_waterbody_features"] = len(wb)
        stats["raw_watercourse_features"] = len(wc)
        water += _features_to_polys(wb, stats=stats, key="waterbody_features_used")
        ways += _features_to_ways(wc, "OFFICIAL_NAME_LABEL", stats=stats, key="watercourse_features_used")
    elif cid == "ottawa":
        wb, wc = fetch_ohn(city_cfg, refresh=refresh)
        surf, lin = fetch_grhq(city_cfg, refresh=refresh)
        stats["raw_ohn_waterbody_features"] = len(wb)
        stats["raw_ohn_watercourse_features"] = len(wc)
        stats["raw_grhq_surface_features"] = len(surf)
        stats["raw_grhq_linear_features"] = len(lin)
        water += _features_to_polys(wb, stats=stats, key="ohn_waterbody_used")
        # Québec side of the Ottawa bbox has 3,401 GRHQ surfaces down to 0.5 ha
        # with very dense 1:20k vertices; keep >= 10 ha and pre-simplify ~10 m
        # in lon/lat before projection so merged OHN+GRHQ fits the 80k point /
        # 300 KB gzip budget without dropping core Ottawa River/Gatineau detail.
        grhq_polys = _features_to_polys(
            surf, pred=lambda p: (p.get("SUP_HA") or 0) >= 10.0,
            stats=stats, key="grhq_surface_used")
        pre_deg = 10.0 / 90000.0
        water += [p.simplify(pre_deg, preserve_topology=True) if not p.is_empty else p
                  for p in grhq_polys]
        stats["grhq_surface_min_sup_ha"] = 10.0
        stats["grhq_surface_presimplify_m"] = 10.0
        ways += _features_to_ways(wc, "OFFICIAL_NAME_LABEL", stats=stats, key="ohn_watercourse_used")
        ways += _features_to_ways(lin, "TOPONYME", stats=stats, key="grhq_linear_used")
    elif cid in ("vancouver", "victoria"):
        data = fetch_bc(city_cfg, refresh=refresh)
        stats["raw_bc_features"] = {k: len(v) for k, v in data.items() if k != "wa_state"}
        # FWA waterbody layers: drop tiny polygons (<0.4 ha) before projection.
        def fwa_pred(props):
            a = props.get("AREA_HA")
            return a is None or float(a) >= 0.4

        water += _features_to_polys(data["lakes"], pred=fwa_pred, stats=stats, key="bc_lakes_used")
        water += _features_to_polys(data["rivers"], pred=fwa_pred, stats=stats, key="bc_rivers_used")
        water += _features_to_polys(data["manmade"], pred=fwa_pred, stats=stats, key="bc_manmade_used")
        # FWA bays/channels: keep local bays/inlets/channels (<= 50,000 ha);
        # skip basin-scale overlapping polygons (Salish Sea, Strait of Georgia,
        # Juan de Fuca, Haro Strait) already covered by the ocean layer.
        def bay_pred(props):
            a = props.get("AREA_HA")
            return a is not None and 0 < float(a) <= 50000.0

        water += _features_to_polys(data["bays"], pred=bay_pred, stats=stats, key="bc_bays_used")
        water += _features_to_polys(data["ocean"], stats=stats, key="bc_ocean_used")

        # Streams: exclude ditches and skeleton lines running inside lakes/rivers
        # (the water polygon layer already represents those); keep the rest.
        def stream_pred(props):
            src = (props.get("FEATURE_SOURCE") or "").lower()
            if "ditch" in src or "skelet" in src or "areal stream" in src:
                return False
            return True

        ways += _features_to_ways(data["streams"], "GNIS_NAME", pred=stream_pred,
                                  stats=stats, key="bc_streams_used")
        # US Census TIGERweb Washington State polygon used to remove US land
        # (and clipped US water) from the TRIM ocean/bays union.
        for ft in data.get("wa_state", []):
            try:
                g = shape(ft["geometry"])
            except Exception:  # noqa: BLE001
                continue
            masks.extend(fix_polygons(g))
        stats["wa_state_mask_polygons"] = len(masks)
    elif cid in ("calgary", "edmonton"):
        wb, st = fetch_ab(city_cfg, refresh=refresh)
        stats["raw_ab_waterbody_features"] = len(wb)
        stats["raw_ab_stream_features"] = len(st)
        water += _features_to_polys(wb, stats=stats, key="ab_waterbody_used")

        def ab_stream_pred(props):
            return (props.get("FEATURE_TYPE") or "") != "DITCH"

        ways += _features_to_ways(st, "NAME", pred=ab_stream_pred,
                                  stats=stats, key="ab_stream_used")
    elif cid == "montreal":
        surf, lin = fetch_grhq(city_cfg, refresh=refresh)
        stats["raw_grhq_surface_features"] = len(surf)
        stats["raw_grhq_linear_features"] = len(lin)
        water += _features_to_polys(surf, stats=stats, key="grhq_surface_used")
        ways += _features_to_ways(lin, "TOPONYME", stats=stats, key="grhq_linear_used")
    else:
        raise ValueError(cid)
    source = _combine_source(city_cfg)
    if verbose:
        log(f"  normalized: {len(water)} water polygons, {len(ways)} river/stream ways, "
            f"{len(masks)} mask polygons; source stats={stats}")
    return {"water": water, "ways": ways, "masks": masks, "source": source, "stats": stats}


# ---------------------------------------------------------------- rivers

def build_rivers(city_cfg, ways, water_union_full, river_tol=12.0, point_budget=10000,
                 named_stream_min_len=600.0, unnamed_stream_min_len=1800.0,
                 min_part_len=80.0, verbose=True):
    """Return (list_of_LCC_Linestrings, info dict) from normalized ways."""
    x0, y0, x1, y1 = city_cfg["bbox"]
    clipbox = box(x0, y0, x1, y1)
    groups = defaultdict(list)
    n_raw = 0
    for name, cls, geom in ways:
        n_raw += 1
        if geom.is_empty or not geom.intersects(clipbox):
            continue
        inter = geom.intersection(clipbox)
        for part in lines_only(inter):
            if part.length > 0:
                groups[(cls, name)].append(part)
    merged = []
    for (cls, name), parts in groups.items():
        projected = [project_geom(p) for p in parts]
        for ln in merge_lines(projected):
            L = ln.length
            if name == "" and cls == "stream" and L < min_part_len:
                continue
            merged.append((cls, name, ln, L))
    # length prefilter (masking can only shorten chains)
    merged2 = []
    for cls, name, ln, L in merged:
        if name and L < named_stream_min_len:
            continue
        if not name and L < unnamed_stream_min_len:
            continue
        merged2.append((cls, name, ln, L))
    merged = merged2

    water_polys = [p for p in polys_only(water_union_full) if p.area >= 300.0]
    tree = STRtree(water_polys)
    w_arr = np.empty(len(water_polys), dtype=object)
    for i, p in enumerate(water_polys):
        w_arr[i] = p
    shapely.prepare(w_arr)
    buf_cache, mask_cache = {}, {}

    def buffered(i):
        b = buf_cache.get(i)
        if b is None:
            b = water_polys[i].buffer(2.0)
            buf_cache[i] = b
        return b

    out = []
    kept_len = defaultdict(float)
    for cls, name, ln, L in merged:
        probe = ln.buffer(2.5)
        cand = tuple(sorted(int(i) for i in tree.query(probe) if w_arr[int(i)].intersects(probe)))
        if cand:
            mask = mask_cache.get(cand)
            if mask is None:
                mask = buffered(cand[0]) if len(cand) == 1 else unary_union([buffered(i) for i in cand])
                mask_cache[cand] = mask
            diff = ln.difference(mask)
        else:
            diff = ln
        parts = [p for p in lines_only(diff) if p.length >= min_part_len]
        if not parts:
            continue
        for p in parts:
            plen = p.length
            if name:
                if plen < named_stream_min_len:
                    continue
            elif plen < unnamed_stream_min_len:
                continue
            s = p.simplify(river_tol, preserve_topology=False)
            if s.is_empty or s.length < 30.0:
                continue
            prio = 1 if name else 2
            out.append((prio, -plen, cls, name, s))
            kept_len[cls] += plen

    out.sort(key=lambda t: (t[0], t[1]))
    selected, pts, dropped = [], 0, 0
    names_kept = defaultdict(float)
    for prio, neglen, cls, name, ln in out:
        n = len(ln.coords)
        if pts + n > point_budget:
            dropped += 1
            continue
        selected.append(ln)
        pts += n
        if name:
            names_kept[name] += ln.length
    info = {
        "river_raw_ways": n_raw,
        "river_groups": len(groups),
        "river_chains_candidate": len(merged),
        "river_lines": len(selected),
        "river_points": int(pts),
        "river_candidates_dropped_budget": dropped,
        "river_km_kept": {k: round(v / 1000.0, 1) for k, v in sorted(kept_len.items())},
        "river_tol_m": river_tol,
        "river_point_budget": point_budget,
        "named_stream_min_len_m": named_stream_min_len,
        "unnamed_stream_min_len_m": unnamed_stream_min_len,
        "river_named_kept_top": ", ".join(
            f"{k} ({v/1000:.1f} km)" for k, v in sorted(names_kept.items(), key=lambda kv: -kv[1])[:20]
        ),
    }
    if verbose:
        log(f"  rivers: {info}")
    return selected, info


# ---------------------------------------------------------------- quantise / encode

def quantise_ring(coords, precision=0.1):
    """Round an open ring (no repeated last point) to `precision`; dedupe."""
    arr = np.asarray(coords, dtype=np.float64)
    if len(arr) > 1 and np.allclose(arr[0], arr[-1], atol=1e-9, rtol=0):
        arr = arr[:-1]
    q = np.round(arr / precision).astype(np.int64)
    keep = np.ones(len(q), dtype=bool)
    if len(q) > 1:
        keep[1:] = np.any(q[1:] != q[:-1], axis=1)
    q = q[keep]
    if len(q) > 1 and np.all(q[0] == q[-1]):
        q = q[:-1]
    if len(q) < 3:
        return None
    out = (q.astype(np.float64) * precision).tolist()
    cleaned = []
    for p in out:
        if len(cleaned) >= 1 and cleaned[-1] == p:
            continue
        if len(cleaned) >= 2 and cleaned[-2] == p:
            cleaned.pop()
            continue
        cleaned.append(p)
    if len(cleaned) < 3:
        return None
    return cleaned


def quantise_line(coords, precision=0.1):
    arr = np.asarray(coords, dtype=np.float64)
    if len(arr) < 2:
        return None
    q = np.round(arr / precision).astype(np.int64)
    keep = np.ones(len(q), dtype=bool)
    keep[1:] = np.any(q[1:] != q[:-1], axis=1)
    q = q[keep]
    if len(q) < 2:
        return None
    out = (q.astype(np.float64) * precision).tolist()
    cleaned = []
    for p in out:
        if cleaned and cleaned[-1] == p:
            continue
        if len(cleaned) >= 2 and cleaned[-2] == p:
            cleaned.pop()
            continue
        cleaned.append(p)
    if len(cleaned) < 2:
        return None
    return cleaned


def encode_water(multipoly, min_outer_area, min_hole_area, precision=0.1):
    """Filter tiny components, orient rings, quantise; returns (list, stats)."""
    water = []
    n_pts = 0
    n_holes = 0
    n_dropped_small = 0
    n_dropped_holes = 0
    for p in sorted(polys_only(multipoly), key=lambda g: -g.area):
        if p.area < min_outer_area:
            n_dropped_small += 1
            continue
        p = shapely.geometry.polygon.orient(p, sign=1.0)  # exterior CCW, holes CW
        outer = quantise_ring(list(p.exterior.coords), precision)
        if outer is None:
            n_dropped_small += 1
            continue
        holes = []
        for h in p.interiors:
            hp = Polygon(h)
            if hp.area < min_hole_area:
                n_dropped_holes += 1
                continue
            qh = quantise_ring(list(h.coords), precision)
            if qh is None:
                n_dropped_holes += 1
                continue
            holes.append(qh)
            n_holes += 1
        water.append({"outer": outer, "holes": holes})
        n_pts += len(outer) + sum(len(h) for h in holes)
    stats = {
        "water_polygons": len(water),
        "water_holes": n_holes,
        "water_points": n_pts,
        "water_dropped_small_polys": n_dropped_small,
        "water_dropped_small_holes": n_dropped_holes,
    }
    return water, stats


def encode_rivers(lines, precision=0.1):
    rivers = []
    n_pts = 0
    for ln in lines:
        q = quantise_line(list(ln.coords), precision)
        if q is None or len(q) < 2:
            continue
        rivers.append(q)
        n_pts += len(q)
    return rivers, {"river_lines": len(rivers), "river_points": n_pts}


def flat_delta_ring(ring, precision=0.1):
    """Absolute [[x,y],...] metres (already 0.1 m quantised) -> flat delta ints."""
    q = np.round(np.asarray(ring, dtype=np.float64) / precision).astype(np.int64)
    out = np.empty(q.size, dtype=np.int64)
    out[0] = q[0, 0]
    out[1] = q[0, 1]
    if len(q) > 1:
        d = q[1:] - q[:-1]
        out[2::2] = d[:, 0]
        out[3::2] = d[:, 1]
    return out.tolist()


def encode_water_output(water_abs, encoding):
    if encoding == "abs":
        return water_abs
    return [
        {"outer": flat_delta_ring(w["outer"]), "holes": [flat_delta_ring(h) for h in w["holes"]]}
        for w in water_abs
    ]


def encode_rivers_output(rivers_abs, encoding):
    if encoding == "abs":
        return rivers_abs
    return [flat_delta_ring(ln) for ln in rivers_abs]


def decode_ring_out(r, encoding):
    """Encoded ring/polyline -> list of [x, y] metres (for QA and checks)."""
    if encoding == "abs":
        return [[float(x), float(y)] for x, y in r]
    arr = np.asarray(r, dtype=np.int64).reshape(-1, 2)
    cs = np.cumsum(arr, axis=0) * 0.1
    return cs.tolist()


def decode_water(doc):
    enc = doc.get("encoding", "abs")
    return [
        {"outer": decode_ring_out(w["outer"], enc), "holes": [decode_ring_out(h, enc) for h in w["holes"]]}
        for w in doc["water"]
    ]


def decode_rivers(doc):
    enc = doc.get("encoding", "abs")
    return [decode_ring_out(r, enc) for r in doc["rivers"]]


# ---------------------------------------------------------------- per-city config

SCENARIOS = [
    # (base_tol_m, min_outer_area_m2, min_hole_area_m2)
    (3.0, 5000.0, 1200.0),
    (3.5, 5000.0, 1200.0),
    (4.0, 5000.0, 1200.0),
    (4.0, 8000.0, 1800.0),
    (4.0, 12000.0, 2500.0),
    (4.0, 18000.0, 3000.0),
    (4.5, 18000.0, 3000.0),
    (5.0, 18000.0, 3500.0),
    (5.0, 25000.0, 4500.0),
    (6.0, 30000.0, 5000.0),
    (8.0, 35000.0, 6000.0),
    (8.0, 50000.0, 8000.0),
    (8.0, 75000.0, 10000.0),
    (8.0, 100000.0, 12000.0),
    (10.0, 100000.0, 12000.0),
    (10.0, 150000.0, 15000.0),
]

# Per-city river tuning (see report): river_tol_m, river_point_budget.
CITY_PARAMS = {
    "toronto": {"river_tol": 12.0, "river_budget": 10000},
    "waterloo": {"river_tol": 12.0, "river_budget": 10000},
    "ottawa": {"river_tol": 12.0, "river_budget": 7500},
    "vancouver": {"river_tol": 12.0, "river_budget": 12000},
    "victoria": {"river_tol": 12.0, "river_budget": 10000},
    "calgary": {"river_tol": 8.0, "river_budget": 8000},
    "edmonton": {"river_tol": 8.0, "river_budget": 8000},
    "montreal": {"river_tol": 12.0, "river_budget": 8000},
}


def water_tolerance_for_area(area_m2, base_tol):
    """Adaptive tolerance: big water bodies keep the base tolerance, tiny ponds
    are simplified a little more (still sub-pixel at city zoom)."""
    if area_m2 >= 2_000_000.0:
        return base_tol
    if area_m2 >= 200_000.0:
        return base_tol + 0.5
    if area_m2 >= 40_000.0:
        return base_tol + 1.0
    return base_tol + 1.5


def water_simplify_rule(base_tol, river_tol):
    return (
        "per-polygon Douglas-Peucker (shapely preserve_topology): "
        f"{base_tol} m for water bodies >=2 km², {base_tol + 0.5} m for 0.2-2 km², "
        f"{base_tol + 1.0} m for 0.04-0.2 km², {base_tol + 1.5} m for <0.04 km²; "
        f"river lines {river_tol} m"
    )


def adaptive_simplify_water(water_union_full, base_tol, min_outer):
    """Simplify each water component on its own (components are disjoint after
    the union) with an area-dependent tolerance; topology preserved per polygon."""
    out = []
    for p in polys_only(water_union_full):
        if p.area < min_outer:
            continue
        tol = water_tolerance_for_area(p.area, base_tol)
        s = p.simplify(tol, preserve_topology=True)
        if s.is_empty:
            continue
        if not s.is_valid:
            s = shapely.make_valid(s)
        out.extend(q for q in polys_only(s) if q.area > 0)
    if not out:
        return MultiPolygon()
    if len(out) == 1:
        return out[0]
    return unary_union(out)


# ---------------------------------------------------------------- per-city build

def build_city(city_cfg, gzip_target=300_000, total_point_cap=80000,
               encoding="delta", refresh=False, qa=True, verbose=True):
    cid = city_cfg["id"]
    t_start = time.time()
    x0, y0, x1, y1 = city_cfg["bbox"]
    clip_ll = box(x0, y0, x1, y1)
    # Projected outline of the lon/lat bbox (dense edges -> accurate map_bbox).
    ring_ll = []
    n_edge = 24
    for i in range(n_edge):
        ring_ll.append((x0 + (x1 - x0) * i / n_edge, y0))
    for i in range(n_edge):
        ring_ll.append((x1, y0 + (y1 - y0) * i / n_edge))
    for i in range(n_edge):
        ring_ll.append((x1 - (x1 - x0) * i / n_edge, y1))
    for i in range(n_edge):
        ring_ll.append((x0, y1 - (y1 - y0) * i / n_edge))
    ring_ll.append(ring_ll[0])
    px, py = project_xy([p[0] for p in ring_ll], [p[1] for p in ring_ll])
    map_bbox = [round(float(px.min()), 1), round(float(py.min()), 1),
                round(float(px.max()), 1), round(float(py.max()), 1)]
    clip_poly_m = Polygon(list(zip(px.tolist(), py.tolist())))

    # ---- fetch / load official source geometries (lon/lat)
    src_data = load_source(city_cfg, refresh=refresh, verbose=verbose)
    stats = dict(src_data["stats"])

    # ---- water polygons in lon/lat -> clip, project, union, mask
    lat_mid = (y0 + y1) / 2.0
    mlon, mlat = m_per_deg(lat_mid)
    deg2_to_m2 = mlon * mlat
    prefilter_m2 = 300.0
    water_ll = []
    for p in src_data["water"]:
        if p.is_empty or not p.intersects(clip_ll):
            continue
        if p.area * deg2_to_m2 < prefilter_m2:
            continue
        ig = p.intersection(clip_ll)
        for q in polys_only(ig):
            if q.is_empty:
                continue
            if q.area * deg2_to_m2 >= prefilter_m2:
                water_ll.append(q)
    proj_polys = []
    for q in water_ll:
        pq = project_geom(q)
        if not pq.is_valid:
            pq = shapely.make_valid(pq)
        proj_polys.extend(p for p in polys_only(pq) if p.area > 0)
    water_union_full = unary_union(proj_polys)
    water_union_full = water_union_full.intersection(clip_poly_m)

    # optional land/water clip mask (BC: US Census TIGERweb Washington State)
    if src_data["masks"]:
        mask_proj = []
        for m in src_data["masks"]:
            if m.is_empty or not m.intersects(clip_ll):
                continue
            mc = m.intersection(clip_ll)
            for mp in polys_only(mc):
                pm = project_geom(mp)
                if not pm.is_valid:
                    pm = shapely.make_valid(pm)
                mask_proj.extend(p for p in polys_only(pm) if p.area > 0)
        if mask_proj:
            mask_union = unary_union(mask_proj).intersection(clip_poly_m)
            water_union_full = water_union_full.difference(mask_union)
            stats["mask_removed_km2"] = round(mask_union.area / 1e6, 2)
    stats["water_union_polygons"] = len(polys_only(water_union_full))
    stats["water_union_area_km2"] = round(water_union_full.area / 1e6, 2)
    if verbose:
        log(f"  projected water: {stats['water_union_polygons']} polygons, "
            f"{stats['water_union_area_km2']} km2")

    # ---- rivers
    params = CITY_PARAMS.get(cid, {"river_tol": 10.0, "river_budget": 10000})
    river_lines, r_info = build_rivers(
        city_cfg, src_data["ways"], water_union_full,
        river_tol=params["river_tol"], point_budget=params["river_budget"],
        verbose=verbose)
    rivers_enc, r_enc = encode_rivers(river_lines)
    rivers_out = encode_rivers_output(rivers_enc, encoding)
    r_points = r_enc["river_points"]

    # ---- choose water scenario within gzip budget
    chosen = None
    for tol, min_outer, min_hole in SCENARIOS:
        s = adaptive_simplify_water(water_union_full, tol, min_outer)
        if s.is_empty:
            continue
        s = shapely.set_precision(s, 0.1)
        water_enc, w_enc = encode_water(s, min_outer, min_hole)
        water_out = encode_water_output(water_enc, encoding)
        doc_probe = {"water": water_out, "rivers": rivers_out}
        raw_probe = json.dumps(doc_probe, separators=(",", ":")).encode()
        gz_probe = len(gzip.compress(raw_probe, 9))
        pts = w_enc["water_points"] + r_points
        if verbose:
            log(f"  scenario base_tol={tol} (max {tol + 1.5}) min_outer={min_outer:.0f} "
                f"min_hole={min_hole:.0f}: polys={w_enc['water_polygons']} "
                f"holes={w_enc['water_holes']} pts={pts} (water {w_enc['water_points']}, "
                f"rivers {r_points}) raw={len(raw_probe)/1000:.0f}KB gz={gz_probe/1000:.0f}KB")
        chosen = (tol, min_outer, min_hole, water_out, w_enc, gz_probe)
        if gz_probe <= gzip_target and pts <= total_point_cap:
            break
    if chosen is None:
        raise RuntimeError(f"no water polygons built for {cid}")
    tol, min_outer, min_hole, water_out, w_enc, _gz = chosen
    max_tol = tol + 1.5

    fetched_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    width = map_bbox[2] - map_bbox[0]
    height = map_bbox[3] - map_bbox[1]
    min_dim = min(width, height)
    suggested_zoom_m = int(math.floor(min_dim * 0.9 / 1000.0) * 1000)
    fade_from_m = int(math.ceil(min_dim * 1.45 / 1000.0) * 1000)
    source = src_data["source"]

    doc = {
        "city": cid,
        "name": city_cfg["name"],
        "province": city_cfg["province"],
        "region": city_cfg["region"],
        "bbox": [x0, y0, x1, y1],
        "map_bbox": map_bbox,
        "crs": "origin-relative Elections Canada 2025 LCC (GRS80 2SP, lat0=63.390675, lon0=-91.86666666666666, lat1=49, lat2=77; FE=6200000, FN=3000000; origin=6338679,3370939)",
        "units": "metres (after decoding; see encoding/coord_scale_m)",
        "encoding": encoding,
        "coord_scale_m": 0.1,
        "coord_format": COORD_FORMAT[encoding],
        "precision_m": 0.1,
        "simplify_m": tol,
        "simplify_max_m": max_tol,
        "simplify_rule": water_simplify_rule(tol, r_info["river_tol_m"]),
        "river_tol_m": r_info["river_tol_m"],
        "min_water_area_m2": min_outer,
        "min_island_area_m2": min_hole,
        "ring_winding": "outer CCW, holes CW (after decoding; even-odd safe)",
        "water": water_out,
        "rivers": rivers_out,
        "source": source,
        "fetched_at": fetched_at,
        "generated_at": fetched_at,
    }
    raw = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    gz = len(gzip.compress(raw, 9))
    os.makedirs(OUT_DIR, exist_ok=True)
    out_path = os.path.join(OUT_DIR, f"{cid}.json")
    tmp = out_path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, out_path)

    total_polys = w_enc["water_polygons"]
    total_holes = w_enc["water_holes"]
    total_pts = w_enc["water_points"] + r_enc["river_points"]
    qa_png = os.path.join(QA_DIR, f"{cid}_qa.png")
    meta = {
        "id": cid,
        "name": city_cfg["name"],
        "province": city_cfg["province"],
        "region": city_cfg["region"],
        "file": f"{cid}.json",
        "bbox": [x0, y0, x1, y1],
        "map_bbox": map_bbox,
        "map_size_m": [round(width), round(height)],
        "suggested_zoom_m": suggested_zoom_m,
        "fade_from_m": fade_from_m,
        "zoom_note": "viewport width in map metres (same unit as transit metro_m/street_m): draw opaque when viewport width <= suggested_zoom_m, optionally fade in from fade_from_m",
        "encoding": encoding,
        "coord_scale_m": 0.1,
        "precision_m": 0.1,
        "simplify_m": tol,
        "simplify_max_m": max_tol,
        "simplify_rule": water_simplify_rule(tol, r_info["river_tol_m"]),
        "river_tol_m": r_info["river_tol_m"],
        "min_water_area_m2": min_outer,
        "min_island_area_m2": min_hole,
        "counts": {
            "water_polygons": total_polys,
            "water_holes": total_holes,
            "water_rings": total_polys + total_holes,
            "water_points": w_enc["water_points"],
            "river_lines": r_enc["river_lines"],
            "river_points": r_enc["river_points"],
            "total_points": total_pts,
        },
        "bytes": len(raw),
        "gzip_bytes": gz,
        "source": source,
        "fetched_at": fetched_at,
        "process": {
            **stats,
            **r_info,
            "water_dropped_small_polys": w_enc["water_dropped_small_polys"],
            "water_dropped_small_holes": w_enc["water_dropped_small_holes"],
        },
    }
    if verbose:
        log(f"  -> {out_path}: {len(raw)} B raw, {gz} B gz; "
            f"{total_polys} water polys, {total_holes} holes/islands, "
            f"{r_enc['river_lines']} river lines, {total_pts} pts, "
            f"tol={tol} m, zoom<={suggested_zoom_m} m; {time.time()-t_start:.1f}s")
    if qa:
        os.makedirs(QA_DIR, exist_ok=True)
        render_qa_png(doc, qa_png)
        meta["qa_png"] = qa_png
        if verbose:
            log(f"  QA {qa_png}")
    return doc, meta


# ---------------------------------------------------------------- QA render

def render_qa_png(doc, path, title=None, bbox_m=None):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.path import Path as MplPath
    from matplotlib.patches import PathPatch, Rectangle

    fig, ax = plt.subplots(figsize=(11, 9.5), dpi=110)
    ax.set_facecolor("#f4f1e8")
    fig.patch.set_facecolor("#ffffff")
    water_dec = decode_water(doc)
    rivers_dec = decode_rivers(doc)
    verts = []
    codes = []
    for poly in water_dec:
        for ring in [poly["outer"]] + poly["holes"]:
            arr = np.asarray(ring, dtype=float)
            if len(arr) < 3:
                continue
            pts = np.vstack([arr, arr[:1]])
            verts.append(pts)
            codes.append([MplPath.MOVETO] + [MplPath.LINETO] * (len(pts) - 2) + [MplPath.CLOSEPOLY])
    if verts:
        path_all = MplPath(np.vstack(verts), np.concatenate(codes))
        ax.add_patch(PathPatch(path_all, facecolor="#9fd0f0", edgecolor="#1f5f8f",
                               linewidth=0.45, zorder=2))
    for ln in rivers_dec:
        arr = np.asarray(ln, dtype=float)
        ax.plot(arr[:, 0], arr[:, 1], color="#2f7fc1", linewidth=0.55, alpha=0.9, zorder=3,
                solid_capstyle="round")
    mb = doc["map_bbox"]
    ax.add_patch(Rectangle((mb[0], mb[1]), mb[2] - mb[0], mb[3] - mb[1], fill=False,
                           edgecolor="#444444", linewidth=0.8, linestyle="--", zorder=4))
    if bbox_m is not None:
        ax.set_xlim(bbox_m[0][0], bbox_m[0][1])
        ax.set_ylim(bbox_m[1][0], bbox_m[1][1])
    else:
        ax.set_xlim(mb[0], mb[2])
        ax.set_ylim(mb[1], mb[3])
    ax.set_aspect("equal", adjustable="box")
    ax.set_xlabel("LCC map x (m, origin-relative)")
    ax.set_ylabel("LCC map y (m, origin-relative)")
    t = title or (
        f"{doc['name']} city water — official source — {len(doc['water'])} water polygons, "
        f"{sum(len(p['holes']) for p in doc['water'])} islands/holes, "
        f"{len(doc['rivers'])} river lines — simplify {doc['simplify_m']} m"
    )
    ax.set_title(t, fontsize=11)
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


# ---------------------------------------------------------------- manifest

def official_index_source():
    return {
        "name": "Official provincial government hydrography: Ontario Hydro Network (OHN), BC Freshwater Atlas + TRIM EBM Ocean, Alberta Base Features Hydrography, Géobase du réseau hydrographique du Québec (GRHQ)",
        "access": "Official open-data ArcGIS REST services, per-city bbox extracts cached under /tmp/opencode/city-water-official-cache",
        "attribution": "Contains information licensed under the Open Government Licence – Ontario; Contains information licensed under the Open Government Licence – British Columbia; Contains information licensed under the Open Government Licence – Alberta; Source : MRNF et MELCCFP, Gouvernement du Québec — GRHQ, CC-BY 4.0.",
        "license": "Open Government Licence – Ontario; Open Government Licence – British Columbia; Open Government Licence – Alberta; Creative Commons Attribution 4.0 International (CC-BY 4.0, Québec)",
        "license_urls": [
            "https://www.ontario.ca/page/open-government-licence-ontario",
            "https://www2.gov.bc.ca/gov/content/data/open-data/open-government-licence-bc",
            "https://open.alberta.ca/licence",
            "https://creativecommons.org/licenses/by/4.0/",
        ],
        "per_city_note": "See each city's `source` object for the exact source, service URL, attribution and licence.",
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--city", action="append", help="city id (repeatable); default all 8")
    ap.add_argument("--all", action="store_true", help="build all 8 cities")
    ap.add_argument("--refresh", action="store_true", help="refetch raw source layers (ignore cache)")
    ap.add_argument("--no-qa", action="store_true", help="skip QA PNG rendering")
    ap.add_argument("--gzip-target-kb", type=int, default=300,
                    help="gzip target in decimal KB (default 300; Toronto prototype 245.6 KB)")
    ap.add_argument("--encoding", choices=["delta", "abs"], default="delta",
                    help="coordinate encoding: delta = flat 0.1 m decimetre deltas (default, compact); abs = absolute 0.1 m metre floats")
    args = ap.parse_args()

    if args.all:
        ids = [c["id"] for c in CITIES]
    elif args.city:
        ids = args.city
    else:
        ids = [c["id"] for c in CITIES]
    for cid in ids:
        if cid not in CITY_BY_ID:
            ap.error(f"unknown city {cid!r}; choose from {list(CITY_BY_ID)}")

    os.makedirs(OUT_DIR, exist_ok=True)
    manifest_path = os.path.join(OUT_DIR, "index.json")
    existing = {}
    if os.path.exists(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                old = json.load(f)
            for c in old.get("cities", []):
                existing[c["id"]] = c
        except Exception:  # noqa: BLE001
            existing = {}

    t0 = time.time()
    for cid in ids:
        doc, meta = build_city(
            CITY_BY_ID[cid],
            gzip_target=args.gzip_target_kb * 1000,
            encoding=args.encoding,
            refresh=args.refresh,
            qa=not args.no_qa,
        )
        existing[cid] = meta

    cities_meta = [existing[c["id"]] for c in CITIES if c["id"] in existing]
    manifest = {
        "layer": "city_water",
        "description": "City-scale official government water polygons (with islands as holes) and river lines for the live-transit city regions, in origin-relative Elections Canada 2025 LCC map space. Sourced from official provincial open-data hydrography (OHN, BC FWA+TRIM EBM Ocean, Alberta Base Hydrography, Québec GRHQ).",
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "geometry": {
            "crs": "origin-relative Elections Canada 2025 LCC map space (same as land_fill.bin, transit, elections; see CONTRACT.md)",
            "units": "metres after decoding (0.1 m precision)",
            "precision_m": 0.1,
            "encoding": args.encoding,
            "coord_format": COORD_FORMAT[args.encoding],
            "water_format": "array of {outer:<enc ring>, holes:[<enc ring>,...]}; outer CCW, holes CW; closed rings without repeated closing point",
            "rivers_format": "array of <enc ring>; open polylines",
            "decode_js": ("function decodeRing(r){const o=new Array(r.length>>>1);let x=0,y=0;for(let i=0,j=0;i<r.length;i+=2,j++){x+=r[i];y+=r[i+1];o[j]=[x*0.1,y*0.1];}return o;}"
                          if args.encoding == "delta" else "coordinates are already [x, y] metres"),
            "bbox": "[lon_min, lat_min, lon_max, lat_max] WGS84 city clip region",
            "map_bbox": "[min_x, min_y, max_x, max_y] origin-relative LCC metres covering the projected lon/lat bbox",
            "clip": "water polygons and river lines are clipped to the lon/lat bbox (projected outline); official Canadian data only (US-side water/land omitted or clipped; see per-city source notes)",
            "map_bbox_note": "the projected lon/lat bbox is a rotated rectangle in LCC; map_bbox is its axis-aligned envelope",
        },
        "source": official_index_source(),
        "sources_considered": [
            "Ontario Hydro Network (OHN) Waterbody + Watercourse — official Ontario, OGL-Ontario; used for Toronto, Ottawa (ON side), Waterloo",
            "BC Freshwater Atlas + TRIM EBM Ocean — official British Columbia, OGL-BC; used for Vancouver, Victoria; US land clipped with US Census TIGERweb WA state (public domain)",
            "Alberta Base Features Hydrography (Base Waterbody Polygon 20K + Stream 20K) — official Alberta, OGL-Alberta; used for Calgary, Edmonton",
            "Géobase du réseau hydrographique du Québec (GRHQ) surfaces + linear — official Québec, CC-BY 4.0; used for Montréal and the Québec (Gatineau) side of Ottawa",
            "NRCan Canadian Hydrospatial Network (CHN) — no coverage over these cities at fetch time",
            "NRCan National Hydro Network (NHN) per-work-unit GML — 1:50k, 2019–2020 archives, ~4–9 work units / 100–200 MB per city; fallback not used",
            "NRCan CanVec+ 1:50k — province archives 0.36–3.1 GB / NTS archives ~79 MB all themes; fallback not used",
        ],
        "integration_notes": [
            "Decode each ring/polyline: flat decimetre integers [x0,y0,dx1,dy1,...]; cumulative-sum the pairs and multiply by 0.1 to get LCC map-space metres (see geometry.decode_js).",
            "Water rings are already wound outer CCW / holes CW; holes are islands (land) inside a water polygon — fill with even-odd or nonzero, or triangulate with bridges.",
            "Draw water polygons opaque over the coarse land fill and river lines above land, below roads/labels; hide/fade the coarse base lake/coast strokes (coastline.bin, lake_shores.bin) and coarse rivers.bin at these zooms to avoid double shorelines.",
            "Official provincial data stops at the Canada–US border: US-side water (e.g. US Lake Ontario, Whatcom/San Juan) is omitted, and BC ocean US land is masked; Ottawa includes both Ontario OHN and Québec GRHQ for the Gatineau side.",
            "Attribution is per-city and per-source: see each city's `source` object.",
            "suggested_zoom_m / fade_from_m are viewport widths in map metres (same units as transit metro_m / street_m): opaque when viewport width <= suggested_zoom_m, optionally fade in from fade_from_m.",
            "Compressed .br/.gz siblings and WebGL buffers are produced separately by prepare_city_water_buffers.mjs / compress_assets.mjs; this script only writes <city>.json and index.json (without buffer metadata).",
        ],
        "cities": cities_meta,
    }
    tmp = manifest_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, manifest_path)
    log(f"wrote {manifest_path} ({len(cities_meta)} cities) in {time.time()-t0:.1f}s")


if __name__ == "__main__":
    main()
