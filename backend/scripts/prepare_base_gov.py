#!/usr/bin/env python3
"""Prepare the official Government of Canada base-map layers (land fill,
solid land fill, ocean coastline, lake shores, provincial/territorial borders).

    uv run --with shapely --with pyproj --with pyshp --with numpy \
        python3 backend/scripts/prepare_base_gov.py [--out-dir DIR]

Replaces the former coarse 1:10m base inputs with Natural Resources Canada's
Atlas of Canada National Scale Data 1:1,000,000 - 2013-2017 (released May
2017, Open Government Licence - Canada; Government of Canada, Natural
Resources Canada, Canada Centre for Mapping and Earth Observation):
  https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520
  https://ftp.geogratis.gc.ca/pub/nrcan_rncan/vector/framework_cadre/Atlas_of_Canada_1M/
This is the highest-detail official nationwide vector dataset practical for
the base map: CanVec+/NHN 1:50k hydro archives are multi-GB per province
(2.6 GB ON / 3.5 GB BC / 6.0 GB QC) and NHN has no practical nationwide
land/coast extract, while Atlas 1:1M is ~10x more detailed than the old 1:10m
base and consistent coast to coast.

Base-map generalisation (still far denser than the old 1:10m layers):
  - land: Atlas Landmass, COUNTRY=Canada (5,070 polygons incl. Arctic and
    coastal islands; lakes included as land), simplified 600 m in map space;
  - lakes: Atlas Waterbodies with the official SELECTION='sparse' and
    SHAPE_Area >= 50 km^2 (1,188 whole-lake/wide-river features; 996 polygons
    clipped to Canada), inland islands from the official sparse Islands
    selection cut back out (353 holes), simplified 600 m;
  - coastline: exterior rings of the solid Canada polygon (includes the
    international boundary line, as the previous base did);
  - lake shores: lake/wide-river boundaries inside Canada (mainland + islands);
  - province borders: Atlas BoundaryLines TYPE='Provincial or Territorial',
    simplified 250 m (internal/territorial boundary lines only).

Inputs (downloaded + cached under $SMC_SOURCE_CACHE or /tmp/opencode/gov-base-cache):
  AC_1M_BoundaryPolygons.shp.zip  -> AC_1M_Landmass (Canada landmasses; lakes
                                     included as land, ocean/Hudson Bay excluded)
  AC_1M_Waterbodies.shp.zip       -> lakes / reservoirs / wide rivers polygons
  AC_1M_Islands.shp.zip           -> inland islands (cut back out of lakes)
  AC_1M_BoundaryLines.shp.zip     -> Provincial or Territorial boundary lines
  Source CRS: NAD83 Canada Atlas Lambert (pyproj from the .prj; reprojected to
  WGS84 lon/lat then into the app's origin-relative Elections Canada 2025 LCC
  map space with the exact constants in backend/geo.blood / prepare_land.py).

Outputs (data/derived/, same SMCG kinds/colours/format as before):
  land_fill.bin        kind 7  land triangles, major lakes cut out (islands
                              inside lakes kept as land)
  land_fill_solid.bin  kind 7  solid Canada (lakes as land)
  coastline.bin        kind 8  outer ocean coastline + international boundary
                              (exterior rings of the solid Canada polygon)
  lake_shores.bin      kind 8  major lake / wide-river shores clipped to Canada
  province_borders.bin kind 9  internal provincial/territorial boundary lines

The script does not touch rivers.bin / roads.bin / election layers / city water.
"""

import argparse
import glob
import math
import os
import shutil
import struct
import sys
import tempfile
import time
import urllib.request
import zipfile

import numpy as np
import shapely
from pyproj import CRS, Transformer
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.ops import unary_union

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT_DIR = os.path.join(ROOT, "data", "derived")
CACHE_DIR = os.environ.get("SMC_SOURCE_CACHE") or "/tmp/opencode/gov-base-cache"
AC1M_DIR = os.path.join(CACHE_DIR, "ac1m")

