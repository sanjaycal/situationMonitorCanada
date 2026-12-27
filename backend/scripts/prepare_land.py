#!/usr/bin/env python3
"""Prepare the static Canada rivers and roads layers (NRCan Atlas 1:1M Rivers
and Statistics Canada National Road Network) and optionally rebuild the
official Government of Canada base map layers.

    uv run --with shapely --with pyproj --with pyshp python scripts/prepare_land.py
    uv run --with shapely --with pyproj --with pyshp python scripts/prepare_land.py --skip-base
    uv run --with shapely --with pyproj --with pyshp python scripts/prepare_land.py --skip-roads

The former coarse 1:10m base has been removed from the project. The land, lake, coast
and province-border base layers are now built from Natural Resources Canada's
Atlas of Canada National Scale Data 1:1,000,000 by scripts/prepare_base_gov.py
(run first by default here; see that script for sources and outputs):
    land_fill.bin        SMCG kind 7  land triangles, major lakes cut out
    land_fill_solid.bin  SMCG kind 7  solid Canada (lakes as land)
    coastline.bin        SMCG kind 8  outer ocean coastline / international border
    lake_shores.bin      SMCG kind 8  major lake & wide-river shores
    province_borders.bin SMCG kind 9  internal provincial/territorial borders

This script builds the remaining two layers (official sources, Open Government
Licence - Canada, cached under $SMC_SOURCE_CACHE or <tmp>/smc-gov-cache):
  Rivers - Natural Resources Canada, Atlas of Canada National Scale Data
    1:1,000,000 - Rivers (AC_1M_Rivers_sparse):
      https://ftp.geogratis.gc.ca/pub/nrcan_rncan/vector/framework_cadre/Atlas_of_Canada_1M/hydrology/AC_1M_Rivers.shp.zip
    Reprojected from NAD83 Canada Atlas Lambert to WGS84, clipped to the
    official Atlas 1M Canada landmass polygon (~0.02 deg buffer), simplified
    ~20 m, and snapped onto 2025/2021 riding boundaries where a river stretch
    runs along a boundary (e.g. Bow River at Calgary Confederation).
  Roads - Statistics Canada, National Road Network (NRN), province/territory
    GeoPackages (Open Government Licence - Canada):
      https://geo.statcan.gc.ca/nrn_rrn/<pr>/nrn_rrn_<pr>_GPKG.zip
    for pr in ab,bc,mb,nb,nl,ns,nt,nu,on,pe,qc,sk,yt. Keeps
    ROADCLASS IN ('Expressway / Highway','Freeway','Arterial'), clipped to the
    official Canada landmass (~0.02 deg buffer), simplified ~10 m; labels in
    road_labels.json.

Outputs (data/derived/):
    rivers.bin           SMCG kind 10 NRCan 1:1M rivers / lake centerlines, boundary-aligned
    roads.bin            SMCG kind 11 StatCan NRN highways & major roads
    road_labels.json     highway label anchors (text, x, y, angle, length)
    (+ the five base-map buffers above when --skip-base is not passed)

Geometry is projected from lon/lat into the same origin-relative Elections
Canada Lambert Conformal Conic map space as the election layers (see
scripts/weather_reference.mjs / backend/geo.blood) and served by the Blood
backend as static binary buffers.
"""

import argparse
import glob
import json
import math
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

import numpy as np
import shapely
from pyproj import CRS, Transformer
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, shape
from shapely.ops import unary_union
from shapely.strtree import STRtree

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT_DIR = os.path.join(ROOT, "data", "derived")
CACHE_DIR = os.environ.get("SMC_SOURCE_CACHE") or os.path.join(tempfile.gettempdir(), "smc-gov-cache")

RIVER_ZIP_URL = (
    "https://ftp.geogratis.gc.ca/pub/nrcan_rncan/vector/framework_cadre/"
    "Atlas_of_Canada_1M/hydrology/AC_1M_Rivers.shp.zip"
)
NRN_ZIP_URL = "https://geo.statcan.gc.ca/nrn_rrn/{pr}/nrn_rrn_{pr}_GPKG.zip"
NRN_PROVINCES = ["ab", "bc", "mb", "nb", "nl", "ns", "nt", "nu", "on", "pe", "qc", "sk", "yt"]
NRN_ROADCLASSES = ("Expressway / Highway", "Freeway", "Arterial")
GPKG_ENV_LEN = {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}

# Colours (keep in sync with CONTRACT.md)
RIVER_LINE = (74, 144, 217)      # #4a90d9
ROAD_LINE = (140, 140, 132)      # #8c8c84
RIVER_ALPHA = 235
ROAD_ALPHA = 220

