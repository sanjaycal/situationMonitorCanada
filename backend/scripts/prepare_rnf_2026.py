#!/usr/bin/env python3
"""Prepare the 2026 Census Road Network File (RNF) layers for Situation Monitor
Canada.

Source
------
Statistics Canada, 2026 Census Road Network File (RNF), detailed service
(``Road_Network_File``, *not* the slightly generalised
``Generalized_Road_Network_File``):

    https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer

Layers 0..4 are RANK 1..5 (highest to local streets):

    rank 1  layer 0   22,526 arcs   highways / major freeways
    rank 2  layer 1   40,644 arcs   major arterials / highways
    rank 3  layer 2   95,143 arcs   secondary arterials / collectors
    rank 4  layer 3  247,670 arcs   local / collector streets
    rank 5  layer 4 1,839,142 arcs  local streets

The service's native spatial reference is EPSG:3347 (NAD83 / Statistics Canada
Lambert), which is also the Elections Canada LCC projection used by the app's
map space (see prepare_land.py: A/F/LAT0/LON0/LAT1/LAT2/FE/FN).  Map space is
just EPSG:3347 shifted by (-ORIGIN_X, -ORIGIN_Y); the ``project_lonlat`` helper
below is the same vectorised LCC formula as prepare_land.py and is used for
the city probe centres.  We request ``outSR=3347`` from the REST service and
subtract the origin, so no lon/lat round-trip is needed (verified equivalent to
prepare_land.project_xy to floating-point precision).

Licence: Open Government Licence - Canada
Credit: "Statistics Canada, 2026 Road Network File"

Usage
-----
    uv run --with numpy --with shapely python scripts/prepare_rnf_2026.py
    uv run --with numpy --with shapely python scripts/prepare_rnf_2026.py --rank 3
    uv run --with numpy --with shapely python scripts/prepare_rnf_2026.py --refresh

Options:
    --rank N        build only rank N (repeatable, 1..5); default all 5 ranks
    --refresh       ignore/re-fetch cached raw REST pages
    --workers N     parallel page fetchers (default 8)
    --cache-dir DIR raw gzipped page cache (default /tmp/opencode/rnf2026)
    --out-dir DIR   derived output dir (default backend/data/derived/rnf)
    --no-compress   skip .br/.gz sibling compression via compress_files.mjs
    --manifest-only rebuild validation/manifest (and label metadata) from existing
                    outputs + cache without refetching or reprocessing

Raw cache (outside the repo, gzipped)
-------------------------------------
    /tmp/opencode/rnf2026/rankN/count.json
    /tmp/opencode/rnf2026/rankN/page_XXXXX.json.gz   (2000 features per page,
                                                      ordered by OBJECTID)
    /tmp/opencode/rnf2026/rankN/stats.json
    /tmp/opencode/rnf2026/rankN/label_candidates.json.gz  (ranks 1..4)

Pages are requested with ``f=geojson``, ``outSR=3347``,
``orderByFields=OBJECTID``, ``resultOffset``/``resultRecordCount=2000``
(``maxRecordCount=2000``).  Ranks 1..4 retain label/context attributes
(OBJECTID, NGD_UID, NAME, TYPE, DIR, RANK, CLASS, CSDUID_L, CSDNAME_L,
CSDTYPE_L, PRUID_L, PRNAME_L); rank 5 is geometry-only (OBJECTID, RANK) since
local streets are not labelled.  Cached pages are reused on reruns unless
``--refresh`` is passed.

Outputs (backend/data/derived/rnf/)
-----------------------------------
    rank1.bin .. rank5.bin   SMCG kind 11 line buffers, f32 x,y + u8 r,g,b,a
                             (12 bytes/vertex), colour RGB(140,140,132) alpha
                             220, flat interleaved line-segment pairs (no line
                             index/header grouping), map-space metres,
                             Douglas-Peucker simplified ~10 m, lines shorter
                             than 0.01 m dropped, clipped/filtered to
                             MAP_EXTENT.  Each file has .br and .gz siblings.
    road_labels.json         {"count": N, "labels":[{text,x,y,angle,length}]}
                             from RNF ranks 1..4, min length 600 m, same-text
                             dedupe within 5 km (matches prepare_land.py).
    manifest.json            source/URLs/licence/credit, per-rank source vs
                             kept counts, points/segments/vertices, raw/br/gz
                             sizes, simplify tolerance, fields mapping,
                             validation (SMCG headers, extents, balance, city
                             probes, label/product checks).  Also compressed.
    (+ .br/.gz siblings for everything, written atomically by
       backend/scripts/compress_files.mjs)

Label text convention (RNF has NAME / TYPE / DIR instead of NRN's route+name
columns): uppercase NAME + TYPE + DIR, e.g. ``YONGE ST``, ``100 AVE NW``.
Numeric highway/route names (NAME ``401``, TYPE ``HWY`` / ``RTE``) become
``HWY 401`` / ``RTE 2`` (no duplicated route number, so no ``HWY 401 · 401``).
Empty names are skipped.  Labels are tiled downstream by the tile builder.

Processing is streaming/incremental: one page (2000 features) is held in
memory at a time, simplified with Shapely in batches, expanded to segment
vertices and appended directly to the output file; the header vertex count is
patched at the end and the file is atomically renamed into place.  No 2M
Shapely geometries are ever resident.
"""

import argparse
import concurrent.futures
import gzip
import json
import math
import os
import random
import re
import shutil
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

import numpy as np
import shapely
from shapely.geometry import LineString, box

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DEFAULT_OUT_DIR = os.path.join(ROOT, "data", "derived", "rnf")
DEFAULT_CACHE_DIR = "/tmp/opencode/rnf2026"
COMPRESS_SCRIPT = os.path.join(HERE, "compress_files.mjs")

BASE_URL = "https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer"
GENERALIZED_URL = "https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_Road_Network_File/MapServer"
LAYER_NAMES = {
    1: "lrnf000r26s_e_1",
    2: "lrnf000r26s_e_2",
    3: "lrnf000r26s_e_3",
    4: "lrnf000r26s_e_4",
    5: "lrnf000r26s_e_5",
}
EXPECTED_COUNTS = {1: 22526, 2: 40644, 3: 95143, 4: 247670, 5: 1839142}
PAGE_SIZE = 2000
FIELDS_SMALL = "OBJECTID,NGD_UID,NAME,TYPE,DIR,RANK,CLASS,CSDUID_L,CSDNAME_L,CSDTYPE_L,PRUID_L,PRNAME_L"
FIELDS_RANK5 = "OBJECTID,RANK"

# Colours/style shared with the existing base-map ROADS layer (prepare_land.py)
ROAD_LINE = (140, 140, 132)  # #8c8c84
ROAD_ALPHA = 220
SMCG_KIND_ROADS = 11

SIMPLIFY_TOLERANCE_M = 10.0
MIN_LINE_LENGTH_M = 0.01

# App map extent (same as Addendum 31 / backend), LCC map metres.
MAP_EXTENT = [-2680477.51, -2712066.03, 2680477.61, 2712065.85]

# Elections Canada 2025 LCC projection + shared map-space origin
# (identical constants/formula to prepare_land.py).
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


def project_lonlat(x, y):
    """Vectorised lon/lat degrees -> origin-relative LCC map space (same as
    prepare_land.project_xy / Elections Canada 2025 LCC, EPSG:3347 shifted by
    the app origin)."""
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    phi = np.radians(y)
    lam = np.radians(x)
    rho = A * _F * np.power(_t(phi), _N)
    theta = _N * (lam - LON0)
    px = FE + rho * np.sin(theta)
    py = FN + _RHO0 - rho * np.cos(theta)
    return px - ORIGIN_X, py - ORIGIN_Y


def lcc3347_to_map(x, y):
    """EPSG:3347 absolute coordinates -> origin-relative app map space."""
    return np.asarray(x, dtype=np.float64) - ORIGIN_X, np.asarray(y, dtype=np.float64) - ORIGIN_Y


# Road labels (same thresholds/schema/dedupe as prepare_land.py)
LABEL_MIN_LEN_M = 600.0
LABEL_DEDUPE_M = 5000.0
LABEL_RANKS = (1, 2, 3, 4)