AC1M_URLS = [
    "https://ftp.geogratis.gc.ca/pub/nrcan_rncan/vector/framework_cadre/Atlas_of_Canada_1M/",
    "https://ftp.maps.canada.ca/pub/nrcan_rncan/vector/framework_cadre/Atlas_of_Canada_1M/",
]
AC1M_ZIPS = {
    # zip: members to extract (English layers only)
    "AC_1M_BoundaryPolygons.shp.zip": [
        "AC_1M_Landmass_shp/AC_1M_Landmass.shp",
        "AC_1M_Landmass_shp/AC_1M_Landmass.shx",
        "AC_1M_Landmass_shp/AC_1M_Landmass.dbf",
        "AC_1M_Landmass_shp/AC_1M_Landmass.prj",
        "AC_1M_BoundaryPolygons_shp/AC_1M_BoundaryPolygons.shp",
        "AC_1M_BoundaryPolygons_shp/AC_1M_BoundaryPolygons.shx",
        "AC_1M_BoundaryPolygons_shp/AC_1M_BoundaryPolygons.dbf",
        "AC_1M_BoundaryPolygons_shp/AC_1M_BoundaryPolygons.prj",
    ],
    "AC_1M_Waterbodies.shp.zip": [
        "AC_1M_Waterbodies_shp/AC_1M_Waterbodies.shp",
        "AC_1M_Waterbodies_shp/AC_1M_Waterbodies.shx",
        "AC_1M_Waterbodies_shp/AC_1M_Waterbodies.dbf",
        "AC_1M_Waterbodies_shp/AC_1M_Waterbodies.prj",
    ],
    "AC_1M_Islands.shp.zip": [
        "AC_1M_Islands_shp/AC_1M_Islands.shp",
        "AC_1M_Islands_shp/AC_1M_Islands.shx",
        "AC_1M_Islands_shp/AC_1M_Islands.dbf",
        "AC_1M_Islands_shp/AC_1M_Islands.prj",
    ],
    "AC_1M_BoundaryLines.shp.zip": [
        "AC_1M_BoundaryLines_shp/AC_1M_BoundaryLines.shp",
        "AC_1M_BoundaryLines_shp/AC_1M_BoundaryLines.shx",
        "AC_1M_BoundaryLines_shp/AC_1M_BoundaryLines.dbf",
        "AC_1M_BoundaryLines_shp/AC_1M_BoundaryLines.prj",
    ],
}
SRC_LANDMASS = os.path.join(AC1M_DIR, "AC_1M_Landmass_shp", "AC_1M_Landmass.shp")
SRC_WATER = os.path.join(AC1M_DIR, "AC_1M_Waterbodies_shp", "AC_1M_Waterbodies.shp")
SRC_ISLANDS = os.path.join(AC1M_DIR, "AC_1M_Islands_shp", "AC_1M_Islands.shp")
SRC_BLINES = os.path.join(AC1M_DIR, "AC_1M_BoundaryLines_shp", "AC_1M_BoundaryLines.shp")
SRC_PRJ = os.path.join(AC1M_DIR, "AC_1M_Landmass_shp", "AC_1M_Landmass.prj")

# Colours (keep in sync with CONTRACT.md / prepare_land.py)
LAND_FILL = (232, 228, 216)       # #e8e4d8
LAND_BORDER = (111, 124, 118)     # #6f7c76
PROVINCE_BORDER = (195, 190, 175)  # #c3beaf

# Default simplification tolerances (map metres) and feature thresholds.
# Atlas 1:1M vertex spacing is ~1 km (1 mm on paper), so 500-600 m removes
# digitising noise without visible loss at the zooms the base map is shown,
# while keeping ~2.5x more vertices/triangles than the former coarse base
# 1:10m base at the same tolerance.
SOLID_SIMPLIFY_M = 600.0
LAND_SIMPLIFY_M = 600.0
LAKE_SIMPLIFY_M = 600.0
BORDER_SIMPLIFY_M = 250.0
MIN_LAKE_AREA_KM2 = 50.0       # Atlas "sparse" waterbodies >= 50 km^2
MIN_ISLAND_AREA_KM2 = 5.0      # inland islands cut out of lakes (only for island-selection=area/sparse_or_area)
ISLAND_SELECTION = "sparse"    # official Atlas 1M sparse island selection (364 islands incl. Manitoulin, Ile de Montreal)
MIN_POLY_AREA_M2 = 500.0       # drop numerical slivers after lake difference

# Elections Canada 2025 LCC projection + shared map-space origin (geo.blood).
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
_F = _M1 / (_N * _T1 ** _N)
_RHO0 = A * _F * _T0 ** _N