RIVER_SIMPLIFY_M = 20.0
ROAD_SIMPLIFY_M = 10.0
RIVER_BUFFER_DEG = 0.02
ROAD_BUFFER_DEG = 0.02


# Boundary alignment of rivers (see align_rivers_to_boundaries)
ALIGN_MAX_DIST_M = 200.0
ALIGN_MIN_COS = 0.8
ALIGN_MIN_RUN_VERTS = 3
ALIGN_MIN_RUN_LEN_M = 600.0
ALIGN_STEP_M = 25.0
ALIGN_SAMPLE_MAX_M = 320.0
ALIGN_MIN_RATIO = 0.5
ALIGN_MAX_RATIO = 2.0

# Road labels
LABEL_MIN_LEN_M = 600.0
LABEL_DEDUPE_M = 5000.0

# Elections Canada 2025 LCC projection + shared map-space origin.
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


def project_geom(geom):
    def f(coords):
        px, py = project_xy(coords[:, 0], coords[:, 1])
        return np.column_stack((px, py))
    return shapely.transform(geom, f)



def lines_of(geom):
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, LineString):
        return [geom]
    if isinstance(geom, MultiLineString):
        return list(geom.geoms)
    if hasattr(geom, "geoms"):
        out = []
        for g in geom.geoms:
            out.extend(lines_of(g))
        return out
    return []


def clean(geom):
    if geom is None:
        return None
    if not geom.is_valid:
        geom = shapely.make_valid(geom)
    return geom