# City probes (lon/lat WGS84 -> projected with project_lonlat for validation)
CITY_PROBES = {
    "Toronto": (-79.3832, 43.6532),
    "Montreal": (-73.5673, 45.5017),
    "Vancouver": (-123.1207, 49.2827),
    "Calgary": (-114.0719, 51.0447),
    "Ottawa": (-75.6972, 45.4215),
    "Edmonton": (-113.4938, 53.5461),
    "Waterloo": (-80.5204, 43.4643),
    "Victoria": (-123.3656, 48.4284),
}
CITY_PROBE_RADIUS_M = 25000.0


# ------------------------------------------------------------------ utilities

def _atomic_write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp-{os.getpid()}-{threading.get_ident()}"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


def _ssl_context():
    # uv's bundled Python may not trust the system CA bundle used by the
    # StatCan endpoint; prefer the OS bundle when present.
    for cafile in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"):
        if os.path.exists(cafile):
            try:
                return ssl.create_default_context(cafile=cafile)
            except Exception:
                pass
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


_SSL_CTX = _ssl_context()
_USER_AGENT = "situation-monitor-canada/0.1 (prepare_rnf_2026)"


def _http_get(url, timeout=120, attempts=5):
    last = None
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={"User-Agent": _USER_AGENT, "Accept-Encoding": "gzip"},
            )
            with urllib.request.urlopen(req, context=_SSL_CTX, timeout=timeout) as res:
                return res.read(), res.headers.get("Content-Encoding", "")
        except Exception as exc:  # retry delays/timeouts/5xx/SSL blips
            last = exc
            if attempt == attempts:
                break
            delay = min(30.0, 1.5 * (2 ** (attempt - 1))) + random.random() * 0.5
            time.sleep(delay)
    raise RuntimeError(f"GET failed after {attempts} attempts: {url}: {last}")


def _decompress_body(raw, encoding):
    if raw[:2] == b"\x1f\x8b":
        return gzip.decompress(raw), True
    if encoding and "gzip" in encoding.lower():
        return gzip.decompress(raw), True
    return raw, False


def _api_url(path, params):
    q = "&".join(f"{k}={urllib.request.quote(str(v), safe='')}" for k, v in params.items())
    return f"{BASE_URL}/{path}?{q}"


def fetch_counts(rank, refresh=False):
    layer = rank - 1
    url = _api_url(f"{layer}/query", {"where": "1=1", "returnCountOnly": "true", "f": "json"})
    raw, enc = _http_get(url, timeout=90)
    plain, _ = _decompress_body(raw, enc)
    doc = json.loads(plain)
    if "count" not in doc:
        raise RuntimeError(f"rank {rank}: unexpected count response: {doc}")
    return int(doc["count"]), url


def page_url(rank, offset):
    layer = rank - 1
    fields = FIELDS_RANK5 if rank == 5 else FIELDS_SMALL
    return _api_url(
        f"{layer}/query",
        {
            "where": "1=1",
            "outFields": fields,
            "outSR": 3347,
            "returnGeometry": "true",
            "resultOffset": offset,
            "resultRecordCount": PAGE_SIZE,
            "orderByFields": "OBJECTID",
            "f": "geojson",
        },
    )


def fetch_page(rank, page_idx, count, cache_dir, refresh=False):
    """Fetch (or reuse) one 2000-feature page, cached gzipped + atomically."""
    rank_dir = os.path.join(cache_dir, f"rank{rank}")
    path = os.path.join(rank_dir, f"page_{page_idx:05d}.json.gz")
    if not refresh and os.path.exists(path) and os.path.getsize(path) > 0:
        return path, False, 0
    offset = page_idx * PAGE_SIZE
    expected = min(PAGE_SIZE, count - offset)
    if expected <= 0:
        raise RuntimeError(f"rank {rank}: page {page_idx} beyond count {count}")
    url = page_url(rank, offset)
    raw, enc = _http_get(url, timeout=120)
    plain, _ = _decompress_body(raw, enc)
    try:
        doc = json.loads(plain)
    except Exception as exc:
        raise RuntimeError(f"rank {rank} page {page_idx}: invalid JSON: {exc}") from exc
    feats = doc.get("features")
    if not isinstance(feats, list):
        raise RuntimeError(f"rank {rank} page {page_idx}: no features in response")
    if len(feats) != expected:
        raise RuntimeError(
            f"rank {rank} page {page_idx}: expected {expected} features, got {len(feats)}"
        )
    # Prefer the server's gzip bytes if it already compressed; otherwise gzip.
    if raw[:2] == b"\x1f\x8b":
        gz = raw
    elif enc and "gzip" in enc.lower():
        gz = raw if raw[:2] == b"\x1f\x8b" else gzip.compress(plain, compresslevel=6)
    else:
        gz = gzip.compress(plain, compresslevel=6)
    _atomic_write_bytes(path, gz)
    return path, True, len(gz)


def fetch_rank_pages(rank, count, cache_dir, workers=8, refresh=False):
    """Fetch all missing pages for a rank in parallel with retry/backoff."""
    npages = (count + PAGE_SIZE - 1) // PAGE_SIZE
    rank_dir = os.path.join(cache_dir, f"rank{rank}")
    os.makedirs(rank_dir, exist_ok=True)
    t0 = time.time()
    cached = 0
    to_fetch = []
    for idx in range(npages):
        path = os.path.join(rank_dir, f"page_{idx:05d}.json.gz")
        if not refresh and os.path.exists(path) and os.path.getsize(path) > 0:
            cached += 1
        else:
            to_fetch.append(idx)
    fetched_bytes = 0
    if to_fetch:
        print(
            f"  rank {rank}: fetching {len(to_fetch)}/{npages} pages "
            f"({cached} cached), {workers} workers ...",
            flush=True,
        )
        lock = threading.Lock()
        done = [0]
        start = time.time()

        def work(idx):
            _, was_fetched, size = fetch_page(rank, idx, count, cache_dir, refresh=refresh)
            with lock:
                done[0] += 1
                if done[0] % 50 == 0 or done[0] == len(to_fetch):
                    el = time.time() - start
                    rate = done[0] / el if el > 0 else 0.0
                    print(
                        f"    rank {rank} fetch {done[0]}/{len(to_fetch)} pages "
                        f"({rate:.1f}/s, {el:.0f}s elapsed)",
                        flush=True,
                    )
            return size if was_fetched else 0

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(work, i) for i in to_fetch]
            for fut in concurrent.futures.as_completed(futs):
                fetched_bytes += fut.result()
    fetch_seconds = time.time() - t0
    print(
        f"  rank {rank}: pages ready ({npages} total, {len(to_fetch)} fetched, "
        f"{fetched_bytes / 1e6:.2f} MB gz, {fetch_seconds:.1f}s)",
        flush=True,
    )
    return {
        "pages": npages,
        "pages_fetched": len(to_fetch),
        "pages_cached": cached,
        "fetched_gz_bytes": fetched_bytes,
        "fetch_seconds": round(fetch_seconds, 2),
    }


# ----------------------------------------------------------- geometry/labels

def lines_to_segment_vertices(geoms):
    """Interleaved vertex pairs (2 vertices per consecutive coordinate pair).
    Same expansion convention as prepare_land.lines_to_segment_vertices."""
    if len(geoms) == 0:
        return np.zeros((0, 2), dtype=np.float64), 0
    coords, idx = shapely.get_coordinates(geoms, return_index=True)
    if len(coords) < 2:
        return np.zeros((0, 2), dtype=np.float64), 0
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


def _usable(v):
    if v is None:
        return ""
    s = str(v).strip()
    if s.lower() in ("", "none", "unknown", "null", "nan"):
        return ""
    return s


_ROUTE_NUM_RE = re.compile(r"^\d+[A-Z]?$")