def project_xy(x, y):
    """Vectorised lon/lat degrees -> origin-relative LCC map space."""
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    phi = np.radians(y)
    lam = np.radians(x)
    rho = A * _F * np.power(_t(phi), _N)
    theta = _N * (lam - LON0)
    px = FE + rho * np.sin(theta)
    py = FN + _RHO0 - rho * np.cos(theta)
    return px - ORIGIN_X, py - ORIGIN_Y


# ---------------------------------------------------------------- source fetch

def _download_resume(url, path, tries=6):
    """Download a (large) zip to path, resuming partial transfers."""
    want = None
    try:
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "situation-monitor-canada/0.1"})
        with urllib.request.urlopen(req, timeout=60) as res:
            want = int(res.headers.get("Content-Length") or 0) or None
    except Exception:  # noqa: BLE001
        pass
    for attempt in range(tries):
        have = os.path.getsize(path) if os.path.exists(path) else 0
        if want and have >= want:
            return True
        headers = {"User-Agent": "situation-monitor-canada/0.1"}
        if have:
            headers["Range"] = f"bytes={have}-"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=120) as res:
                mode = "ab" if have and getattr(res, "status", 200) == 206 else "wb"
                with open(path, mode) as fh:
                    while True:
                        chunk = res.read(1 << 20)
                        if not chunk:
                            break
                        fh.write(chunk)
        except Exception as exc:  # noqa: BLE001
            print(f"  download retry {attempt + 1}: {exc}", flush=True)
            time.sleep(2 + attempt)
            continue
        have = os.path.getsize(path) if os.path.exists(path) else 0
        if want and have >= want:
            return True
    have = os.path.getsize(path) if os.path.exists(path) else 0
    return bool(want and have >= want)


def ensure_ac1m(verbose=True):
    """Download + extract the required Atlas of Canada 1:1M layers."""
    os.makedirs(AC1M_DIR, exist_ok=True)
    need = {}
    for zname, members in AC1M_ZIPS.items():
        missing = [m for m in members if not os.path.exists(os.path.join(AC1M_DIR, m))]
        if missing:
            need[zname] = missing
    for zname, missing in need.items():
        zpath = os.path.join(AC1M_DIR, zname)
        ok = os.path.exists(zpath) and os.path.getsize(zpath) > 100000
        if not ok:
            for base in AC1M_URLS:
                url = base + zname
                if verbose:
                    print(f"downloading {url} ...", flush=True)
                if _download_resume(url, zpath):
                    ok = True
                    break
                if os.path.exists(zpath):
                    os.remove(zpath)
            if not ok:
                raise RuntimeError(f"could not download {zname} from {AC1M_URLS}")
        try:
            with zipfile.ZipFile(zpath) as zf:
                names = set(zf.namelist())
                for m in AC1M_ZIPS[zname]:
                    member = next((n for n in names if n == m or n.lower() == m.lower()), None)
                    if member is None:
                        print(f"  warning: {m} missing from {zname}")
                        continue
                    out = os.path.join(AC1M_DIR, m)
                    os.makedirs(os.path.dirname(out), exist_ok=True)
                    if not os.path.exists(out):
                        with zf.open(member) as src, open(out, "wb") as dst:
                            shutil.copyfileobj(src, dst)
        except zipfile.BadZipFile as exc:
            os.remove(zpath)
            raise RuntimeError(f"corrupt zip {zname}: {exc}") from exc
    for path in (SRC_LANDMASS, SRC_WATER, SRC_ISLANDS, SRC_BLINES, SRC_PRJ):
        if not os.path.exists(path):
            raise RuntimeError(f"missing Atlas 1M source file {path}")


def _src_to_ll_transformer():
    with open(SRC_PRJ, "r", encoding="utf-8") as fh:
        crs = CRS.from_wkt(fh.read())
    return Transformer.from_crs(crs, CRS.from_epsg(4326), always_xy=True)


def to_lcc(geom, to_ll):
    """Reproject a source-CRS geometry (Atlas Lambert) into the app LCC space."""
    if geom is None or geom.is_empty:
        return geom

    def f(coords):
        lon, lat = to_ll.transform(coords[:, 0], coords[:, 1])
        px, py = project_xy(lon, lat)
        return np.column_stack((px, py))

    return shapely.transform(geom, f)