def write_line_buffer(filename, kind, verts, rgb, alpha):
    """Write interleaved line-segment vertices (N,2) as an SMCG buffer."""
    path = os.path.join(OUT_DIR, filename)
    n = int(len(verts))
    header = struct.pack("<4sBBHII", b"SMCG", 1, kind, 0, n, 0)
    arr = np.empty(n, dtype=[("x", "<f4"), ("y", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1"), ("a", "u1")])
    arr["x"] = verts[:, 0]
    arr["y"] = verts[:, 1]
    arr["r"] = rgb[0]
    arr["g"] = rgb[1]
    arr["b"] = rgb[2]
    arr["a"] = alpha
    data = header + arr.tobytes()
    with open(path, "wb") as fh:
        fh.write(data)
    return len(data), n // 2, n


def lines_to_segment_vertices(geoms):
    """Interleaved vertex pairs (2 vertices per consecutive coordinate pair) for line geoms."""
    if len(geoms) == 0:
        return np.zeros((0, 2), dtype=np.float64), 0
    coords, idx = shapely.get_coordinates(geoms, return_index=True)
    pair_mask = idx[:-1] == idx[1:]
    a = coords[:-1][pair_mask]
    b = coords[1:][pair_mask]
    nz = np.any(a != b, axis=1)
    a = a[nz]
    b = b[nz]
    segs = len(a)
    verts = np.empty((2 * segs, 2), dtype=np.float64)
    verts[0::2] = a
    verts[1::2] = b
    return verts, segs


def _download(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    print(f"downloading {url} ...", flush=True)
    req = urllib.request.Request(url, headers={"User-Agent": "situation-monitor-canada/0.1"})
    tmp = path + ".part"
    with urllib.request.urlopen(req, timeout=1800) as res, open(tmp, "wb") as fh:
        shutil.copyfileobj(res, fh, 1 << 20)
    os.replace(tmp, path)


# ------------------------------------------------------------ rivers (NRCan 1:1M)

def ensure_river_shapefile():
    """Locate or download/extract the NRCan Atlas 1:1M Rivers sparse shapefile."""
    shp = os.path.join(CACHE_DIR, "ac1m", "AC_1M_Rivers_sparse_shp", "AC_1M_Rivers_sparse.shp")
    if os.path.exists(shp) and os.path.getsize(shp) > 0:
        return shp
    zip_path = os.path.join(CACHE_DIR, "AC_1M_Rivers.shp.zip")
    _download(RIVER_ZIP_URL, zip_path)
    with zipfile.ZipFile(zip_path) as zf:
        for name in zf.namelist():
            if name.startswith("AC_1M_Rivers_sparse_shp/") and not name.endswith("/"):
                zf.extract(name, os.path.join(CACHE_DIR, "ac1m"))
    return shp


def read_shp_polylines(path):
    """Minimal 2D shapefile PolyLine reader -> list of records, each a list of (N,2) arrays."""
    with open(path, "rb") as fh:
        data = fh.read()
    pos = 100
    end = min(struct.unpack(">i", data[24:28])[0] * 2, len(data))
    out = []
    while pos < end:
        _num, clen = struct.unpack(">ii", data[pos:pos + 8])
        pos += 8
        c = data[pos:pos + clen * 2]
        pos += clen * 2
        st = struct.unpack("<i", c[:4])[0]
        if st == 0:
            out.append([])
            continue
        nparts, npts = struct.unpack("<ii", c[36:44])
        parts = list(struct.unpack(f"<{nparts}i", c[44:44 + nparts * 4]))
        off = 44 + nparts * 4
        arr = np.frombuffer(c, dtype="<f8", count=npts * 2, offset=off).reshape(-1, 2)
        idx = parts + [npts]
        rec = []
        for k in range(nparts):
            seg = arr[idx[k]:idx[k + 1]]
            if len(seg) >= 2:
                rec.append(seg)
        out.append(rec)
    return out


def load_river_lines(canada, clip_buffer_deg):
    """NRCan 1:1M rivers/lake centerlines reprojected to lon/lat, clipped to Canada."""
    shp = ensure_river_shapefile()
    prj = open(shp.replace(".shp", ".prj"), encoding="utf-8").read()
    src_crs = CRS.from_wkt(prj)
    to_ll = Transformer.from_crs(src_crs, CRS.from_epsg(4326), always_xy=True)
    buf = clean(canada.buffer(clip_buffer_deg))
    shapely.prepare(buf)
    b0, b1, b2, b3 = buf.bounds
    records = read_shp_polylines(shp)
    parts = []
    kept_features = 0
    for rec in records:
        rec_parts = []
        for arr in rec:
            x, y = to_ll.transform(arr[:, 0], arr[:, 1])
            seg = np.column_stack((x, y))
            if seg[:, 0].max() < b0 or seg[:, 0].min() > b2 or seg[:, 1].max() < b1 or seg[:, 1].min() > b3:
                continue
            line = LineString(seg)
            if buf.covers(line):
                rec_parts.append(line)
            elif buf.intersects(line):
                for ln in lines_of(clean(line.intersection(buf))):
                    if len(ln.coords) >= 2:
                        rec_parts.append(ln)
        if rec_parts:
            kept_features += 1
            parts.extend(rec_parts)
    return parts, kept_features, len(records)


class BoundaryIndex:
    """Riding boundary segments (map space) with fast nearest-point queries."""

    def __init__(self, eid):
        path = os.path.join(ROOT, "data", "raw", f"election-{eid}", "ridings.json")
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
        A = []
        B = []
        for g in doc["ridings"]:
            for poly in g["polys"]:
                for ring in poly:
                    pts = np.asarray(ring, dtype=np.float64).reshape(-1, 2)
                    if len(pts) >= 2:
                        A.append(pts[:-1])
                        B.append(pts[1:])
        A = np.concatenate(A)
        B = np.concatenate(B)
        keep = np.any(A != B, axis=1)
        self.A = A[keep]
        self.B = B[keep]
        self.segs = shapely.linestrings(np.stack([self.A, self.B], axis=1))
        self.tree = STRtree(self.segs)
        d = self.B - self.A
        ln = np.maximum(np.hypot(d[:, 0], d[:, 1]), 1e-12)
        self.D = d
        self.L2 = ln ** 2
        self.unit = d / ln[:, None]

    def nearest(self, pts, maxd):
        n = len(pts)
        q = np.full((n, 2), np.nan)
        dist = np.full(n, np.inf)
        seg = np.full(n, -1)
        if n == 0:
            return q, dist, seg
        res = self.tree.query(shapely.points(pts), predicate="dwithin", distance=maxd)
        if res.shape[1] == 0:
            return q, dist, seg
        ii = res[0]
        jj = res[1]
        p = pts[ii]
        a = self.A[jj]
        d = self.D[jj]
        t = np.clip(((p - a) * d).sum(1) / self.L2[jj], 0.0, 1.0)
        qq = a + t[:, None] * d
        d2 = ((p - qq) ** 2).sum(1)
        order = np.lexsort((d2, ii))
        ii = ii[order]
        d2 = d2[order]
        qq = qq[order]
        jj = jj[order]
        first = np.ones(len(ii), dtype=bool)
        first[1:] = ii[1:] != ii[:-1]
        sel = ii[first]
        q[sel] = qq[first]
        dist[sel] = np.sqrt(d2[first])
        seg[sel] = jj[first]
        return q, dist, seg


def align_rivers_to_boundaries(lines, b25, b21):
    """Snap river stretches that run along a riding boundary onto that boundary.

    Vertices within ALIGN_MAX_DIST_M of a boundary segment and roughly parallel
    to it (|cos| >= ALIGN_MIN_COS) form runs; qualifying runs (>= 3 consecutive
    vertices, >= 600 m) are re-sampled along the river at ALIGN_STEP_M and every
    sample is projected onto the nearest boundary segment, so the snapped river
    lies exactly on the boundary. 2025 boundaries take priority over 2021 where
    both are nearby; everything else is left untouched.
    """
    offsets = [0]
    for l in lines:
        offsets.append(offsets[-1] + len(l.coords))
    allpts = np.array([(x, y) for l in lines for x, y in l.coords], dtype=np.float64)
    npts = len(allpts)
    tx = np.zeros(npts)
    ty = np.zeros(npts)
    for li, l in enumerate(lines):
        o = offsets[li]
        n = len(l.coords)
        c = allpts[o:o + n]
        d = np.zeros_like(c)
        if n >= 2:
            d[1:-1] = c[2:] - c[:-2]
            d[0] = c[1] - c[0]
            d[-1] = c[-1] - c[-2]
        ln = np.hypot(d[:, 0], d[:, 1])
        ln[ln == 0] = 1.0
        tx[o:o + n] = d[:, 0] / ln
        ty[o:o + n] = d[:, 1] / ln

    q25, d25, s25 = b25.nearest(allpts, ALIGN_MAX_DIST_M)
    q21, d21, s21 = b21.nearest(allpts, ALIGN_MAX_DIST_M)
    h25 = np.isfinite(d25)
    h21 = np.isfinite(d21)
    ok25 = h25 & (np.abs(tx * b25.unit[np.maximum(s25, 0), 0] + ty * b25.unit[np.maximum(s25, 0), 1]) >= ALIGN_MIN_COS)
    ok21 = (~h25) & h21 & (np.abs(tx * b21.unit[np.maximum(s21, 0), 0] + ty * b21.unit[np.maximum(s21, 0), 1]) >= ALIGN_MIN_COS)
    hit25 = h25
    hit21 = (~h25) & h21

    # candidate runs per boundary year (extended by one or more adjacent vertices
    # that are merely near the boundary, then de-duplicated)
    run_keys = []
    seen_runs = set()
    for li in range(len(lines)):
        o = offsets[li]
        n = len(lines[li].coords)
        for yr, okmask, hitmask in ((25, ok25, hit25), (21, ok21, hit21)):
            cvec = okmask[o:o + n]
            if not cvec.any():
                continue
            idx = np.flatnonzero(cvec)
            splits = np.flatnonzero(np.diff(idx) != 1) + 1
            for grp in np.split(idx, splits):
                a = int(grp[0])
                b = int(grp[-1])
                while a > 0 and hitmask[o + a - 1]:
                    a -= 1
                while b < n - 1 and hitmask[o + b + 1]:
                    b += 1
                key = (li, yr, a, b)
                if key in seen_runs:
                    continue
                seen_runs.add(key)
                c = allpts[o + a:o + b + 1]
                orig_len = float(np.hypot(np.diff(c[:, 0]), np.diff(c[:, 1])).sum())
                if (b - a + 1) < ALIGN_MIN_RUN_VERTS or orig_len < ALIGN_MIN_RUN_LEN_M:
                    continue
                run_keys.append((li, yr, a, b, orig_len))

    repl = {}
    stats = {"candidates": len(run_keys), "runs": 0, "verts_snapped": 0, "runs_rejected": 0,
             "snapped_len": 0.0, "orig_len": 0.0, "run_pts_added": 0, "trimmed": 0}
    for (li, yr, a, b, orig_len) in run_keys:
        o = offsets[li]
        c = allpts[o + a:o + b + 1]
        seglen = np.hypot(np.diff(c[:, 0]), np.diff(c[:, 1]))
        cum = np.concatenate([[0.0], np.cumsum(seglen)])
        total = float(cum[-1])
        nsamp = max(2, int(math.ceil(total / ALIGN_STEP_M)) + 1)
        sdist = np.linspace(0.0, total, nsamp)
        xs = np.interp(sdist, cum, c[:, 0])
        ys = np.interp(sdist, cum, c[:, 1])
        samples = np.column_stack([xs, ys])
        bs = b25 if yr == 25 else b21
        q, d, _ = bs.nearest(samples, ALIGN_MAX_DIST_M * 1.6)
        fin = np.isfinite(d)
        if not fin.any():
            stats["runs_rejected"] += 1
            continue
        fidx = np.flatnonzero(fin)
        splits = np.flatnonzero(np.diff(fidx) != 1) + 1
        blk = max(np.split(fidx, splits), key=len)
        u0 = int(blk[0])
        u1 = int(blk[-1])
        if u1 - u0 < 3:
            stats["runs_rejected"] += 1
            continue
        arc0 = sdist[u0]
        arc1 = sdist[u1]
        vidx = np.arange(a, b + 1)
        v0 = int(vidx[np.searchsorted(cum, arc0, side="left")]) if arc0 > 0 else a
        v0 = min(v0, b)
        v1 = int(vidx[min(len(cum) - 1, max(0, np.searchsorted(cum, arc1, side="right") - 1))])
        if v0 > a or v1 < b:
            stats["trimmed"] += 1
        if v1 <= v0:
            stats["runs_rejected"] += 1
            continue
        sub_orig = float(cum[v1 - a] - cum[v0 - a])
        if sub_orig < ALIGN_MIN_RUN_LEN_M:
            stats["runs_rejected"] += 1
            continue
        s0 = cum[v0 - a]
        s1 = cum[v1 - a]
        mask = (sdist >= s0) & (sdist <= s1)
        qb = q[mask] if int(mask.sum()) >= 2 else q[u0:u1 + 1]
        qd = np.hypot(np.diff(qb[:, 0]), np.diff(qb[:, 1]))
        slen = float(qd.sum())
        if not (ALIGN_MIN_RATIO * sub_orig <= slen <= ALIGN_MAX_RATIO * sub_orig) or float(qd.max()) > max(4 * ALIGN_STEP_M, 300.0):
            stats["runs_rejected"] += 1
            continue
        rep = [qb[0].tolist()]
        for k in range(1, len(qb)):
            pt = qb[k].tolist()
            if math.dist(rep[-1], pt) > 0.01:
                rep.append(pt)
        if len(rep) < 2:
            stats["runs_rejected"] += 1
            continue
        repl.setdefault(li, []).append((v0, v1, rep))
        stats["runs"] += 1
        stats["verts_snapped"] += v1 - v0 + 1
        stats["snapped_len"] += slen
        stats["orig_len"] += sub_orig
        stats["run_pts_added"] += len(rep) - (v1 - v0 + 1)

    out = []
    for li, l in enumerate(lines):
        if li not in repl:
            out.append(l)
            continue
        cs = list(l.coords)
        newcs = []
        i = 0
        n = len(cs)
        for (a, b, rep) in sorted(repl[li]):
            while i < a:
                if not newcs or math.dist(newcs[-1], cs[i]) > 0.01:
                    newcs.append(cs[i])
                i += 1
            if i > b:
                continue
            for pt in rep:
                if not newcs or math.dist(newcs[-1], pt) > 0.01:
                    newcs.append(pt)
            i = b + 1
        while i < n:
            if not newcs or math.dist(newcs[-1], cs[i]) > 0.01:
                newcs.append(cs[i])
            i += 1
        out.append(LineString(newcs))
    return out, stats


def bow_alignment_report(raw_lines, snapped_lines):
    """Print the Bow River distance to the 2025 Calgary Confederation (48005) boundary before/after snapping."""
    path = os.path.join(ROOT, "data", "raw", "election-2025", "ridings.json")
    with open(path, encoding="utf-8") as fh:
        doc = json.load(fh)
    riding = next((g for g in doc["ridings"] if g["ed"] == 48005), None)
    if riding is None or not riding["polys"]:
        return
    ring = riding["polys"][0][0]
    pts = [(ring[i], ring[i + 1]) for i in range(0, len(ring), 2)]
    bnd = Polygon(pts).exterior
    L = bnd.length
    ns = 1000
    bpts = [bnd.interpolate(L * k / ns) for k in range(ns)]
    raw_bow = unary_union([l for l in raw_lines if l.distance(bnd) < 300.0])
    snapped_bow = unary_union([l for l in snapped_lines if l.distance(bnd) < 300.0])
    raw_ds = [raw_bow.distance(p) for p in bpts]
    shared = [k for k in range(ns) if raw_ds[k] < 200.0]
    if not shared:
        return
    snapped_ds = [snapped_bow.distance(bpts[k]) for k in shared]
    raw_shared = sorted(raw_ds[k] for k in shared)
    snap_sorted = sorted(snapped_ds)
    pct = lambda xs, lim: 100.0 * sum(1 for d in xs if d <= lim) / len(xs)
    print(
        f"Bow River vs 2025 riding 48005 boundary: {len(shared)}/{ns} boundary samples on the shared stretch; "
        f"before: median {raw_shared[len(raw_shared)//2]:.1f} m, within 10 m {pct(raw_shared, 10.0):.1f}%; "
        f"after snapping: median {snap_sorted[len(snap_sorted)//2]:.1f} m, within 10 m {pct(snap_sorted, 10.0):.1f}%, "
        f"within 25 m {pct(snap_sorted, 25.0):.1f}%"
    )


# ------------------------------------------------------------ roads (StatCan NRN)

def ensure_nrn_gpkg(pr):
    """Locate or download/extract one province's NRN GeoPackage into the cache dir."""
    nrn_dir = os.path.join(CACHE_DIR, "nrn")
    os.makedirs(nrn_dir, exist_ok=True)
    hits = glob.glob(os.path.join(nrn_dir, "**", f"NRN_{pr.upper()}_*_GPKG_en.gpkg"), recursive=True)
    if hits:
        return hits[0]
    zip_path = os.path.join(nrn_dir, f"nrn_{pr}_GPKG.zip")
    _download(NRN_ZIP_URL.format(pr=pr), zip_path)
    out_dir = os.path.join(nrn_dir, pr)
    os.makedirs(out_dir, exist_ok=True)
    with zipfile.ZipFile(zip_path) as zf:
        names = [n for n in zf.namelist() if n.endswith("_GPKG_en.gpkg")]
        if not names:
            raise RuntimeError(f"no *_GPKG_en.gpkg in {zip_path}")
        target = os.path.join(out_dir, os.path.basename(names[0]))
        if not os.path.exists(target) or os.path.getsize(target) == 0:
            with zf.open(names[0]) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
    return target


def gpkg_geom(blob):
    """Decode a GeoPackage geometry blob (8-byte header + optional envelope + WKB)."""
    if blob is None:
        return None
    flags = blob[3]
    off = 8 + GPKG_ENV_LEN[(flags >> 1) & 0x07]
    return shapely.from_wkb(bytes(blob[off:]))


def _usable(v):
    if v is None:
        return ""
    s = str(v).strip()
    if s.lower() in ("", "none", "unknown", "null", "nan"):
        return ""
    return s


def _normalise_route(route):
    # NRN stores some route numbers as numeric text ("1.0"); show them as integers.
    if len(route) >= 2 and route.endswith(".0") and route[:-2].isdigit():
        return route[:-2]
    return route


def _name_echoes_route(name_upper, route):
    """True when the road name is just the route number restated ("2 Highway", "Hwy 97")."""
    compact = " ".join(name_upper.replace(".", " ").split())
    r = route.upper()
    return compact in (
        r,
        f"HWY {r}",
        f"HIGHWAY {r}",
        f"ROUTE {r}",
        f"{r} HWY",
        f"{r} HIGHWAY",
    )


def road_label_text(attrs):
    """attrs = (RTNUMBER1..5, RTENAME1EN..4EN, L_STNAME_C, R_STNAME_C)."""
    route = ""
    for v in attrs[0:5]:
        route = _usable(v)
        if route:
            break
    route = _normalise_route(route)
    name = ""
    for v in attrs[5:11]:
        name = _usable(v)
        if name:
            break
    name_upper = name.upper()
    if route and name and _name_echoes_route(name_upper, route):
        name = ""
        name_upper = ""
    if route and name:
        return f"HWY {route} · {name_upper}"
    if route:
        return f"HWY {route}"
    if name:
        return name_upper
    return ""


def collect_roads(canada, clip_buffer_deg):
    """Load NRN major-road arcs for all provinces/territories, clipped to Canada."""
    buf = clean(canada.buffer(clip_buffer_deg))
    shapely.prepare(buf)
    pieces = []  # (attrs, lonlat LineString)
    total_arcs = 0
    marks = ",".join("?" for _ in NRN_ROADCLASSES)
    sql = ('select RTNUMBER1, RTNUMBER2, RTNUMBER3, RTNUMBER4, RTNUMBER5, '
           'RTENAME1EN, RTENAME2EN, RTENAME3EN, RTENAME4EN, L_STNAME_C, R_STNAME_C, geom '
           'from "{table}" where ROADCLASS in (' + marks + ')')
    for pr in NRN_PROVINCES:
        gpkg = ensure_nrn_gpkg(pr)
        con = sqlite3.connect(gpkg)
        tables = [r[0] for r in con.execute("select name from sqlite_master where type='table' and upper(name) like '%_ROADSEG'")]
        if not tables:
            con.close()
            continue
        table = tables[0]
        rows = con.execute(sql.format(table=table), NRN_ROADCLASSES).fetchall()
        con.close()
        total_arcs += len(rows)
        kept = 0
        for r in rows:
            g = gpkg_geom(r[-1])
            if g is None or g.is_empty:
                continue
            cand = [g] if isinstance(g, LineString) else lines_of(g)
            for ln in cand:
                if len(ln.coords) < 2:
                    continue
                if buf.covers(ln):
                    pieces.append((r[:-1], ln))
                    kept += 1
                elif buf.intersects(ln):
                    c = clean(ln.intersection(buf))
                    for sub in lines_of(c):
                        if len(sub.coords) >= 2:
                            pieces.append((r[:-1], sub))
                            kept += 1
        print(f"  nrn {pr}: {len(rows)} major arcs, {kept} kept lines", flush=True)
    return pieces, total_arcs


def build_roads(canada):
    """Project, simplify, emit roads.bin (kind 11) and road_labels.json."""
    pieces, total_arcs = collect_roads(canada, ROAD_BUFFER_DEG)
    print(f"roads: {total_arcs} major NRN arcs in source; {len(pieces)} kept lines after clipping")
    attrs = [p[0] for p in pieces]
    coords_list = [np.asarray(p[1].coords, dtype=np.float64)[:, :2] for p in pieces]
    lens = np.array([len(c) for c in coords_list], dtype=np.int64)
    allc = np.concatenate(coords_list)
    px, py = project_xy(allc[:, 0], allc[:, 1])
    pc = np.column_stack((px, py))
    idx = np.repeat(np.arange(len(coords_list)), lens)
    geoms = shapely.linestrings(pc, indices=idx)
    simp = shapely.simplify(geoms, tolerance=ROAD_SIMPLIFY_M, preserve_topology=False)
    lengths = shapely.length(simp)
    valid = np.isfinite(lengths) & (lengths > 0.01)
    simp = simp[valid]
    lengths = lengths[valid]
    kept_attrs = [attrs[i] for i in np.flatnonzero(valid)]
    total_km = float(lengths.sum()) / 1000.0
    print(f"roads: {len(simp)} arcs, {int(shapely.get_num_coordinates(simp).sum())} pts, {total_km:.0f} km after {ROAD_SIMPLIFY_M:.0f} m simplify")

    verts, segs = lines_to_segment_vertices(simp)
    road_bytes, road_segs, road_verts = write_line_buffer("roads.bin", 11, verts, ROAD_LINE, ROAD_ALPHA)

    # ---- road labels: anchors at arc midpoints of kept arcs >= LABEL_MIN_LEN_M
    cand_idx = np.flatnonzero(lengths >= LABEL_MIN_LEN_M)
    cand_geoms = simp[cand_idx]
    cand_lens = lengths[cand_idx]
    half = cand_lens * 0.5
    mids = shapely.line_interpolate_point(cand_geoms, half, normalized=False)
    delta = np.minimum(25.0, cand_lens * 0.1)
    p_a = shapely.line_interpolate_point(cand_geoms, np.maximum(0.0, half - delta), normalized=False)
    p_b = shapely.line_interpolate_point(cand_geoms, np.minimum(cand_lens, half + delta), normalized=False)
    mc = shapely.get_coordinates(mids)
    ac = shapely.get_coordinates(p_a)
    bc = shapely.get_coordinates(p_b)
    angles = np.degrees(np.arctan2(bc[:, 1] - ac[:, 1], bc[:, 0] - ac[:, 0]))
    angles = ((angles + 90.0) % 180.0) - 90.0
    angles = np.where(angles <= -90.0, angles + 180.0, angles)

    cands = []
    text_cache = {}
    for k in range(len(cand_idx)):
        a_tuple = kept_attrs[int(cand_idx[k])]
        txt = text_cache.get(a_tuple)
        if txt is None:
            txt = road_label_text(a_tuple)
            text_cache[a_tuple] = txt
        if not txt:
            continue
        x = round(float(mc[k, 0]), 1)
        y = round(float(mc[k, 1]), 1)
        ang = round(float(angles[k]), 1)
        if ang <= -90.0:
            ang = 90.0
        L = int(round(float(cand_lens[k])))
        cands.append((txt, x, y, ang, L))

    # dedupe same text within LABEL_DEDUPE_M, keeping the longest arc
    cands.sort(key=lambda t: (-t[4], t[0], t[1], t[2]))
    kept = []
    grid = {}
    cell = LABEL_DEDUPE_M
    for (txt, x, y, ang, L) in cands:
        bx = int(math.floor(x / cell))
        by = int(math.floor(y / cell))
        dup = False
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for (ox, oy) in grid.get((txt, bx + dx, by + dy), ()):
                    if math.hypot(x - ox, y - oy) <= cell:
                        dup = True
                        break
                if dup:
                    break
            if dup:
                break
        if dup:
            continue
        grid.setdefault((txt, bx, by), []).append((x, y))
        kept.append({"text": txt, "x": x, "y": y, "angle": ang, "length": L})
    doc = {"count": len(kept), "labels": kept}
    label_path = os.path.join(OUT_DIR, "road_labels.json")
    with open(label_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, separators=(",", ":"), ensure_ascii=False)
    label_bytes = os.path.getsize(label_path)
    print(f"road_labels.json: {len(kept)} labels from {len(cands)} candidate arcs (>= {LABEL_MIN_LEN_M:.0f} m), {len(cands) - len(kept)} deduped")
    return road_bytes, road_segs, road_verts, total_km, len(kept), label_bytes




def main():
    ap = argparse.ArgumentParser(
        description="Prepare NRCan Atlas 1:1M rivers + StatCan NRN roads; optionally rebuild official GoC base layers."
    )
    ap.add_argument("--skip-base", action="store_true", help="do not rebuild the official Atlas 1M base layers")
    ap.add_argument("--skip-roads", action="store_true", help="skip rivers + roads (rebuild base layers only)")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)

    from prepare_base_gov import build_base, load_canada_solid_wgs84

    if not args.skip_base:
        print("== official Government of Canada base layers (NRCan Atlas 1:1M via prepare_base_gov.py)", flush=True)
        build_base(out_dir=OUT_DIR)
    if args.skip_roads:
        return

    # ---- Canada landmass polygon (NRCan Atlas 1:1M Landmass, WGS84 lon/lat)
    #      used to clip NRCan rivers and StatCan NRN roads.
    canada = load_canada_solid_wgs84(verbose=True)
    print(
        f"canada (NRCan Atlas 1M Landmass): {int(shapely.get_num_geometries(canada))} polygons, "
        f"{shapely.get_num_coordinates(canada)} coords"
    )

    # ---- rivers: NRCan Atlas of Canada 1:1M Rivers (sparse), clipped to Canada
    #      buffered 0.02 deg, projected, lightly simplified (~20 m), then river
    #      stretches running along 2025/2021 riding boundaries snapped onto them
    river_parts, river_feats, river_records = load_river_lines(canada, RIVER_BUFFER_DEG)
    print(f"rivers: {river_feats}/{river_records} NRCan 1:1M features intersect Canada buffer ({len(river_parts)} lines)")
    river_union = clean(unary_union(river_parts))
    river_proj = project_geom(river_union)
    river_s = river_proj.simplify(RIVER_SIMPLIFY_M, preserve_topology=False)
    raw_river_lines = lines_of(river_s)
    print(f"rivers before alignment: {len(raw_river_lines)} lines, {sum(len(l.coords) for l in raw_river_lines)} pts, {sum(l.length for l in raw_river_lines)/1000:.0f} km")
    b25 = BoundaryIndex("2025")
    b21 = BoundaryIndex("2021")
    aligned_river_lines, align_stats = align_rivers_to_boundaries(raw_river_lines, b25, b21)
    print(
        f"river boundary alignment: {align_stats['candidates']} candidate runs, {align_stats['runs']} snapped "
        f"({align_stats['runs_rejected']} rejected), {align_stats['verts_snapped']} vertices, "
        f"{align_stats['snapped_len']/1000:.0f} km snapped onto boundaries (+{align_stats['run_pts_added']} pts)"
    )
    bow_alignment_report(raw_river_lines, aligned_river_lines)
    river_verts_arr, river_segs = lines_to_segment_vertices(aligned_river_lines)
    river_km = sum(l.length for l in aligned_river_lines) / 1000.0
    river_bytes, river_segs, river_verts = write_line_buffer("rivers.bin", 10, river_verts_arr, RIVER_LINE, RIVER_ALPHA)

    # ---- roads + labels: Statistics Canada National Road Network (NRN)
    road_bytes, road_segs, road_verts, road_km, label_count, label_bytes = build_roads(canada)


    def kb(n):
        return f"{n / 1024:.1f} KB"

    print(f"rivers.bin           {kb(river_bytes)} ({river_verts} verts, {river_segs} segments, {river_km:.0f} km)")
    print(f"roads.bin            {kb(road_bytes)} ({road_verts} verts, {road_segs} segments, {road_km:.0f} km)")
    print(f"road_labels.json     {kb(label_bytes)} ({label_count} labels)")


if __name__ == "__main__":
    main()