def road_label_text(name, rtype, direction):
    """Format an uppercase RNF road label from NAME, TYPE, DIR attributes.

    Examples:
        ("401", "HWY", None) -> "HWY 401"
        ("2", "RTE", None)    -> "RTE 2"
        ("Yonge", "ST", None) -> "YONGE ST"
        ("100", "AVE", "NW")  -> "100 AVE NW"
        ("Trans Canada", "HWY", None) -> "TRANS CANADA HWY"
    """
    name_u = " ".join(_usable(name).upper().split())
    rtype_u = " ".join(_usable(rtype).upper().split())
    dir_u = " ".join(_usable(direction).upper().split())
    if not name_u:
        return ""
    base = name_u
    if rtype_u:
        if rtype_u in ("HWY", "RTE", "ROUTE") and _ROUTE_NUM_RE.match(name_u):
            prefix = "HWY" if rtype_u == "HWY" else "RTE"
            base = f"{prefix} {name_u}"
        else:
            tokens = name_u.split()
            # avoid "MAIN ST ST" if NAME already ends with the type token
            if tokens and tokens[-1] == rtype_u:
                base = name_u
            else:
                base = f"{name_u} {rtype_u}"
    if dir_u:
        base = f"{base} {dir_u}"
    return base


def _extract_page(data, rank, need_attrs):
    """Parse one GeoJSON page into concatenated line coordinates + attrs.

    Returns dict with arrays/lists and counters.
    """
    feats = data.get("features") or []
    parts = []
    attrs = [] if need_attrs else None
    invalid_features = 0
    invalid_parts = 0
    extra_parts = 0
    rank_field_counts = {}
    for feat in feats:
        props = feat.get("properties") or {}
        rv = props.get("RANK")
        if rv is not None:
            rv = str(rv)
            rank_field_counts[rv] = rank_field_counts.get(rv, 0) + 1
        geom = feat.get("geometry")
        if not geom:
            invalid_features += 1
            continue
        gtype = geom.get("type")
        if gtype == "LineString":
            parts_geom = (geom.get("coordinates"),)
        elif gtype == "MultiLineString":
            parts_geom = tuple(geom.get("coordinates") or ())
        else:
            invalid_features += 1
            continue
        attr = None
        if need_attrs:
            attr = (
                props.get("NAME"),
                props.get("TYPE"),
                props.get("DIR"),
            )
        valid_here = 0
        for part in parts_geom:
            if not part or len(part) < 2:
                invalid_parts += 1
                continue
            try:
                arr = np.asarray(part, dtype=np.float64)
            except Exception:
                invalid_parts += 1
                continue
            if arr.ndim != 2 or arr.shape[1] < 2:
                invalid_parts += 1
                continue
            parts.append(arr[:, :2])
            if need_attrs:
                attrs.append(attr)
            valid_here += 1
        if valid_here == 0:
            invalid_features += 1
        elif valid_here > 1:
            extra_parts += valid_here - 1
    if not parts:
        return {
            "parts": [],
            "attrs": attrs if need_attrs else None,
            "invalid_features": invalid_features,
            "invalid_parts": invalid_parts,
            "extra_parts": extra_parts,
            "nonfinite_parts": 0,
            "rank_field_counts": rank_field_counts,
            "features": len(feats),
        }
    allc = np.concatenate(parts, axis=0)
    lens = np.array([len(p) for p in parts], dtype=np.int64)
    nonfinite_parts = 0
    if not np.isfinite(allc).all():
        # Rare fallback: drop line parts containing non-finite coordinates.
        keep_parts = []
        starts = np.concatenate(([0], np.cumsum(lens)[:-1]))
        for i, (s, ln) in enumerate(zip(starts, lens)):
            seg = allc[s:s + ln]
            if np.isfinite(seg).all():
                keep_parts.append(i)
            else:
                nonfinite_parts += 1
        if nonfinite_parts:
            if not keep_parts:
                allc = np.zeros((0, 2), dtype=np.float64)
                lens = np.zeros((0,), dtype=np.int64)
                parts = []
                if need_attrs:
                    attrs = []
            else:
                new_parts = [parts[i] for i in keep_parts]
                parts = new_parts
                allc = np.concatenate(parts, axis=0)
                lens = np.array([len(p) for p in parts], dtype=np.int64)
                if need_attrs:
                    attrs = [attrs[i] for i in keep_parts]
    return {
        "parts": parts,
        "allc": allc,
        "lens": lens,
        "attrs": attrs if need_attrs else None,
        "invalid_features": invalid_features,
        "invalid_parts": invalid_parts,
        "extra_parts": extra_parts,
        "nonfinite_parts": nonfinite_parts,
        "rank_field_counts": rank_field_counts,
        "features": len(feats),
    }


def _write_bin_header(fh, n_vertices):
    fh.seek(0)
    fh.write(struct.pack("<4sBBHII", b"SMCG", 1, SMCG_KIND_ROADS, 0, int(n_vertices), 0))