# ---------------------------------------------------------------- shapefile read

def _assemble_polygon(sr, shapefile_mod):
    """Build a (Multi)Polygon from a pyshp shape record, honouring holes.

    Shapefile rings are clockwise for outer rings (negative signed area) and
    counter-clockwise for holes (positive signed area). In practice almost all
    Atlas 1M polygon features are single-ring; a handful of waterbodies have
    island holes.
    """
    parts = list(sr.parts) + [len(sr.points)]
    outers = []
    holes = []
    for k in range(len(parts) - 1):
        pts = sr.points[parts[k]:parts[k + 1]]
        if len(pts) < 4:
            continue
        if pts[0] == pts[-1]:
            pts = pts[:-1]
        if len(pts) < 3:
            continue
        a = 0.0
        for i in range(len(pts)):
            x0, y0 = pts[i]
            x1, y1 = pts[(i + 1) % len(pts)]
            a += x0 * y1 - x1 * y0
        if a <= 0:
            outers.append(pts)
        else:
            holes.append(pts)
    if not outers:
        if holes:
            outers, holes = holes, []
        else:
            return None
    if len(outers) == 1 and not holes:
        try:
            return Polygon(outers[0])
        except Exception:  # noqa: BLE001
            return None
    polys = []
    for outer in outers:
        hs = [h for h in holes if Polygon(outer).contains(Polygon(h).representative_point())]
        try:
            polys.append(Polygon(outer, hs))
        except Exception:  # noqa: BLE001
            try:
                polys.append(shapely.make_valid(Polygon(outer, hs)))
            except Exception:  # noqa: BLE001
                pass
    if not polys:
        return None
    g = polys[0] if len(polys) == 1 else MultiPolygon(polys)
    if not g.is_valid:
        g = shapely.make_valid(g)
    return g


def _polygons_of(geom):
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return list(geom.geoms)
    out = []
    for g in getattr(geom, "geoms", []):
        out.extend(_polygons_of(g))
    return out


def _lines_of(geom):
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, LineString):
        return [geom]
    out = []
    for g in getattr(geom, "geoms", []):
        if g.geom_type == "LineString":
            out.append(g)
        elif hasattr(g, "geoms"):
            out.extend(_lines_of(g))
    return out


def _clean_polys(geom):
    if geom is None or geom.is_empty:
        return []
    if not geom.is_valid:
        geom = shapely.make_valid(geom)
    return [p for p in _polygons_of(geom) if p.area > 0]


def clean_geom(geom):
    """make_valid + keep only polygonal parts."""
    if geom is None or geom.is_empty:
        return Polygon()
    if not geom.is_valid:
        geom = shapely.make_valid(geom)
    ps = _polygons_of(geom)
    if not ps:
        return Polygon()
    return ps[0] if len(ps) == 1 else MultiPolygon(ps)


def simplify_polys(geom, tol, min_area_m2=MIN_POLY_AREA_M2):
    """Simplify each polygon component independently (topology preserved per
    polygon, holes kept inside). Much faster than one giant MultiPolygon
    simplify on 6k polygons + 1k lake holes; components are disjoint.
    Numerical slivers smaller than min_area_m2 are dropped."""
    out = []
    for p in _polygons_of(geom):
        s = p.simplify(tol, preserve_topology=True)
        if s.is_empty:
            continue
        if not s.is_valid:
            s = shapely.make_valid(s)
        out.extend(q for q in _polygons_of(s) if q.area > min_area_m2)
    return out


def clean_lines(geom):
    """make_valid + keep only line parts as a LineString / MultiLineString."""
    if geom is None or geom.is_empty:
        return None
    if not geom.is_valid:
        geom = shapely.make_valid(geom)
    lines = [ln for ln in _lines_of(geom) if ln.length > 0]
    if not lines:
        return None
    return lines[0] if len(lines) == 1 else shapely.MultiLineString(lines)


def read_landmass_source(shapefile_mod):
    """Canada landmass polygons in the source CRS (Landmass, COUNTRY=Canada)."""
    r = shapefile_mod.Reader(SRC_LANDMASS, encoding="utf-8", encodingErrors="replace")
    flds = [f[0] for f in r.fields[1:]]
    polys = []
    for sr, rec in zip(r.iterShapes(), r.iterRecords()):
        d = dict(zip(flds, rec))
        if d.get("COUNTRY") != "Canada":
            continue
        if sr.shapeType == 0:
            continue
        g = _assemble_polygon(sr, shapefile_mod)
        if g is not None and not g.is_empty:
            polys.extend(_clean_polys(g))
    return polys


def read_waterbody_source(shapefile_mod, min_area_km2, verbose=True):
    """Selected Atlas waterbodies (official 'sparse' selection, area floor)."""
    r = shapefile_mod.Reader(SRC_WATER, encoding="utf-8", encodingErrors="replace")
    flds = [f[0] for f in r.fields[1:]]
    polys = []
    n_sparse = n_kept = 0
    min_m2 = min_area_km2 * 1e6
    for sr, rec in zip(r.iterShapes(), r.iterRecords()):
        d = dict(zip(flds, rec))
        if d.get("SELECTION") != "sparse":
            continue
        n_sparse += 1
        if float(d.get("SHAPE_Area") or 0.0) < min_m2:
            continue
        if sr.shapeType == 0:
            continue
        g = _assemble_polygon(sr, shapefile_mod)
        if g is not None and not g.is_empty:
            polys.extend(_clean_polys(g))
            n_kept += 1
    if verbose:
        print(f"waterbodies: {n_kept} kept (sparse {n_sparse}, min area {min_area_km2:g} km2)", flush=True)
    return polys


def read_inland_islands_source(shapefile_mod, min_area_km2, selection, verbose=True):
    """Inland islands (used to keep islands as land when subtracting lakes)."""
    r = shapefile_mod.Reader(SRC_ISLANDS, encoding="utf-8", encodingErrors="replace")
    flds = [f[0] for f in r.fields[1:]]
    polys = []
    min_m2 = min_area_km2 * 1e6 if min_area_km2 > 0 else float("inf")
    for sr, rec in zip(r.iterShapes(), r.iterRecords()):
        d = dict(zip(flds, rec))
        if d.get("TYPE") != "Inland":
            continue
        area = float(d.get("SHAPE_Area") or 0.0)
        if selection == "sparse":
            if d.get("SELECTION") != "sparse":
                continue
        elif selection == "area":
            if area < min_m2:
                continue
        else:  # sparse_or_area
            if d.get("SELECTION") != "sparse" and area < min_m2:
                continue
        if sr.shapeType == 0:
            continue
        g = _assemble_polygon(sr, shapefile_mod)
        if g is not None and not g.is_empty:
            polys.extend(_clean_polys(g))
    if verbose:
        print(f"inland islands: {len(polys)} kept ({selection}, min area {min_area_km2:g} km2)", flush=True)
    return polys


def read_province_lines_source(shapefile_mod):
    """Provincial / Territorial boundary lines in the source CRS."""
    r = shapefile_mod.Reader(SRC_BLINES, encoding="utf-8", encodingErrors="replace")
    flds = [f[0] for f in r.fields[1:]]
    lines = []
    for sr, rec in zip(r.iterShapes(), r.iterRecords()):
        d = dict(zip(flds, rec))
        if d.get("TYPE") != "Provincial or Territorial":
            continue
        parts = list(sr.parts) + [len(sr.points)]
        for k in range(len(parts) - 1):
            pts = sr.points[parts[k]:parts[k + 1]]
            if len(pts) >= 2:
                ln = LineString(pts)
                if not ln.is_valid:
                    ln = shapely.make_valid(ln)
                lines.extend(_lines_of(ln))
    return lines


def load_canada_solid_wgs84(verbose=False):
    """Union of the Atlas 1M Canada landmass polygons in WGS84 lon/lat.

    Used by prepare_land.py to clip the NRCan rivers and StatCan NRN roads
    (replacing the former coarse base Canada polygon).
    """
    import shapefile  # pyshp

    ensure_ac1m(verbose=verbose)
    to_ll = _src_to_ll_transformer()
    polys_src = read_landmass_source(shapefile)
    solid_src = clean_geom(unary_union(polys_src))

    def f(coords):
        lon, lat = to_ll.transform(coords[:, 0], coords[:, 1])
        return np.column_stack((lon, lat))

    return clean_geom(shapely.transform(solid_src, f))