def process_rank(rank, cache_dir, out_dir):
    """Stream cached pages for one rank into derived/rnf/rankN.bin + label
    candidates, returning per-rank stats."""
    t0 = time.time()
    rank_dir = os.path.join(cache_dir, f"rank{rank}")
    count_path = os.path.join(rank_dir, "count.json")
    count_doc = json.load(open(count_path, encoding="utf-8"))
    count = int(count_doc["count"])
    npages = (count + PAGE_SIZE - 1) // PAGE_SIZE
    need_attrs = rank in LABEL_RANKS
    out_path = os.path.join(out_dir, f"rank{rank}.bin")
    tmp_path = f"{out_path}.tmp-{os.getpid()}"
    os.makedirs(out_dir, exist_ok=True)

    stats = {
        "rank": rank,
        "layer": rank - 1,
        "layer_name": LAYER_NAMES[rank],
        "source_url": BASE_URL,
        "source_layer_url": f"{BASE_URL}/{rank - 1}",
        "expected_source_count": EXPECTED_COUNTS[rank],
        "source_count": count,
        "pages": npages,
        "source_features": 0,
        "source_line_parts": 0,
        "multi_part_extra": 0,
        "invalid_features": 0,
        "invalid_line_parts": 0,
        "nonfinite_parts_dropped": 0,
        "outside_extent_dropped": 0,
        "crossing_clipped_parts": 0,
        "clipped_output_parts": 0,
        "clipping_dropped_parts": 0,
        "after_clip_parts": 0,
        "degenerate_dropped": 0,
        "kept_lines": 0,
        "points_before_simplify": 0,
        "points_after_simplify": 0,
        "segments": 0,
        "vertices": 0,
        "f32_collapsed_segments": 0,
        "length_km": 0.0,
        "bounds": None,
        "label_candidates": 0,
        "rank_field_counts": {},
        "emitted_to": os.path.basename(out_path),
    }
    map_box = box(*MAP_EXTENT)
    eps = 1e-6
    minx, miny, maxx, maxy = MAP_EXTENT

    label_cands = []
    text_cache = {}
    bounds_acc = [math.inf, math.inf, -math.inf, -math.inf]
    total_vertices_written = 0
    total_segments_written = 0
    total_after_clip = 0

    out_fh = open(tmp_path, "wb")
    out_fh.write(b"\x00" * 16)  # placeholder header
    try:
        for page_idx in range(npages):
            page_path = os.path.join(rank_dir, f"page_{page_idx:05d}.json.gz")
            with gzip.open(page_path, "rb") as fh:
                data = json.loads(fh.read())
            ext = _extract_page(data, rank, need_attrs)
            stats["source_features"] += ext["features"]
            stats["invalid_features"] += ext["invalid_features"]
            stats["invalid_line_parts"] += ext["invalid_parts"]
            stats["nonfinite_parts_dropped"] += ext["nonfinite_parts"]
            stats["multi_part_extra"] += ext["extra_parts"]
            for k, v in ext["rank_field_counts"].items():
                stats["rank_field_counts"][k] = stats["rank_field_counts"].get(k, 0) + v
            if not ext["parts"]:
                if page_idx and page_idx % 100 == 0:
                    print(f"    rank {rank}: processed {page_idx}/{npages} pages ...", flush=True)
                continue
            allc = ext["allc"]
            lens = ext["lens"]
            attrs = ext["attrs"]
            source_parts = len(lens)
            stats["source_line_parts"] += source_parts
            stats["points_before_simplify"] += int(lens.sum())

            # EPSG:3347 -> origin-relative app LCC map space
            allc[:, 0] = allc[:, 0] - ORIGIN_X
            allc[:, 1] = allc[:, 1] - ORIGIN_Y
            idx = np.repeat(np.arange(source_parts, dtype=np.int64), lens)
            geoms = shapely.linestrings(allc, indices=idx)

            # Clip/filter to app MAP_EXTENT (RNF is Canada-only, so normally
            # everything is already inside; crossing lines are clipped).
            b = shapely.bounds(geoms)
            inside = (
                (b[:, 0] >= minx - eps)
                & (b[:, 1] >= miny - eps)
                & (b[:, 2] <= maxx + eps)
                & (b[:, 3] <= maxy + eps)
            )
            outside = (b[:, 2] < minx - eps) | (b[:, 0] > maxx + eps) | (b[:, 3] < miny - eps) | (b[:, 1] > maxy + eps)
            crossing = ~inside & ~outside
            if outside.any() or crossing.any():
                new_geoms = []
                new_attrs = [] if need_attrs else None
                n_out = int(outside.sum())
                n_cross = int(crossing.sum())
                stats["outside_extent_dropped"] += n_out
                stats["crossing_clipped_parts"] += n_cross
                for j in range(len(geoms)):
                    if inside[j]:
                        new_geoms.append(geoms[j])
                        if need_attrs:
                            new_attrs.append(attrs[j])
                    elif crossing[j]:
                        inter = shapely.intersection(geoms[j], map_box)
                        subs = []
                        if inter is not None and not inter.is_empty:
                            if isinstance(inter, LineString):
                                subs = [inter]
                            elif hasattr(inter, "geoms"):
                                subs = [g for g in inter.geoms if isinstance(g, LineString)]
                        if not subs:
                            stats["clipping_dropped_parts"] += 1
                        else:
                            for sg in subs:
                                if len(sg.coords) >= 2:
                                    new_geoms.append(sg)
                                    stats["clipped_output_parts"] += 1
                                    if need_attrs:
                                        new_attrs.append(attrs[j])
                geoms = new_geoms
                if need_attrs:
                    attrs = new_attrs
                if len(geoms) == 0:
                    continue
                after_clip = len(geoms)
            else:
                after_clip = len(geoms)
            stats["after_clip_parts"] += after_clip
            total_after_clip += after_clip

            simp = shapely.simplify(geoms, tolerance=SIMPLIFY_TOLERANCE_M, preserve_topology=False)
            lengths = shapely.length(simp)
            valid = np.isfinite(lengths) & (lengths > MIN_LINE_LENGTH_M)
            n_valid = int(valid.sum())
            n_degen = after_clip - n_valid
            stats["degenerate_dropped"] += n_degen
            if n_valid == 0:
                if page_idx and page_idx % 100 == 0:
                    print(f"    rank {rank}: processed {page_idx}/{npages} pages ...", flush=True)
                continue
            if n_valid != len(simp):
                valid_idx = np.flatnonzero(valid)
                simp = simp[valid]
                lengths = lengths[valid]
                if need_attrs:
                    attrs = [attrs[i] for i in valid_idx]
            stats["kept_lines"] += n_valid
            stats["points_after_simplify"] += int(shapely.get_num_coordinates(simp).sum())
            stats["length_km"] += float(lengths.sum()) / 1000.0

            # Label candidates computed from simplified kept lines (ranks 1..4)
            if need_attrs and n_valid:
                cand_mask = lengths >= LABEL_MIN_LEN_M
                if cand_mask.any():
                    cg = simp[cand_mask]
                    cl = lengths[cand_mask]
                    c_idx = np.flatnonzero(cand_mask)
                    half = cl * 0.5
                    mids = shapely.line_interpolate_point(cg, half, normalized=False)
                    delta = np.minimum(25.0, cl * 0.1)
                    p_a = shapely.line_interpolate_point(cg, np.maximum(0.0, half - delta), normalized=False)
                    p_b = shapely.line_interpolate_point(cg, np.minimum(cl, half + delta), normalized=False)
                    mc = shapely.get_coordinates(mids)
                    ac = shapely.get_coordinates(p_a)
                    bc = shapely.get_coordinates(p_b)
                    angles = np.degrees(np.arctan2(bc[:, 1] - ac[:, 1], bc[:, 0] - ac[:, 0]))
                    angles = ((angles + 90.0) % 180.0) - 90.0
                    angles = np.where(angles <= -90.0, angles + 180.0, angles)
                    for k in range(len(c_idx)):
                        a_tuple = attrs[int(c_idx[k])]
                        txt = text_cache.get(a_tuple)
                        if txt is None:
                            txt = road_label_text(*a_tuple)
                            text_cache[a_tuple] = txt
                        if not txt:
                            continue
                        x = round(float(mc[k, 0]), 1)
                        y = round(float(mc[k, 1]), 1)
                        ang = round(float(angles[k]), 1)
                        if ang <= -90.0:
                            ang = 90.0
                        L = int(round(float(cl[k])))
                        label_cands.append((txt, x, y, ang, L))

            # Expand simplified lines to interleaved segment vertex pairs.
            verts, segs = lines_to_segment_vertices(simp)
            if len(verts):
                v32 = verts.astype(np.float32)
                a_v = v32[0::2]
                b_v = v32[1::2]
                keep = (a_v[:, 0] != b_v[:, 0]) | (a_v[:, 1] != b_v[:, 1])
                n_collapsed = int((~keep).sum())
                if n_collapsed:
                    stats["f32_collapsed_segments"] += n_collapsed
                    v32 = v32[np.repeat(keep, 2)]
                if len(v32):
                    arr = np.empty(
                        len(v32),
                        dtype=[("x", "<f4"), ("y", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1"), ("a", "u1")],
                    )
                    arr["x"] = v32[:, 0]
                    arr["y"] = v32[:, 1]
                    arr["r"] = ROAD_LINE[0]
                    arr["g"] = ROAD_LINE[1]
                    arr["b"] = ROAD_LINE[2]
                    arr["a"] = ROAD_ALPHA
                    out_fh.write(arr.tobytes())
                    total_vertices_written += len(v32)
                    total_segments_written += len(v32) // 2
                    bounds_acc[0] = min(bounds_acc[0], float(v32[:, 0].min()))
                    bounds_acc[1] = min(bounds_acc[1], float(v32[:, 1].min()))
                    bounds_acc[2] = max(bounds_acc[2], float(v32[:, 0].max()))
                    bounds_acc[3] = max(bounds_acc[3], float(v32[:, 1].max()))

            if page_idx and page_idx % 100 == 0:
                el = time.time() - t0
                print(
                    f"    rank {rank}: processed {page_idx}/{npages} pages, "
                    f"{stats['kept_lines']:,} lines, {total_segments_written:,} segs, {el:.0f}s",
                    flush=True,
                )
        _write_bin_header(out_fh, total_vertices_written)
    finally:
        out_fh.close()
    os.replace(tmp_path, out_path)

    stats["segments"] = total_segments_written
    stats["vertices"] = total_vertices_written
    stats["label_candidates"] = len(label_cands)
    stats["bounds"] = (
        [round(v, 2) for v in bounds_acc] if total_vertices_written else None
    )
    stats["process_seconds"] = round(time.time() - t0, 2)
    stats["processed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # Accounting check: source features -> line parts -> clipped -> kept
    expected_parts = (
        stats["source_features"]
        - stats["invalid_features"]
        + stats["multi_part_extra"]
        - stats["invalid_line_parts"]
        - stats["nonfinite_parts_dropped"]
    )
    if expected_parts != stats["source_line_parts"]:
        # source_line_parts counts only usable parts; report both explicitly
        stats["accounting_note"] = (
            f"usable line parts {stats['source_line_parts']} vs feature-derived {expected_parts}"
        )
    expected_after_clip = (
        stats["source_line_parts"]
        - stats["outside_extent_dropped"]
        - stats["crossing_clipped_parts"]
        + stats["clipped_output_parts"]
    )
    stats["after_clip_parts_from_balance"] = expected_after_clip
    stats["kept_plus_degenerate"] = stats["kept_lines"] + stats["degenerate_dropped"]
    # Clipping can split lines; clipped_output_parts already expanded.
    if expected_after_clip != stats["after_clip_parts"]:
        stats["after_clip_balance_mismatch"] = {
            "expected": expected_after_clip,
            "actual": stats["after_clip_parts"],
            "clipped_split_extra": stats["clipped_output_parts"] - stats["crossing_clipped_parts"],
        }
    stats["f32_smoothing_note"] = (
        "SMCG header vertices are stored as float32; float64->float32 rounding can merge "
        "sub-decimetre segments, which are dropped (f32_collapsed_segments)."
    )

    # Persist per-rank stats + label candidates in the cache dir for later
    # manifest/label rebuilds (e.g. --rank 5 after ranks 1..4).
    _atomic_write_bytes(
        os.path.join(rank_dir, "stats.json"),
        json.dumps(stats, indent=2, ensure_ascii=False).encode("utf-8"),
    )
    if need_attrs:
        cand_path = os.path.join(rank_dir, "label_candidates.json.gz")
        payload = json.dumps(label_cands, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        _atomic_write_bytes(cand_path, gzip.compress(payload, compresslevel=6))

    print(
        f"  rank {rank}: {stats['source_features']:,} source features -> "
        f"{stats['kept_lines']:,} lines, {stats['segments']:,} segments, "
        f"{stats['vertices']:,} vertices, {stats['length_km']:.0f} km, "
        f"{os.path.getsize(out_path) / 1e6:.2f} MB "
        f"({stats['degenerate_dropped']} degenerate dropped, "
        f"{stats['f32_collapsed_segments']} f32-collapsed segs)",
        flush=True,
    )
    return stats


# --------------------------------------------------------------- label merge

def build_road_labels(cache_dir, out_dir):
    """Merge cached per-rank label candidates (ranks 1..4), dedupe same text
    within LABEL_DEDUPE_M keeping the longest arc (same algorithm as
    prepare_land.build_roads), and write road_labels.json."""
    cands = []
    by_rank = {}
    source_ranks = []
    for rank in LABEL_RANKS:
        p = os.path.join(cache_dir, f"rank{rank}", "label_candidates.json.gz")
        if not os.path.exists(p) or os.path.getsize(p) == 0:
            continue
        with gzip.open(p, "rb") as fh:
            items = json.loads(fh.read())
        source_ranks.append(rank)
        by_rank[str(rank)] = len(items)
        for it in items:
            cands.append(tuple(it))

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
    payload = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    path = os.path.join(out_dir, "road_labels.json")
    changed = True
    if os.path.exists(path) and os.path.getsize(path) == len(payload):
        with open(path, "rb") as fh:
            changed = fh.read() != payload
    if changed:
        _atomic_write_bytes(path, payload)
    meta = {
        "count": len(kept),
        "candidate_arcs": len(cands),
        "deduped": len(cands) - len(kept),
        "source_ranks": source_ranks,
        "candidates_by_rank": by_rank,
        "min_length_m": LABEL_MIN_LEN_M,
        "dedupe_radius_m": LABEL_DEDUPE_M,
        "changed": changed,
    }
    print(
        f"road_labels.json: {len(kept):,} labels from {len(cands):,} candidate arcs "
        f"(ranks {source_ranks}; {len(cands) - len(kept):,} deduped)",
        flush=True,
    )
    return meta


# ------------------------------------------------------------------ compress

def compress_files(paths):
    if not paths:
        return
    node = shutil.which("node")
    if not node:
        raise RuntimeError("node not found; cannot run compress_files.mjs")
    cmd = [node, COMPRESS_SCRIPT] + [os.path.abspath(p) for p in paths]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.stdout.strip():
        print(res.stdout.strip(), flush=True)
    if res.returncode != 0:
        print(res.stderr.strip(), file=sys.stderr, flush=True)
        raise RuntimeError(f"compress_files.mjs failed ({res.returncode})")


def _file_sizes(path):
    out = {"bytes": os.path.getsize(path) if os.path.exists(path) else None}
    for ext in ("br", "gz"):
        sib = f"{path}.{ext}"
        out[f"{ext}_bytes"] = os.path.getsize(sib) if os.path.exists(sib) and os.path.getsize(sib) > 0 else None
    return out


# ---------------------------------------------------------------- validation

def _read_smcg_header_and_vertices(path):
    with open(path, "rb") as fh:
        raw = fh.read()
    magic, version, kind, flags, nverts, extra = struct.unpack("<4sBBHII", raw[:16])
    header = {
        "magic": magic.decode("ascii", "replace"),
        "version": version,
        "kind": kind,
        "flags": flags,
        "n_vertices": nverts,
        "extra": extra,
        "file_bytes": len(raw),
        "payload_bytes": len(raw) - 16,
        "size_ok": len(raw) == 16 + 12 * nverts,
        "n_even": nverts % 2 == 0,
    }
    arr = np.frombuffer(raw, dtype=[("x", "<f4"), ("y", "<f4"), ("r", "u1"), ("g", "u1"), ("b", "u1"), ("a", "u1")], offset=16)
    return header, arr


def validate_outputs(out_dir, cache_dir, label_meta):
    result = {"checks": {}, "city_probes": {}, "ranks": {}}
    checks = result["checks"]
    all_ok = True
    files = []
    xmin, ymin, xmax, ymax = MAP_EXTENT
    pad = 2.0  # tolerate float32 rounding at the extent boundary
    # city centers in map space via prepare_land LCC formula
    centers = {}
    for name, (lon, lat) in CITY_PROBES.items():
        cx, cy = project_lonlat(np.array([lon]), np.array([lat]))
        centers[name] = (float(cx[0]), float(cy[0]))

    for rank in range(1, 6):
        path = os.path.join(out_dir, f"rank{rank}.bin")
        if not os.path.exists(path):
            continue
        hdr, arr = _read_smcg_header_and_vertices(path)
        n = hdr["n_vertices"]
        x = arr["x"].astype(np.float64)
        y = arr["y"].astype(np.float64)
        finite = bool(np.isfinite(x).all() and np.isfinite(y).all())
        color_ok = bool((arr["r"] == ROAD_LINE[0]).all() and (arr["g"] == ROAD_LINE[1]).all() and (arr["b"] == ROAD_LINE[2]).all() and (arr["a"] == ROAD_ALPHA).all()) if n else False
        in_extent = bool((x >= xmin - pad).all() and (x <= xmax + pad).all() and (y >= ymin - pad).all() and (y <= ymax + pad).all()) if n else False
        # no zero-length segments after float32 encoding
        a = arr[0::2]
        b = arr[1::2]
        nonzero_seg = bool(((a["x"] != b["x"]) | (a["y"] != b["y"])).all()) if n else False
        stats = None
        sp = os.path.join(cache_dir, f"rank{rank}", "stats.json")
        if os.path.exists(sp):
            stats = json.load(open(sp, encoding="utf-8"))
        expected_vertices = int(stats["vertices"]) if stats else None
        expected_segments = int(stats["segments"]) if stats else None
        header_ok = bool(
            hdr["magic"] == "SMCG"
            and hdr["version"] == 1
            and hdr["kind"] == SMCG_KIND_ROADS
            and hdr["flags"] == 0
            and hdr["extra"] == 0
            and n > 0
            and hdr["size_ok"]
            and hdr["n_even"]
        )
        counts_match = bool(
            stats
            and n == expected_vertices
            and n // 2 == expected_segments
            and expected_vertices == 2 * expected_segments
            and stats["source_count"] == stats["source_features"]
            and stats["source_features"] == EXPECTED_COUNTS[rank]
            and stats["kept_lines"] + stats["degenerate_dropped"] == stats["after_clip_parts"]
            and stats["after_clip_parts"]
            == stats["source_line_parts"]
            - stats["outside_extent_dropped"]
            - stats["crossing_clipped_parts"]
            + stats["clipped_output_parts"]
        )
        source_vs_emitted = None
        if stats:
            source_vs_emitted = {
                "source_features_expected": EXPECTED_COUNTS[rank],
                "source_features_api": stats["source_count"],
                "source_features_parsed": stats["source_features"],
                "source_line_parts": stats["source_line_parts"],
                "invalid_features_dropped": stats["invalid_features"],
                "multi_part_extra": stats["multi_part_extra"],
                "invalid_line_parts_dropped": stats["invalid_line_parts"],
                "nonfinite_parts_dropped": stats["nonfinite_parts_dropped"],
                "outside_extent_dropped": stats["outside_extent_dropped"],
                "clipping_split_extra": stats["clipped_output_parts"] - stats["crossing_clipped_parts"],
                "after_clip_parts": stats["after_clip_parts"],
                "emitted_lines": stats["kept_lines"],
                "degenerate_dropped": stats["degenerate_dropped"],
                "f32_collapsed_segments_dropped": stats["f32_collapsed_segments"],
                "emitted_segments": stats["segments"],
                "emitted_vertices": stats["vertices"],
                "parsed_smcg_vertices": n,
                "parsed_smcg_segments": n // 2,
                "balance_ok": counts_match,
            }
        rank_ok = bool(header_ok and finite and color_ok and in_extent and nonzero_seg and counts_match)
        all_ok = all_ok and rank_ok
        result["ranks"][str(rank)] = {
            "file": f"rank{rank}.bin",
            "header_ok": header_ok,
            "finite": finite,
            "color_ok": color_ok,
            "within_map_extent": in_extent,
            "no_zero_length_segments": nonzero_seg,
            "source_and_counts_match": counts_match,
            "source_vs_emitted": source_vs_emitted,
            "n_vertices": n,
            "segments": n // 2,
            "bounds": [round(float(x.min()), 2), round(float(y.min()), 2), round(float(x.max()), 2), round(float(y.max()), 2)] if n else None,
            "ok": rank_ok,
        }
        # city probes: vertex/segment-midpoint counts within radius
        probes = {}
        for name, (cx, cy) in centers.items():
            dx = x - cx
            dy = y - cy
            vmask = (dx * dx + dy * dy) <= CITY_PROBE_RADIUS_M ** 2
            mx = (x[0::2] + x[1::2]) * 0.5
            my = (y[0::2] + y[1::2]) * 0.5
            mdx = mx - cx
            mdy = my - cy
            smask = (mdx * mdx + mdy * mdy) <= CITY_PROBE_RADIUS_M ** 2
            probes[name] = {
                "vertices_within_25km": int(vmask.sum()),
                "segments_midpoint_within_25km": int(smask.sum()),
            }
        result["city_probes"][f"rank{rank}"] = probes
        files.append(path)
        del arr

    # Label validation
    label_path = os.path.join(out_dir, "road_labels.json")
    labels_ok = False
    label_info = {}
    if os.path.exists(label_path):
        doc = json.load(open(label_path, encoding="utf-8"))
        labs = doc.get("labels", [])
        keys_ok = all(
            set(l.keys()) == {"text", "x", "y", "angle", "length"}
            for l in labs
        )
        types_ok = all(
            isinstance(l["text"], str)
            and l["text"].strip() != ""
            and l["text"] == l["text"].upper()
            and isinstance(l["x"], (int, float))
            and isinstance(l["y"], (int, float))
            and isinstance(l["angle"], (int, float))
            and isinstance(l["length"], int)
            and l["length"] >= LABEL_MIN_LEN_M
            for l in labs
        )
        in_bounds = all(
            xmin <= l["x"] <= xmax and ymin <= l["y"] <= ymax
            for l in labs
        )
        no_dup_text = not any("·" in l["text"] for l in labs)
        labels_ok = bool(
            doc.get("count") == len(labs)
            and len(labs) > 0
            and keys_ok
            and types_ok
            and in_bounds
            and no_dup_text
        )
        texts = [l["text"] for l in labs]
        label_info = {
            "count": len(labs),
            "doc_count_matches": doc.get("count") == len(labs),
            "keys_ok": keys_ok,
            "types_ok": types_ok,
            "within_map_extent": in_bounds,
            "no_dot_restated_duplicates": no_dup_text,
            "sample_texts": sorted(set(texts))[:5],
            "has_hwy_401": "HWY 401" in set(texts),
            "has_route_style": any(t.startswith(("HWY ", "RTE ")) for t in texts),
        }
        files.append(label_path)
        del doc, labs
    all_ok = all_ok and labels_ok
    checks["labels_ok"] = labels_ok
    result["labels"] = label_info

    # Sibling freshness (.br/.gz newer than raw, present & non-empty)
    siblings = {}
    for path in files:
        ok = True
        sizes = {}
        for ext in ("br", "gz"):
            sib = f"{path}.{ext}"
            exists = os.path.exists(sib) and os.path.getsize(sib) > 0
            fresh = exists and os.path.getmtime(sib) >= os.path.getmtime(path) - 1e-6
            ok = ok and fresh
            sizes[ext] = os.path.getsize(sib) if exists else None
        siblings[os.path.basename(path)] = {"fresh": ok, **sizes}
        if not ok:
            all_ok = False
    checks["siblings_fresh"] = siblings

    # City probe assertions.  Note StatCan's RNF RANK is a hierarchy, not a
    # uniform coverage grid: rank 1 has no arcs near some cities (e.g. Toronto
    # 400-series freeways such as Hwy 401 are RANK 2 in this release), so
    # require roads near every city at the highest available detail rank
    # (rank 5 / rank 4 local+arterial coverage) and report per-rank counts.
    ranks_present = sorted(int(k) for k in result["ranks"].keys())
    probe_ok = True
    if ranks_present:
        detail_rank = 5 if 5 in ranks_present else (4 if 4 in ranks_present else max(ranks_present))
        if detail_rank >= 2:
            detail_probes = result["city_probes"][f"rank{detail_rank}"]
            for city, counts in detail_probes.items():
                if counts["vertices_within_25km"] <= 0 or counts["segments_midpoint_within_25km"] <= 0:
                    probe_ok = False
    checks["city_probes_have_roads"] = probe_ok
    all_ok = all_ok and probe_ok

    # Optional map-space alignment check against the legacy roads.bin (if the
    # old layer is still present): sample legacy road vertices in city probe
    # discs and measure nearest-RNF vertex distance.
    legacy_path = os.path.join(os.path.dirname(out_dir), "roads.bin")
    align = {}
    align_ok = True
    rnf_points = []
    for rank in range(1, 6):
        p = os.path.join(out_dir, f"rank{rank}.bin")
        if not os.path.exists(p):
            continue
        _, arr = _read_smcg_header_and_vertices(p)
        step = max(1, len(arr) // 200000)
        rnf_points.append(np.column_stack((arr["x"][::step], arr["y"][::step])).astype(np.float64))
    if rnf_points:
        rnf_pts = np.concatenate(rnf_points, axis=0)
        if os.path.exists(legacy_path) and os.path.getsize(legacy_path) > 16:
            try:
                lh, larr = _read_smcg_header_and_vertices(legacy_path)
                lpts = np.column_stack((larr["x"], larr["y"])).astype(np.float64)
                for name, (cx, cy) in centers.items():
                    om = ((lpts[:, 0] - cx) ** 2 + (lpts[:, 1] - cy) ** 2) <= (CITY_PROBE_RADIUS_M ** 2)
                    sel = lpts[om]
                    if len(sel) == 0:
                        continue
                    if len(sel) > 150:
                        sel = sel[np.linspace(0, len(sel) - 1, 150).astype(int)]
                    # RNF candidates in same disc
                    rm = ((rnf_pts[:, 0] - cx) ** 2 + (rnf_pts[:, 1] - cy) ** 2) <= (CITY_PROBE_RADIUS_M ** 2)
                    cand = rnf_pts[rm]
                    if len(cand) == 0:
                        continue
                    # nearest RNF (sampled up to 20k points) for each legacy sample
                    if len(cand) > 20000:
                        cand = cand[:: max(1, len(cand) // 20000)]
                    d2 = ((sel[:, None, :] - cand[None, :, :]) ** 2).sum(axis=2)
                    nearest = np.sqrt(d2.min(axis=1))
                    med = float(np.median(nearest))
                    align[name] = {
                        "legacy_samples": int(len(sel)),
                        "rnf_candidates": int(len(cand)),
                        "median_nearest_m": round(med, 2),
                        "p90_nearest_m": round(float(np.percentile(nearest, 90)), 2),
                    }
                    if med > 150.0:
                        align_ok = False
                result["basemap_alignment"] = align
                # Only enforce as a pass/fail check when enough ranks are
                # present (partial --rank runs of sparse ranks would not
                # sample every city's road network).
                if ranks_present and max(ranks_present) >= 4 and len(ranks_present) >= 4:
                    checks["basemap_alignment_with_old_roads"] = align_ok
                    all_ok = all_ok and align_ok
                else:
                    checks["basemap_alignment_with_old_roads"] = {
                        "skipped_partial_ranks": ranks_present,
                        "median_nearest_m": {k: v.get("median_nearest_m") for k, v in align.items()},
                    }
            except Exception as exc:
                result["basemap_alignment"] = {"error": str(exc)}
        else:
            result["basemap_alignment"] = {"note": "legacy roads.bin not present; skipped cross-check"}

    # Nearest RNF vertex to city centres (projection alignment sanity)
    centre_dist = {}
    for name, (cx, cy) in centers.items():
        d2 = (rnf_pts[:, 0] - cx) ** 2 + (rnf_pts[:, 1] - cy) ** 2
        centre_dist[name] = round(float(math.sqrt(float(d2.min()))), 1) if len(rnf_pts) else None
    result["city_center_nearest_rnf_vertex_m"] = centre_dist
    if ranks_present and max(ranks_present) >= 2:
        near_ok = all(v is not None and v < 2000.0 for v in centre_dist.values())
        checks["city_centers_near_rnf"] = near_ok
        all_ok = all_ok and near_ok
    else:
        checks["city_centers_near_rnf"] = {
            "skipped_partial_ranks": ranks_present,
            "nearest_m": centre_dist,
        }

    result["passed"] = bool(all_ok)
    result["smcg_line_count_note"] = (
        "SMCG kind 11 line buffers store flat segment vertex pairs (no line grouping), "
        "so per-rank emitted line counts are recorded from page processing in source_vs_emitted; "
        "parsed SMCG header vertices/segments are checked exactly against them."
    )
    return result


# ------------------------------------------------------------------- manifest

def build_manifest(cache_dir, out_dir, label_meta, validation):
    ranks = {}
    totals = {
        "source_features": 0,
        "kept_lines": 0,
        "segments": 0,
        "vertices": 0,
        "bytes": 0,
        "br_bytes": 0,
        "gz_bytes": 0,
    }
    for rank in range(1, 6):
        bin_path = os.path.join(out_dir, f"rank{rank}.bin")
        stats_path = os.path.join(cache_dir, f"rank{rank}", "stats.json")
        if not os.path.exists(bin_path):
            continue
        if os.path.exists(stats_path):
            stats = json.load(open(stats_path, encoding="utf-8"))
        else:
            stats = {"rank": rank, "note": "stats.json missing"}
        sizes = _file_sizes(bin_path)
        entry = dict(stats)
        entry["file"] = os.path.basename(bin_path)
        entry["bytes"] = sizes["bytes"]
        entry["br_bytes"] = sizes["br_bytes"]
        entry["gz_bytes"] = sizes["gz_bytes"]
        ranks[str(rank)] = entry
        for k in ("source_features", "kept_lines", "segments", "vertices"):
            totals[k] += int(entry.get(k) or 0)
        for k in ("bytes", "br_bytes", "gz_bytes"):
            totals[k] += int(entry.get(k) or 0)

    label_path = os.path.join(out_dir, "road_labels.json")
    lsizes = _file_sizes(label_path)
    val_ranks = validation.get("ranks", {})
    manifest = {
        "layer": "roads",
        "dataset": "Statistics Canada 2026 Census Road Network File (RNF)",
        "service_variant": "detailed Road_Network_File (not Generalized_Road_Network_File)",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": {
            "name": "2026 Census Road Network File (RNF)",
            "provider": "Statistics Canada",
            "service_url": BASE_URL,
            "layer_urls": {str(r): f"{BASE_URL}/{r - 1}" for r in range(1, 6)},
            "layer_names": {str(r): LAYER_NAMES[r] for r in range(1, 6)},
            "generalized_service_url": GENERALIZED_URL,
            "generalized_service_used": False,
            "service_variant_note": (
                "Uses the detailed Road_Network_File service for full geometric fidelity; "
                "Generalized_Road_Network_File has identical feature counts but slightly simplified geometry."
            ),
            "licence": "Open Government Licence - Canada",
            "licence_url": "https://open.canada.ca/en/open-government-licence-canada",
            "credit": "Statistics Canada, 2026 Road Network File",
            "source_crs": "EPSG:3347 (NAD83 / Statistics Canada Lambert)",
            "api": {
                "query_format": "f=geojson",
                "out_sr": 3347,
                "page_size": PAGE_SIZE,
                "pagination": "resultOffset / resultRecordCount, orderByFields=OBJECTID",
                "max_record_count": 2000,
                "fields_ranks_1_4": FIELDS_SMALL,
                "fields_rank_5": FIELDS_RANK5,
                "raw_cache": cache_dir,
                "raw_cache_note": "gzipped raw REST pages cached outside repo (gitignored /tmp cache)",
            },
        },
        "map_space": {
            "crs": "origin-relative Elections Canada 2025 LCC map space (same as prepare_land.py / elections / land_fill / base map)",
            "origin": {"x": ORIGIN_X, "y": ORIGIN_Y},
            "units": "metres",
            "transform": "EPSG:3347 absolute coordinates + (-ORIGIN_X, -ORIGIN_Y) == prepare_land.project_xy(lon, lat)",
            "app_lcc_constants": {
                "A": A, "F": F, "LAT0_deg": 63.390675, "LON0_deg": -91.86666666666666,
                "LAT1_deg": 49.0, "LAT2_deg": 77.0, "FE": FE, "FN": FN,
                "ORIGIN_X": ORIGIN_X, "ORIGIN_Y": ORIGIN_Y,
            },
            "map_extent": MAP_EXTENT,
            "clip_filter": "geometries clipped/filtered to MAP_EXTENT (RNF Canada-only: nothing outside in practice)",
        },
        "fields_mapping": {
            "OBJECTID": "ArcGIS OID, pagination/order key (also GeoJSON feature id)",
            "Shape": "source polyline geometry (EPSG:3347) -> map-space simplified line segments",
            "NGD_UID": "source National Geographic Database identifier (cached for context; not emitted)",
            "NAME": "road name; uppercase + TYPE + DIR to form road label text (ranks 1..4)",
            "TYPE": "road type code (ST, AVE, RD, HWY, RTE, ...); uppercase suffix or HWY/RTE prefix with numeric name",
            "DIR": "direction suffix (N/S/E/W/NE/...); uppercase label suffix",
            "RANK": "1..5 (must equal layer index + 1); selects per-rank output buffer",
            "CLASS": "source road class code; cached for context, not labelled/emitted",
            "AFL_VAL/ATL_VAL/AFR_VAL/ATR_VAL": "address range fields present in service metadata (not fetched/used)",
            "PARITY_L/PARITY_R": "address parity fields (not fetched/used)",
            "CSDDGUID_L/CSDUID_L/CSDNAME_L/CSDTYPE_L and _R": "census subdivision left/right context (left cached: CSDUID_L, CSDNAME_L, CSDTYPE_L; right not fetched)",
            "PRDGUID_L/PRUID_L/PRNAME_L and _R": "province/territory left/right context (left cached: PRUID_L, PRNAME_L; right not fetched)",
            "Shape_Length": "source geodesic/layer length (not fetched/used)",
        },
        "style": {
            "smcg_kind": SMCG_KIND_ROADS,
            "smcg_header": "<4sBBHII> magic='SMCG', version=1, kind=11, flags=0, n_vertices, extra=0",
            "vertex_format": "12 bytes: <f4 x, <f4 y, u1 r, u1 g, u1 b, u1 a",
            "colour_rgb": list(ROAD_LINE),
            "colour_hex": "#8c8c84",
            "alpha": ROAD_ALPHA,
            "geometry_type": "lines; flattened line-segment pairs (2 vertices per emitted segment, no grouping/index)",
            "simplify_tolerance_m": SIMPLIFY_TOLERANCE_M,
            "min_line_length_m": MIN_LINE_LENGTH_M,
            "projection": "EPSG:3347 translated to app LCC origin (prepare_land LCC constants)",
        },
        "labels": {
            "file": "road_labels.json",
            "schema": "{count, labels:[{text, x, y, angle, length}]}",
            "text_format": "uppercase NAME + TYPE + DIR; numeric route/highway names as 'HWY <n>' / 'RTE <n>' (e.g. HWY 401, YONGE ST, 100 AVE NW); empty names skipped",
            "ranks": list(LABEL_RANKS),
            "min_length_m": LABEL_MIN_LEN_M,
            "dedupe_radius_m": LABEL_DEDUPE_M,
            "dedupe_rule": "same text within radius keeps the longest arc (same grid algorithm as prepare_land.py)",
            "angle_rule": "local tangent at arc midpoint over +-min(25 m, 10% length), normalised to (-90, 90]",
            **label_meta,
            "bytes": lsizes["bytes"],
            "br_bytes": lsizes["br_bytes"],
            "gz_bytes": lsizes["gz_bytes"],
        },
        "ranks": ranks,
        "totals": totals,
        "validation": validation,
        "notes": [
            "Source features are 2000-feature GeoJSON pages ordered by OBJECTID; counts verified per page and against the API count query.",
            "Geometry is streamed page-by-page: simplify 10 m in map space, drop arcs < 0.01 m, expand to line-segment pairs, append directly to rankN.bin.",
            "SMCG buffers are flat segment pairs without line topology; adjacent RNF arcs may share endpoints and remain separate segments.",
            "RNF RANK is StatCan's hierarchy and does not map uniformly to intuitive road importance: in the 2026 release some 400-series Ontario freeways (e.g. NAME=401) are RANK 2 (layer 1), so RANK 1 has no arcs within 25 km of downtown Toronto/Waterloo; city probes therefore report per-rank counts and validate detail-rank coverage.",
            "Local rank 5 streets are geometry-only in the raw cache and are not labelled; labels use ranks 1-4.",
            "Derived data is git-ignored under backend/data/derived/rnf/ (not committed).",
        ],
    }
    return manifest


# ----------------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(
        description="Prepare Statistics Canada 2026 Census Road Network File (RNF) SMCG buffers, labels and manifest."
    )
    ap.add_argument("--rank", type=int, action="append", choices=[1, 2, 3, 4, 5],
                    help="process only this rank (repeatable); default all ranks 1..5")
    ap.add_argument("--refresh", action="store_true", help="ignore/re-fetch cached raw REST pages")
    ap.add_argument("--workers", type=int, default=8, help="parallel page fetchers (default 8)")
    ap.add_argument("--cache-dir", default=DEFAULT_CACHE_DIR, help=f"raw cache dir (default {DEFAULT_CACHE_DIR})")
    ap.add_argument("--out-dir", default=DEFAULT_OUT_DIR, help="derived output dir (default backend/data/derived/rnf)")
    ap.add_argument("--no-compress", action="store_true", help="skip .br/.gz sibling compression")
    ap.add_argument("--manifest-only", action="store_true",
                    help="skip fetching/processing; rebuild road_labels metadata + manifest/validation from existing outputs/cache")
    args = ap.parse_args()

    ranks = sorted(set(args.rank)) if args.rank else [1, 2, 3, 4, 5]
    cache_dir = os.path.abspath(args.cache_dir)
    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(cache_dir, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)
    t_start = time.time()
    print(f"RNF 2026 prepare: ranks {ranks}, cache {cache_dir}, out {out_dir}", flush=True)

    if args.manifest_only:
        label_meta = build_road_labels(cache_dir, out_dir)
        validation = validate_outputs(out_dir, cache_dir, label_meta)
        manifest = build_manifest(cache_dir, out_dir, label_meta, validation)
        manifest_path = os.path.join(out_dir, "manifest.json")
        _atomic_write_bytes(
            manifest_path,
            json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8"),
        )
        if not args.no_compress:
            compress_files([manifest_path])
        mp = _file_sizes(manifest_path)
        print(
            f"manifest.json: {mp['bytes']:,} B (br {mp['br_bytes']}, gz {mp['gz_bytes']}); "
            f"validation passed={validation['passed']}",
            flush=True,
        )
        if not validation["passed"]:
            sys.exit(2)
        return

    changed_files = []
    rank_stats = {}
    for rank in ranks:
        print(f"== rank {rank} (layer {rank - 1} = {LAYER_NAMES[rank]})", flush=True)
        rank_dir = os.path.join(cache_dir, f"rank{rank}")
        os.makedirs(rank_dir, exist_ok=True)
        count, count_url = fetch_counts(rank, refresh=args.refresh)
        if count != EXPECTED_COUNTS[rank]:
            print(
                f"  WARNING rank {rank}: API count {count} != listed expected {EXPECTED_COUNTS[rank]}",
                flush=True,
            )
        _atomic_write_bytes(
            os.path.join(rank_dir, "count.json"),
            json.dumps({"rank": rank, "count": count, "expected": EXPECTED_COUNTS[rank],
                        "url": count_url, "fetched_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")},
                       indent=2).encode("utf-8"),
        )
        fmeta = fetch_rank_pages(rank, count, cache_dir, workers=args.workers, refresh=args.refresh)
        stats = process_rank(rank, cache_dir, out_dir)
        stats.update({k: fmeta[k] for k in ("pages_fetched", "pages_cached", "fetched_gz_bytes", "fetch_seconds")})
        stats["count_query_url"] = count_url
        rank_stats[rank] = stats
        # persist fetch metadata in stats.json too
        _atomic_write_bytes(
            os.path.join(rank_dir, "stats.json"),
            json.dumps(stats, indent=2, ensure_ascii=False).encode("utf-8"),
        )
        changed_files.append(os.path.join(out_dir, f"rank{rank}.bin"))

    # Road labels from cached candidates (ranks 1..4 present)
    label_meta = build_road_labels(cache_dir, out_dir)
    label_path = os.path.join(out_dir, "road_labels.json")
    if label_meta["changed"]:
        changed_files.append(label_path)

    # Compress modified outputs first so manifest can record fresh .br/.gz sizes
    if not args.no_compress:
        print("compressing modified outputs ...", flush=True)
        compress_files(changed_files)

    # Validate outputs (reads all existing ranks + labels)
    print("validating outputs ...", flush=True)
    validation = validate_outputs(out_dir, cache_dir, label_meta)

    manifest = build_manifest(cache_dir, out_dir, label_meta, validation)
    manifest_path = os.path.join(out_dir, "manifest.json")
    manifest_payload = json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")
    _atomic_write_bytes(manifest_path, manifest_payload)
    if not args.no_compress:
        compress_files([manifest_path])

    elapsed = time.time() - t_start
    print(f"done in {elapsed:.1f}s; validation passed={validation['passed']}", flush=True)
    for r in sorted(validation.get("ranks", {})):
        vr = validation["ranks"][r]
        print(
            f"  rank{r}.bin: {vr['n_vertices']:,} verts / {vr['segments']:,} segs, "
            f"ok={vr['ok']}, bounds={vr['bounds']}",
            flush=True,
        )
    lp = _file_sizes(label_path)
    mp = _file_sizes(manifest_path)
    print(
        f"  road_labels.json: {lp['bytes']:,} B (br {lp['br_bytes']}, gz {lp['gz_bytes']})",
        flush=True,
    )
    print(
        f"  manifest.json: {mp['bytes']:,} B (br {mp['br_bytes']}, gz {mp['gz_bytes']})",
        flush=True,
    )
    if not validation["passed"]:
        sys.exit(2)


if __name__ == "__main__":
    main()