# ---------------------------------------------------------------- SMCG writers

class Geom:
    """SMCG line writer: 16-byte header + 12-byte vertices (f32 x,y + u8 rgba)."""

    def __init__(self, kind):
        self.kind = kind
        self.verts = []

    def vertex(self, x, y, rgb, alpha=255):
        self.verts.append((float(x), float(y), rgb[0], rgb[1], rgb[2], alpha))

    def finish(self):
        header = struct.pack("<4sBBHII", b"SMCG", 1, self.kind, 0, len(self.verts), 0)
        body = bytearray(len(self.verts) * 12)
        off = 0
        for x, y, r, g, b, a in self.verts:
            struct.pack_into("<ffBBBB", body, off, x, y, r, g, b, a)
            off += 12
        return header + bytes(body)


def ring_open_coords(ring):
    pts = list(ring.coords)
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts = pts[:-1]
    return pts


def emit_ring(g, ring, rgb, alpha=255):
    pts = ring_open_coords(ring)
    if len(pts) < 2:
        return 0
    segs = 0
    for i in range(len(pts)):
        x0, y0 = pts[i][0], pts[i][1]
        x1, y1 = pts[(i + 1) % len(pts)][0], pts[(i + 1) % len(pts)][1]
        if x0 == x1 and y0 == y1:
            continue
        g.vertex(x0, y0, rgb, alpha)
        g.vertex(x1, y1, rgb, alpha)
        segs += 1
    return segs


def emit_line_segments(g, geom, rgb, alpha=255):
    segs = 0
    for line in _lines_of(geom):
        pts = list(line.coords)
        for i in range(len(pts) - 1):
            x0, y0 = pts[i][0], pts[i][1]
            x1, y1 = pts[i + 1][0], pts[i + 1][1]
            if x0 == x1 and y0 == y1:
                continue
            g.vertex(x0, y0, rgb, alpha)
            g.vertex(x1, y1, rgb, alpha)
            segs += 1
    return segs


def build_fill_rings(polys, min_ring_pts=3):
    rings_json = []
    for p in polys:
        rings = []
        for ring in [p.exterior, *p.interiors]:
            pts = ring_open_coords(ring)
            if len(pts) < min_ring_pts:
                continue
            flat = []
            for x, y in pts:
                flat.append(round(float(x), 2))
                flat.append(round(float(y), 2))
            rings.append(flat)
        if rings:
            rings_json.append(rings)
    return {"polygons": rings_json}


def write_fill(rings_json, filename, out_dir):
    """Triangulate via scripts/land_fill.mjs (earcut) into out_dir/filename."""
    path = os.path.join(out_dir, filename)
    tmp_dir = out_dir if out_dir != OUT_DIR else OUT_DIR
    os.makedirs(tmp_dir, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, dir=tmp_dir, encoding="utf-8") as tmp:
        json_dump_compact(rings_json, tmp)
        tmp_path = tmp.name
    try:
        import subprocess

        subprocess.run(
            ["node", os.path.join(HERE, "land_fill.mjs"), tmp_path, path],
            check=True,
        )
    finally:
        os.unlink(tmp_path)
    return os.path.getsize(path)


def json_dump_compact(obj, fh):
    import json

    json.dump(obj, fh, separators=(",", ":"))


# ---------------------------------------------------------------- build

def build_base(
    out_dir=OUT_DIR,
    solid_tol=SOLID_SIMPLIFY_M,
    land_tol=LAND_SIMPLIFY_M,
    lake_tol=LAKE_SIMPLIFY_M,
    border_tol=BORDER_SIMPLIFY_M,
    min_lake_km2=MIN_LAKE_AREA_KM2,
    min_island_km2=MIN_ISLAND_AREA_KM2,
    island_selection=ISLAND_SELECTION,
    skip_fill=False,
    verbose=True,
):
    import shapefile  # pyshp

    t0 = time.time()
    ensure_ac1m(verbose=verbose)
    os.makedirs(out_dir, exist_ok=True)
    to_ll = _src_to_ll_transformer()

    def log(msg):
        if verbose:
            print(f"[{time.time() - t0:6.1f}s] {msg}", flush=True)

    # ---- 1. source polygons (source CRS, metres)
    log("reading Atlas 1M landmass ...")
    land_polys = read_landmass_source(shapefile)
    solid_src = clean_geom(unary_union(land_polys))
    log(f"solid Canada: {len(_polygons_of(solid_src))} polygons, {shapely.get_num_coordinates(solid_src)} coords, area {solid_src.area / 1e6:.0f} km2")

    log("reading Atlas 1M waterbodies ...")
    wb_polys = read_waterbody_source(shapefile, min_lake_km2, verbose=verbose)
    water_src = clean_geom(unary_union(wb_polys))
    log(f"waterbodies union: {len(_polygons_of(water_src))} polygons, {shapely.get_num_coordinates(water_src)} coords")

    log("reading Atlas 1M inland islands ...")
    isl_polys = read_inland_islands_source(shapefile, min_island_km2, island_selection, verbose=verbose)
    islands_src = clean_geom(unary_union(isl_polys)) if isl_polys else Polygon()
    log(f"inland islands union: {len(_polygons_of(islands_src))} polygons, {shapely.get_num_coordinates(islands_src)} coords")

    # lakes with inland-island holes cut out; land = solid - lakes(with holes)
    water_cut_src = clean_geom(water_src.difference(islands_src)) if not islands_src.is_empty else water_src
    lake_lines_src = clean_lines(water_cut_src.boundary.intersection(solid_src))
    land_src = clean_geom(solid_src.difference(water_cut_src))
    log(
        f"lake holes cut: water {len(_polygons_of(water_cut_src))} polys "
        f"({sum(len(p.interiors) for p in _polygons_of(water_cut_src))} island holes); "
        f"land {len(_polygons_of(land_src))} polys, holes {sum(len(p.interiors) for p in _polygons_of(land_src))}; "
        f"lake lines {len(_lines_of(lake_lines_src))} parts"
    )

    log("reading Atlas 1M provincial boundary lines ...")
    prov_lines_src = read_province_lines_source(shapefile)
    prov_src = clean_lines(shapely.union_all(prov_lines_src)) if prov_lines_src else None
    n_prov_src = shapely.get_num_coordinates(prov_src) if prov_src is not None else 0
    log(f"province boundary lines: {len(prov_lines_src)} lines, {n_prov_src} coords")

    # ---- 2. project to the app LCC map space
    log("projecting to origin-relative LCC ...")
    solid = clean_geom(to_lcc(solid_src, to_ll))
    water_cut = clean_geom(to_lcc(water_cut_src, to_ll))
    land = clean_geom(to_lcc(land_src, to_ll))
    lake_lines = clean_lines(to_lcc(lake_lines_src, to_ll))
    prov_lines = clean_lines(to_lcc(prov_src, to_ll)) if prov_src is not None else None
    log(
        f"projected: solid {shapely.get_num_coordinates(solid)} coords, land {shapely.get_num_coordinates(land)} coords, "
        f"lake lines {shapely.get_num_coordinates(lake_lines) if lake_lines is not None else 0} coords"
    )

    # ---- 3. simplify
    log(f"simplifying (solid {solid_tol} m, land {land_tol} m, lakes {lake_tol} m, borders {border_tol} m) ...")
    solid_ps = simplify_polys(solid, solid_tol)
    solid_s = clean_geom(MultiPolygon(solid_ps)) if solid_ps else Polygon()
    land_ps = simplify_polys(land, land_tol)
    land_s = clean_geom(MultiPolygon(land_ps)) if land_ps else Polygon()
    lake_s = clean_lines(lake_lines.simplify(lake_tol, preserve_topology=False)) if lake_lines is not None else None
    prov_s = clean_lines(prov_lines.simplify(border_tol, preserve_topology=False)) if prov_lines is not None else None
    log(
        f"simplified: solid {len(_polygons_of(solid_s))} polys/{shapely.get_num_coordinates(solid_s)} coords; "
        f"land {len(_polygons_of(land_s))} polys/{sum(len(p.interiors) for p in _polygons_of(land_s))} holes/"
        f"{shapely.get_num_coordinates(land_s)} coords; "
        f"lake lines {shapely.get_num_coordinates(lake_s) if lake_s is not None else 0} coords; "
        f"borders {shapely.get_num_coordinates(prov_s) if prov_s is not None else 0} coords"
    )

    # ---- 4. emit buffers
    solid_polys = _polygons_of(solid_s)
    land_polys_s = _polygons_of(land_s)

    coastline = Geom(8)
    coast_segs = 0
    for p in solid_polys:
        coast_segs += emit_ring(coastline, p.exterior, LAND_BORDER)
    out_coast = coastline.finish()

    lake_shores = Geom(8)
    lake_segs = emit_line_segments(lake_shores, lake_s, LAND_BORDER)
    out_lakes = lake_shores.finish()

    province_borders = Geom(9)
    prov_segs = emit_line_segments(province_borders, prov_s, PROVINCE_BORDER)
    out_prov = province_borders.finish()

    for name, data in (
        ("coastline.bin", out_coast),
        ("lake_shores.bin", out_lakes),
        ("province_borders.bin", out_prov),
    ):
        with open(os.path.join(out_dir, name), "wb") as fh:
            fh.write(data)

    fill_bytes = solid_fill_bytes = None
    if not skip_fill:
        log("triangulating land_fill_solid ...")
        solid_fill_bytes = write_fill(build_fill_rings(solid_polys), "land_fill_solid.bin", out_dir)
        log(f"  land_fill_solid.bin {solid_fill_bytes / 1024:.0f} KB")
        log("triangulating land_fill ...")
        fill_bytes = write_fill(build_fill_rings(land_polys_s), "land_fill.bin", out_dir)
        log(f"  land_fill.bin {fill_bytes / 1024:.0f} KB")

    def kb(n):
        return f"{n / 1024:.1f} KB"

    log(
        f"done: coastline.bin {kb(len(out_coast))} ({coast_segs} segs), lake_shores.bin {kb(len(out_lakes))} "
        f"({lake_segs} segs), province_borders.bin {kb(len(out_prov))} ({prov_segs} segs)"
        + ("" if skip_fill else f", land_fill.bin {kb(fill_bytes)}, land_fill_solid.bin {kb(solid_fill_bytes)}")
    )
    return {
        "solid_polys": len(solid_polys),
        "land_polys": len(land_polys_s),
        "lake_holes": sum(len(p.interiors) for p in land_polys_s),
        "coastline_bytes": len(out_coast),
        "lake_shores_bytes": len(out_lakes),
        "province_borders_bytes": len(out_prov),
        "land_fill_bytes": fill_bytes,
        "land_fill_solid_bytes": solid_fill_bytes,
        "coast_segs": coast_segs,
        "lake_segs": lake_segs,
        "prov_segs": prov_segs,
    }


def main():
    ap = argparse.ArgumentParser(description="Build official GoC Atlas 1:1M base-map layers (official Government of Canada base).")
    ap.add_argument("--out-dir", default=OUT_DIR, help="output directory (default backend/data/derived)")
    ap.add_argument("--solid-tol", type=float, default=SOLID_SIMPLIFY_M, help="simplify tolerance (m) for solid Canada")
    ap.add_argument("--land-tol", type=float, default=LAND_SIMPLIFY_M, help="simplify tolerance (m) for land fill w/ lakes")
    ap.add_argument("--lake-tol", type=float, default=LAKE_SIMPLIFY_M, help="simplify tolerance (m) for lake shores")
    ap.add_argument("--border-tol", type=float, default=BORDER_SIMPLIFY_M, help="simplify tolerance (m) for province borders")
    ap.add_argument("--min-lake-km2", type=float, default=MIN_LAKE_AREA_KM2, help="minimum waterbody area (km2)")
    ap.add_argument("--min-island-km2", type=float, default=MIN_ISLAND_AREA_KM2, help="minimum inland island area (km2)")
    ap.add_argument("--island-selection", choices=["sparse", "area", "sparse_or_area"], default=ISLAND_SELECTION)
    ap.add_argument("--skip-fill", action="store_true", help="skip earcut land fill buffers (fast iteration)")
    args = ap.parse_args()
    build_base(
        out_dir=args.out_dir,
        solid_tol=args.solid_tol,
        land_tol=args.land_tol,
        lake_tol=args.lake_tol,
        border_tol=args.border_tol,
        min_lake_km2=args.min_lake_km2,
        min_island_km2=args.min_island_km2,
        island_selection=args.island_selection,
        skip_fill=args.skip_fill,
    )


if __name__ == "__main__":
    main()
