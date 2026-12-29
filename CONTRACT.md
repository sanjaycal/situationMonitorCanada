# Situation Monitor Canada — build contract

This file is the shared contract between the **Blood backend** (`backend/`) and the
**Svelte frontend** (`frontend/`). Both sides are built in parallel by separate
agents, so treat every path, field name, binary layout and port here as fixed
unless you agree a change with the main agent first.

## What we are building

A full-screen map of Canada (WebGL2 canvas, light "share-tech-mono" terminal
look copied from `~/files/byelectionView`) that shows data from several
sources, **one map layer at a time** on top of a real Canada land base map.
The backend stores and prepares all data and does the heavy compute (data
preparation, coordinate projection, polygon simplification, triangulation,
point picking, live alert ingestion). The frontend only draws the buffers the
backend serves and handles UI state.

Data sources for this first cut:

0. **Canada base map** — official Government of Canada data: Natural Resources
   Canada, *Atlas of Canada National Scale Data 1:1,000,000* (Landmass,
   Waterbodies, Islands, BoundaryLines; Open Government Licence – Canada):
   land with major lakes cut out, solid land, coastlines/lake shores and
   internal provincial/territorial borders, projected into the same map space.
   Prepared binaries stored with the backend; never fetched at runtime.
1. **2025 Canadian federal election** (45th General Election, 28 April 2025) —
   343 ridings coloured by winning party drawn *over the land only* (the
   riding fill is clipped to the land mask (`land_fill.bin`) so Arctic islands,
   Hudson Bay and the Great Lakes look like the real Canada); click a riding
   for official results and its polling-division breakdown.
2. **2021 Canadian federal election** (44th General Election, 20 September 2021) —
   338 ridings (2013 representation order boundaries) served in exactly the same
   manner as 2025: winner-coloured ridings clipped to the land mask, riding
   detail, polling-division split on selection, same API shape under
   `/api/elections/2021/...`. Prepared from Elections Canada's 44th GE official
   results (tables 11/12), poll-by-poll files and 2021 FED/PD boundary files;
   raw prepared JSON lives in `backend/data/raw/election-2021/` and derived
   files in `backend/data/derived/elections/2021/`.
3. **Current Environment Canada weather alerts** from `https://weather.gc.ca/`
   (data acquired from the MSC GeoMet API
   `https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=1000`,
   which is the feed behind the weather.gc.ca alert map/table) drawn over the
   neutral land base map.

**The election layer and the weather layer are never shown together.** The
right panel selects which map (data layer) is active; the left panel describes
whatever is currently shown.

Data that does not change (election results/geometry, the official GoC base
map) is prepared once and hosted inside `backend/data/`, so the running app
never depends on the original providers being reachable. Only the weather
alerts (which update) are fetched live by the backend.

Later we add more sources and spreadsheet-like abilities; keep the code modular
(source registry, map registry).

## Folders

```
situationMonitorCanada/
  CONTRACT.md            this file
  README.md              run instructions (main agent writes at the end)
  backend/               Blood package (HTTP server + data processing) — port 8787
    package.blood, package.lock, main.blood, *.blood
    scripts/             Node/Python preparation tooling (not the runtime server)
      prepare_election.mjs    raw election data -> data/derived/*   (already written)
      weather_reference.mjs   reference weather pipeline -> data/weather/* (already written, seeds cache)
      prepare_base_gov.py     NRCan Atlas 1:1M raw -> data/derived/land_* + coastline, lake_shores, province_borders (shapely + pyshp via uv)
      prepare_land.py         runs prepare_base_gov.py, then NRCan Atlas 1:1M rivers + StatCan NRN roads/labels (shapely via uv)
      land_fill.mjs           earcut triangulation helper called by prepare_base_gov.py
      vendor/earcut.mjs       vendored Mapbox earcut (ISC)
    data/
      raw/               ridings.json, results.json, polls/<ed>.json (copied from fastCanadianElectionView)
                         (official NRCan Atlas 1M base-map inputs are downloaded to a temporary prep cache, not kept in the repo)
      derived/           election + base-map files written by the prep scripts (see below)
      weather/           alerts.json, fill.bin, borders.bin (weather cache; seeded by weather_reference.mjs)
  frontend/              Svelte 5 + Vite 6 app — dev on http://localhost:5173, proxies /api -> 127.0.0.1:8787
    src/, index.html, vite.config.js, package.json
```

`frontend` is served by the Blood backend from `frontend/dist` on the same
origin (`http://127.0.0.1:8787`), so in production the browser talks to
nothing except the backend. **The frontend must not contact any other host at
runtime**: all API calls are relative same-origin `/api/...` fetches, fonts
come from the bundled `@fontsource/share-tech-mono` package (no Google Fonts,
no CDN scripts/styles/images, no direct calls to weather.gc.ca or any other
external URL). Only the backend (server-side) talks to Elections Canada /
Environment Canada. The Vite dev server (`npm run dev`, port 5173, `/api`
proxy → `http://127.0.0.1:8787`) is only a development convenience; the
built app served by the backend is the deliverable.

`GET /` and all static paths below are therefore mandatory backend features,
and `/api/pick` etc. are the only network traffic the frontend generates.

## Map coordinate system

All coordinates in every API response and every binary buffer are
**origin-relative Elections Canada Lambert Conformal Conic metres** (map space):

- projection: LCC 2SP on GRS80 (`a = 6378137`, `1/f = 298.257222101`), central
  meridian `-91.86666666666666°`, latitude of origin `63.390675°`, standard
  parallels `49°` and `77°`, false easting `6200000`, false northing `3000000`.
- map space is `(X - 6338679, Y - 3370939)`.
- extent: `[-2680477.51, -2712066.03, 2680477.61, 2712065.85]` (minx, miny, maxx, maxy).
- `+x` east (right), `+y` north (up). Screen y grows down, so the renderer
  flips y: `sx = (wx - cx) * scale + W/2`, `sy = H/2 - (wy - cy) * scale`
  (see `~/files/fastCanadianElectionView/web/src/lib/map.js` view math).

## Geometry buffer format ("SMCG")

Every geometry file served by the API is little-endian:

```
offset  size  content
0       4     magic ASCII "SMCG"
4       1     version = 1
5       1     kind: 1 riding fill, 2 riding borders, 3 poll fill, 4 poll borders,
                    5 weather fill, 6 weather borders, 7 land fill, 8 land borders
                    (coastlines + lake shores), 9 province borders
6       2     reserved u16 = 0
8       4     count u32 = number of vertices
12      4     reserved u32 = 0
16      ...   count vertices, each 12 bytes:
                f32 x, f32 y, u8 r, u8 g, u8 b, u8 a
```

- Kinds 1, 3, 5, 7 are triangle lists (`gl.TRIANGLES`), kinds 2, 4, 6, 8, 9
  are line segment lists (`gl.LINES`). `count` is the number of vertices (not
  triangles or segments).
- Every layer uses the same 12-byte vertex: position `vec2` at offset 0, colour
  `vec4` (normalised unsigned bytes) at offset 8.
- Base-map layers: land fill (kind 7) `#e8e4d8` (232,228,216, a=255); land
  borders / coastlines + lake shores (kind 8) `#6f7c76` (111,124,118, a=255);
  province borders (kind 9) `#c3beaf` (195,190,175, a=255). Land fill has lake
  holes cut out (Great Lakes become bays at the border; interior lakes are
  holes) and Arctic islands are separate polygons.
- Fill alphas: ridings 255, polls 255, weather 96 (`0.376`). Border alphas 255.
- Poll geometry (kinds 3, 4) is in poll-local space: add `center` (from the poll
  metadata) to every vertex before the world transform.
- Weather colours per type:
  | type | fill rgb | border rgb |
  |---|---|---|
  | warning | `#d64a2b` (214,74,43) | `#9f2d16` (159,45,22) |
  | watch | `#e0a020` (224,160,32) | `#a06a08` (160,106,8) |
  | advisory | `#3a7cc4` (58,124,196) | `#255c9c` (37,92,156) |
  | statement | `#788796` (120,135,150) | `#4f5d6b` (79,93,107) |
  Unknown types render as `statement` colour; severity order is
  warning (0), watch (1), advisory (2), statement (3).
- Party colours (same as byelectionView):
  Liberal `#e5424b`, Conservative `#2f6fd0`, Bloc Québécois `#4aa3df`,
  NDP-New Democratic Party `#f0803c`, Green Party `#39a24b`,
  People's Party - PPC `#8a63c8`, Canadian Future Party `#12a0a0`,
  Independent `#9aa5a0`, Parti Rhinocéros Party `#d16ba5`,
  Animal Protection Party `#8a5a3b`, Christian Heritage Party `#5a7d9a`,
  Communist `#7d1a1a`, Marxist-Leninist `#5c1a1a`, Libertarian `#e0b13e`,
  Marijuana Party `#2e6b4f`, Centrist `#c9a227`, No Affiliation `#b0b8b2`,
  United Party of Canada (UP) `#5b8c5a`; fallback `#7d8a84`.
  Riding borders `#7d8a84`, poll borders `#63706a`, no-data poll fill `#c0c6c0`.

## Backend HTTP API (Blood, default `127.0.0.1:8787`, `PORT` env overrides)

All API responses are UTF-8 JSON (`application/json; charset=utf-8`) unless
noted. Errors: `{"error":"message"}` with an appropriate status (404, 405,
503, 500). Send `Access-Control-Allow-Origin: *` and
`Cache-Control: no-store` on `/api/*` responses so the Vite dev proxy / other
origins work. Handle `GET` (and `HEAD` on static files); reject other methods
with 405.

### `GET /api/status`

```json
{
  "ok": true,
  "name": "situation-monitor-canada",
  "time": "2026-12-25T19:30:00Z",
  "sources": [
    {"id": "election-2025", "name": "2025 Canadian federal election",
     "provider": "Elections Canada", "url": "https://www.elections.ca/",
     "ready": true, "updated": "2025-04-28",
     "detail": "343 ridings · official voting results"},
    {"id": "weather-alerts", "name": "Weather alerts",
     "provider": "Environment and Climate Change Canada",
     "url": "https://weather.gc.ca/", "ready": true,
     "updated": "2026-12-25T19:20:00Z", "detail": "174 active alerts"},
    {"id": "base-map", "name": "Canada base map",
     "provider": "Natural Resources Canada",
     "url": "https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520",
     "ready": true, "updated": null,
     "detail": "Atlas of Canada 1:1M land, lakes and provincial borders"}
  ]
}
```

`ready`/`updated`/`detail` for weather reflect the cache the server holds
(`updated` = `fetched_at` from `data/weather/alerts.json`, `ready=false` when
there is no cache yet). `base-map` is ready when `data/derived/land_fill.bin`
exists.

### `GET /api/election/meta`

Served from `backend/data/derived/election_meta.json`. Shape:

```json
{
  "id": "election-2025",
  "title": "45th General Election — April 28, 2025",
  "short_title": "2025 General Election",
  "date": "2025-04-28",
  "source": "Elections Canada — Official Voting Results (45gedata tables 11/12 + poll-by-poll)",
  "source_url": "https://www.elections.ca/",
  "origin": [6338679, 3370939],
  "extent": [-2680477.51, -2712066.03, 2680477.61, 2712065.85],
  "seats": {"Liberal": 169, "Conservative": 144, "Bloc Québécois": 22, "NDP-New Democratic Party": 7, "Green Party": 1},
  "parties": [
    {"name": "Liberal", "abbr": "LPC", "seats": 169, "votes": 8750000, "pct": 43.9, "color": "#e5424b"}
  ],
  "totals": {"ridings": 343, "electors": 0, "valid": 0, "rejected": 0, "ballots": 0, "turnout": 68.4, "polls": 63722},
  "provinces": [{"name": "Ontario", "abbr": "ON", "ridings": 122, "seats": {"Liberal": 0}}],
  "ridings": [
    {"ed": 10001, "name": "Avalon", "province": "Newfoundland and Labrador", "province_abbr": "NL",
     "winner": "Liberal", "winner_name": "Paul Connors", "turnout": 66.9, "candidates": 4,
     "has_polls": true, "bbox": [minx, miny, maxx, maxy]}
  ],
  "geometry": {
    "ridings_fill": "/api/election/geometry/ridings/fill",
    "ridings_borders": "/api/election/geometry/ridings/borders"
  }
}
```

- `ridings` sorted by `ed`, `bbox` origin-relative, `parties` sorted seats desc
  then votes desc.
- `r[ed]` detail endpoint: `GET /api/election/ridings/<ed>` → the object
  `backend/data/derived/ridings/<ed>.json`:

```json
{
  "ed": 10001, "name": "Avalon", "province": "Newfoundland and Labrador", "province_abbr": "NL",
  "electors": 70859, "desks": 201, "valid": 47030, "rejected": 389, "ballots": 47419, "turnout": 66.9,
  "winner": "Liberal", "winner_name": "Paul Connors",
  "has_polls": true, "poll_count": 182,
  "bbox": [minx, miny, maxx, maxy],
  "candidates": [{"name": "Paul Connors", "party": "Liberal", "votes": 27563, "pct": 58.6, "elected": true}],
  "rings": [[[x, y], ...], ...],
  "polls_url": "/api/election/polls/10001"
}
```

- `GET /api/election/geometry/ridings/fill` → kind 1 binary
  (`data/derived/ridings_fill.bin`).
- `GET /api/election/geometry/ridings/borders` → kind 2 binary
  (`data/derived/ridings_borders.bin`).
- `GET /api/election/polls/<ed>` → `data/derived/polls/<ed>.json`:

```json
{
  "ed": 10001, "name": "Avalon", "center": [x, y], "poll_count": 182,
  "winners": {"Liberal": 150, "Conservative": 30},
  "fill_url": "/api/election/polls/10001/fill",
  "borders_url": "/api/election/polls/10001/borders"
}
```

  `winners` counts polls won per party (use key `"No winner"` for polls with no
  votes / no winner). `center` is origin-relative map space.
- `GET /api/election/polls/<ed>/fill` → kind 3 binary
  (`data/derived/polls/<ed>_fill.bin`), coordinates poll-local.
- `GET /api/election/polls/<ed>/borders` → kind 4 binary
  (`data/derived/polls/<ed>_borders.bin`), poll-local.

Invalid/unknown `<ed>` → 404 JSON.

### Multi-election endpoints (2025 + 2021)

Elections are addressed by year id: `2025` (45th GE, 343 ridings) and `2021`
(44th GE, 338 ridings). Everything that used to live under `/api/election/...`
now has a generic, id-keyed form (the old 2025 paths stay as aliases):

- `GET /api/elections/<eid>/meta` → same shape as the 2025 meta doc below, with
  `"id": "<eid>"` (`"2025"` or `"2021"`), its own `title`, `short_title`,
  `date`, `source`, `seats`, `parties`, `totals`, `provinces`, `ridings`,
  and `geometry.ridings_fill` / `geometry.ridings_borders` =
  `/api/elections/<eid>/geometry/ridings/fill|borders`. Served from
  `data/derived/elections/<eid>/meta.json`.
- `GET /api/elections/<eid>/ridings/<ed>` → `data/derived/elections/<eid>/ridings/<ed>.json`
  (same shape; `polls_url` = `/api/elections/<eid>/polls/<ed>`).
- `GET /api/elections/<eid>/geometry/ridings/fill` / `borders` → SMCG kind 1 / 2
  from `data/derived/elections/<eid>/ridings_fill.bin` / `ridings_borders.bin`.
- `GET /api/elections/<eid>/polls/<ed>` (+ `/fill`, `/borders`) → poll metadata
  and SMCG kind 3 / 4 from `data/derived/elections/<eid>/polls/...`.
- Unknown `<eid>` → 404 JSON `{"error":"unknown election"}` (unknown riding/poll
  inside a known election → 404 as before).
- `GET /api/pick?x=&y=&election=<eid>` — `election` selects which election's
  riding index is used (default `2025` when omitted, for the legacy alias);
  unknown value → `400 {"error":"unknown election"}`. `alerts` is unchanged.
- Legacy aliases (unchanged responses, 2025 data): `/api/election/meta`,
  `/api/election/ridings/<ed>`, `/api/election/geometry/ridings/fill|borders`,
  `/api/election/polls/<ed>[/fill|/borders]`.
- `/api/status` sources: `election-2025`, `election-2021` (name
  "2021 Canadian federal election", provider Elections Canada, url
  `https://www.elections.ca/`, ready when its meta exists, updated
  "2021-09-20", detail "338 ridings · official voting results"),
  `weather-alerts`, `base-map`.
- 2021 data notes: same Elections Canada table 11/12 + pollresults +
  PD boundary join as 2025. 2021 had a very large advance-poll share; advance
  polls (600-series stations) and SVR groups have no polling-division geometry
  and are not drawn — their votes are in the official riding totals. Mapped
  poll-level votes (~9.8M of 17.0M valid) cover regular, mobile and special
  polling divisions. 2021 ballot parties include 24 affiliations (extra ones
  vs 2025: Free Party Canada, Maverick Party, Pour l'Indépendance du Québec,
  VCP, National Citizens Alliance, CFF - Canada's Fourth Front, Parti
  Patriote, Nationalist).
- The 2021 raw JSON was produced by
  `python3 scripts/prepare_election_2021_raw.py`; `scripts/prepare_election.mjs`
  is generalized to `node scripts/prepare_election.mjs <raw_dir> <out_dir>`
  reading `<raw_dir>/info.json` ({id, title, short_title, date, source,
  source_url}) and writing the derived files for that election. 2025 raw lives
  in `data/raw/election-2025/` (with its own `info.json`), derived in
  `data/derived/elections/2025/`; 2021 in `data/raw/election-2021/` and
  `data/derived/elections/2021/`.

### Base map geometry (official NRCan Atlas of Canada 1:1M, static)

- `GET /api/base/geometry/land/fill` → kind 7 binary
  (`data/derived/land_fill.bin`, ~4.9 MB raw / ~1.1 MB br): Canada land
  triangles with major lakes (>= 50 km², official "sparse" Atlas selection)
  cut out, islands inside lakes kept as land, Arctic islands as separate
  polygons.
- `GET /api/base/geometry/land/fill-solid` → kind 7 binary
  (`data/derived/land_fill_solid.bin`, ~2.0 MB): solid Canada (lakes as land).
- `GET /api/base/geometry/coastline` → kind 8 binary
  (`data/derived/coastline.bin`, ~1.6 MB): outer ocean coastline +
  international border (exterior rings of the solid Canada polygon).
- `GET /api/base/geometry/lake-shores` → kind 8 binary
  (`data/derived/lake_shores.bin`, ~1.8 MB): major lake / wide-river shores
  clipped to Canada (includes inland-island outlines).
- `GET /api/base/geometry/provinces/borders` → kind 9 binary
  (`data/derived/province_borders.bin`, ~110 KB): internal provincial /
  territorial border lines only (no coastline).

### Weather

Data files in `backend/data/weather/`: `alerts.json`, `fill.bin`, `borders.bin`
(seeded by `scripts/weather_reference.mjs`; rewritten by the Blood backend
whenever it refreshes from the live API).

`GET /api/weather/alerts` (query `refresh=1` forces a live refresh) →

```json
{
  "source": "Environment and Climate Change Canada — weather.gc.ca",
  "source_url": "https://weather.gc.ca/",
  "api_url": "https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=1000",
  "fetched_at": "2026-12-25T19:45:03Z",
  "fetched_at_epoch": 1798227903,
  "expires_soonest": "2026-12-26T02:00:00.000Z",
  "total": 174,
  "counts": {"warning": 112, "watch": 2, "advisory": 4, "statement": 56},
  "provinces": {"ON": 44, "QC": 28},
  "colors": {
    "warning": {"fill": "#d64a2b", "border": "#9f2d16"},
    "watch": {"fill": "#e0a020", "border": "#a06a08"},
    "advisory": {"fill": "#3a7cc4", "border": "#255c9c"},
    "statement": {"fill": "#788796", "border": "#4f5d6b"}
  },
  "stale": false,
  "fill_url": "/api/weather/geometry/fill",
  "borders_url": "/api/weather/geometry/borders",
  "alerts": [
    {
      "id": "161334264349016712202612240503_fea1-1212",
      "code": "WDW", "type": "warning",
      "name_en": "wind warning", "short_en": "Wind",
      "name_fr": "avertissement de vent", "short_fr": "Vent",
      "region": "Midland - Coldwater - Orr Lake", "province": "ON",
      "status": "continued",
      "issued": "2026-12-25T18:56:14.927Z",
      "expires": "2026-12-26T04:01:14.927Z",
      "text_en": "…full English alert text…",
      "text_fr": "…full French alert text…",
      "bbox": [minx, miny, maxx, maxy],
      "center": [cx, cy],
      "rings": [[[x, y], ...], ...],
      "color": "#d64a2b"
    }
  ]
}
```

- Active = GeoJSON feature `properties.status_en != "ended"` (and, if an
  `expiration_datetime` parses, not already expired). 174 of 245 on the sample.
- `rings` are the projected + simplified LCC rings in map space, open (first
  point not repeated at the end). One array entry per outer ring (MultiPolygon
  flattened; holes, if any, are represented too with even-odd semantics).
- `bbox`/`center` (bbox centre) are map space and cover all rings of the alert.
- Alerts sorted by severity rank (warning, watch, advisory, statement), then
  province, then region, then id.
- `counts` always contains the four type keys (0 allowed); `provinces` counts
  by two-letter code; `expires_soonest` = lexicographically smallest `expires`
  among active alerts (or `null`).
- Refresh policy: server caches the processed result in memory and on disk.
  On `/api/weather/alerts` it refreshes when `refresh=1`, when nothing is
  loaded, or when older than 600 s. Refresh failure with a previous cache:
  keep serving the previous cache (do not 5xx). No cache and fetch failed:
  `503 {"error":"…"}`.

`GET /api/weather/geometry/fill` → kind 5 binary, `GET /api/weather/geometry/borders`
→ kind 6 binary. At 1000×620 CSS px (dpr 2) the whole country fits on screen.

### `GET /api/pick?x=<f32>&y=<f32>`

Map-space point → what is under it:

```json
{"x": 886138.0, "y": -2442240.0, "riding": 35112, "alerts": ["161334264349016712202612240503_fea1-1212"]}
```

- `riding`: `ed` of the riding whose polygons contain the point
  (even-odd point-in-polygon, bbox prefilter), else `null`. Backend reads
  `data/derived/ridings_pick.bin` (format below).
- `alerts`: ids of currently cached active alerts whose rings contain the
  point, most severe first; `[]` when no weather cache/rings are loaded.
- Missing/unparsable `x` or `y` → `400 {"error":"…"}`.

`data/derived/ridings_pick.bin` (little-endian): `"SMCP"` (4 bytes),
`u8 version=1`, 3 pad bytes, `u32 count`, then per riding (in `ed` order):
`u32 ed`, `f32 bbox[4]` (minx,miny,maxx,maxy), `u32 ring_count`, then each ring:
`u32 point_count`, then `point_count × (f32 x, f32 y)` (origin-relative map
space, open rings; all rings of all polygons, even-odd semantics).

### Static files

- `GET /` and any path not starting with `/api/` serves `frontend/dist`
  (default `../frontend/dist` relative to the backend working directory;
  override with env `FRONTEND_DIST`). `/` → `index.html`. MIME types: html,
  js, css, svg, png, jpg, ico, json, map, woff, woff2, txt. Unknown extension →
  `application/octet-stream`. Missing file with an extension → 404; missing
  path without an extension → `index.html` (SPA fallback). If `index.html`
  is missing return a small HTML page saying the frontend is not built.
- Large files must be sent correctly (Content-Length exact, binary safe).

## Backend internals

- Blood package `backend` (`package.blood` with `entry: "backend.main"`), using
  `pkg/http` for the outbound HTTPS client (`provide { http.Client.Host } { … }`
  works in `main`, see below). It may use a custom HTTP/1.1 loop over
  `std.sys.Net`/`std.sys.Poll` (see the kqueue_server example in Blood's
  skim/guide, copied in the skill examples) or `pkg/http`'s server. A small
  custom loop is proven to work here (handler state + `http.listen(8787)` +
  `http.serve_handler` worked); hand-writing the request parse is fine too.
  Remember linear `std.os.Fd` values must be consumed (`std.sys.Net.close_quiet(move fd)`).
- Endpoints that only serve derived files must work without any network access.
- Weather refresh is the only part that does live compute in Blood:
  1. `GET https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=1000`
     (JSON, ~1–2 MB) via `http.Client` + TLS (`http.Client.Host` bundle).
  2. Parse features with `std.json.Cursor` (fields: `features[].geometry.type`
     `Polygon`/`MultiPolygon`, `geometry.coordinates`, `features[].properties.*`).
  3. Filter active features (`status_en != "ended"`).
  4. Project every lon/lat to LCC (formulas in `scripts/weather_reference.mjs`),
     drop consecutive duplicate points, simplify each closed ring with
     Douglas–Peucker at tolerance **150 m** (endpoints = start point twice;
     see reference), keep rings with ≥ 3 points.
  5. Triangulate each polygon (outer ring + any hole rings) with ear clipping
     (`scripts/weather_reference.mjs` has the exact reference algorithm; simple
     no-hole rings are the common case, and today's feed has no holes — outer
     ring only is acceptable if hole bridging is too costly), emit kind 5 fill
     vertices (alpha 96) and kind 6 border segments (closed ring, alpha 255)
     in the reference order.
  6. Build the `alerts.json` document (sort + counts + bbox/center + text) and
     atomically rewrite `data/weather/alerts.json`, `fill.bin`, `borders.bin`.
- The reference JS files in `backend/scripts/` are the source of truth for the
  derived data formats and weather geometry. `data/derived/*` (election + base
  map) and `data/weather/*` are already generated and present in the repo, so
  the backend never needs the original providers at runtime: election data and
  the official NRCan Atlas 1:1M base map are static files hosted with the
  backend; only weather alerts (which update) are fetched live. Base map files
  are produced by `prepare_base_gov.py` (or `uv run --with shapely --with pyproj
  --with pyshp python scripts/prepare_land.py` which runs it first) from
  Natural Resources Canada's Atlas of Canada National Scale Data 1:1,000,000
  (Landmass, Waterbodies, Islands, BoundaryLines; Open Government Licence –
  Canada; downloaded to a temporary prep cache, not kept in the repo), with
  `data/derived/land_fill.bin` kind 7, `land_fill_solid.bin` kind 7,
  `coastline.bin` kind 8, `lake_shores.bin` kind 8 and
  `province_borders.bin` kind 9.
- Tests: put Blood tests in `*_tests.blood` next to the modules. Good targets:
  LCC projection round-trip/known coords, DP simplification, ear clipping area
  coverage, point-in-polygon picking, JSON query/param parsing, SMCG header
  parsing of the generated files, API path routing.
- Paths are resolved relative to the backend working directory (`backend/`):
  `data/derived/...`, `data/weather/...`, `../frontend/dist`.

## Frontend requirements (redesign: one map at a time + land base map)

- Svelte 5 (runes), Vite 6, `@fontsource/share-tech-mono`. No other runtime
  dependencies. `npm run dev` (5173, dev-only proxy `/api` →
  `http://127.0.0.1:8787`), `npm run build` → `frontend/dist`
  (`emptyOutDir: true`, base `/`). Same-origin `/api/...` only; no external
  hosts at runtime (see top of this file). The Blood backend is serving the
  current `dist/` and reads static files per request, so rebuilding `dist/` is
  picked up immediately without restarting it.
- Visual language copied from `~/files/byelectionView` (unchanged):
  light theme CSS variables `--bg:#f4f3ee; --panel:#fff; --panel-hi:#f0f7f2;
  --line:#dcd9cf; --line-soft:#ebe8e0; --text:#1b211d; --dim:#63706a;
  --accent:#0b7a3d; --accent-dim:#9ec9ae; --up:#0b7a3d; --down:#b3261e;`;
  Share Tech Mono everywhere, uppercase letter-spaced micro labels, square
  corners, thin 1px lines, subtle scanline overlay, no shadows/blur. Keep the
  candidate-row "bar with split-colour text" technique and its gotchas
  (`partyLabel.js`, global `.bar-wrap/.bar-under/.bar-over` CSS, `:global(
  .is-short)`, etc.). Do not regress what already works (riding detail, alert
  detail, responsive behaviour, a11y basics, reduced motion, stale-response
  guards, WebGL context loss banner/retry).

### The map model

- `activeMap`: `'election'` (default) or `'weather'`. **Exactly one data layer
  is drawn at a time** — never election fills/polls and weather polygons
  together.
- The **Canada land base map is always drawn underneath** in both modes:
  - fetch at boot (in parallel with election geometry):
    `/api/base/geometry/land/fill` (kind 7), `/api/base/geometry/land/borders`
    (kind 8), `/api/base/geometry/provinces/borders` (kind 9);
  - create the WebGL2 context with `stencil: true` (`antialias: true`);
  - render order per frame:
    1. clear colour = `--bg` (`#f4f3ee`) and stencil = 0.
    2. **land fill pass**: draw kind 7 triangles normally (colour from vertex =
       `#e8e4d8`) *and* write stencil = 1 wherever land is drawn (colour mask
       on, stencil test ALWAYS, stencil op REPLACE, ref 1, mask 0xff).
    3. province borders (kind 9) — normal draw (subtle `#c3beaf` lines); they
       are covered by ridings in election mode and visible on the land in
       weather mode.
    4. *Election mode only*, all with stencil test `EQUAL 1` (KEEP) so they are
       **clipped to actual land** (lakes and ocean stay `--bg`, Arctic islands
       and coastlines take their real shapes):
       ridings fill (kind 1) → ridings borders (kind 2) → selected-riding
       outline → poll fill (kind 3, with `center` layer offset) → poll borders
       (kind 4, with offset).
       Then draw coastline/lake shores (kind 8) with stencil test disabled so
       the coast outline sits crisp on top of party fills.
    5. *Weather mode only*: coastline (kind 8) → weather fill (kind 5) →
       weather borders (kind 6) → selected-alert outline (rings). Weather
       geometry is NOT stencil-clipped (alerts may cover water); ridings, polls
       and selected-riding outline are not drawn at all in this mode. Keep the
       translucent fill alpha (96/255) and optional subtle diagonal hatch on
       weather fills.
  - Remove the old "weather over ridings" compositing (no desaturation of
    ridings, no weather-visible toggle). The weather map's base is the neutral
    land map.
  - This land clipping is the point of the base map: previously the northern
    ridings (Nunavut etc.) were giant angular wedges covering water; now
    Hudson Bay, the Arctic archipelago and the Great Lakes look like Canada.
    Make sure the stencil mask is correct (e.g. clear stencil with the colour
    clear, restore stencil state, no leaks between frames) and that fills
    still tile seamlessly at riding borders without hairline gaps.
- Click behaviour by mode (map `onPick(wx, wy)` → `GET /api/pick`):
  - `election`: `riding` non-null → select that riding (fetch detail + polls,
    zoom to it); `null` → clear selection (fit whole-Canada extent).
  - `weather`: `alerts` non-empty → select the first id (the backend returns
    the most severe containing alert first); empty → clear alert selection
    (fit extent).
- Pan/zoom/fit/clamps and `insets` behaviour stay as before (fit uses the strip
  between the open panels).

### Layout

- Canvas full-viewport; both panels overlay it and slide in/out as before
  (initial: both open; `×` collapses; square edge tabs reopen; map refits to
  the new visible strip; ≤180 ms slide, reduced-motion respected).
- **Left panel (≈360 px, left edge): info about what is currently shown.**
  No brand header here any more (brand moves to the right panel). It keeps its
  collapse `×` control. Contents depend on `activeMap`:
  - *Election map*:
    - no riding selected → election summary exactly as today (kicker,
      `meta.title`, date line, seat chips, party table + `+N more` disclosure,
      national totals, base-map legend, source credit). Drop the CONTROLS
      block (moves to the right panel).
    - riding selected → the existing RidingDetail (back control, ED/province,
      riding name, winner block, stats, candidate bar rows, `+N more`,
      poll-winners line, polling-division note, retry states).
  - *Weather map*: weather info, i.e. what used to be in the right panel,
    adapted to the left panel's header style:
    - header block: kicker `WEATHER ALERTS` / title `WEATHER WARNINGS` /
      subline `ENVIRONMENT CANADA · WEATHER.GC.CA` (link);
    - counts chips (warning / watch / advisory / statement with counts and
      type colours, 2×2 or one row), a `REFRESH` button (calls
      `/api/weather/alerts?refresh=1`, reloads doc + binaries + `/api/status`),
      and `updated HH:MM UTC · N active` (plus `stale cache` note when
      flagged);
    - selected-alert detail card (name, type tag, code, status,
      region/province name, issued/expires, full `text_en`, `×` to clear)
      when an alert is selected;
    - the active alerts list (backend order): each row = colour stripe,
      uppercase short name, region, province chip, expiry; selected row
      highlighted and scrolled into view; whole body scrolls (with detail card
      pinned above the list or scrolling with it — keep it usable, e.g. list
      gets the remaining height with internal scroll);
    - loading / error / retry states for weather (weather failure must not
      break the land base or election map).
    - No layer on/off toggle (weather is simply the active map now).
  - Left edge tab label when collapsed: `ELECTION ▸` in election mode,
    `WEATHER ▸` in weather mode.
- **Right panel (≈380 px, right edge): general software / system panel.**
  Not data content: software identity, settings, status, credits.
  - Header: brand `SITUATION MONITOR // CANADA` + subline like
    `SYSTEM · SETTINGS & INFO` + collapse `×`. Edge tab when collapsed:
    `◂ SYSTEM`.
  - Section `MAP` — the map/dataset selector (the main setting). Two full-width
    option buttons, square:
    - `2025 GENERAL ELECTION` — subline e.g. `Elections Canada · 343 ridings`
    - `WEATHER WARNINGS` — subline e.g. `Environment Canada · N active alerts`
      (N from the loaded alerts doc; show `loading`/`unavailable` when
      applicable).
    Active option: accent border + `--panel-hi` background + filled accent
    square indicator (■) and maybe an `ACTIVE` tag; inactive: empty square
    indicator (□) + plain border. `aria-pressed` or radio semantics. Clicking
    an inactive option switches `activeMap`:
    - clears the other selection (clear riding detail/polls/selected riding
      outline when leaving election; clear selected alert/outline when leaving
      weather),
    - fits the whole-Canada extent in the current visible strip (fresh view of
      the newly selected map),
    - updates the URL (below).
    Clicking the already-active option does nothing.
  - Section `VIEW`: a `RESET VIEW` button (clears the current selection and
    refits whole Canada in the uncovered strip) and the `CONTROLS` hint block
    moved from the election summary (CLICK a riding / SCROLL to zoom / DRAG to
    pan / ESC to clear — wording should make sense for the active map, e.g.
    "click an alert" in weather mode or a generic "click a region").
  - A `CREDITS & SOURCES →` link/button (plain `<a href="/credits">`) — the
    right panel has **no DATA SOURCES list and no ABOUT section any more**:
    all source status/details, licences, software credits and app info live
    on the credits page. Keep the panel lean (brand, MAP, VIEW, credits link);
    it must fit cleanly at 1600×900 and 1280×800 without scrolling if possible.
  - Same visual language as the rest (kickers with rules, square buttons,
    compact rows).

### Deep links / URL state

- `?ed=<ed>` → `activeMap = 'election'` + select that riding after load.
- `?alert=<id>` → `activeMap = 'weather'` + select that alert after load.
- `?map=weather` → weather map, no selection; `?map=election` accepted.
- Keep the URL in sync with `history.replaceState`: selected alert →
  `?alert=<id>`; else weather mode → `?map=weather`; selected riding →
  `?ed=<ed>`; else no params. Never both `ed` and `alert`.
- `Esc`: clears the current selection (alert in weather mode, riding in
  election mode) and refits extent. Unknown ids: ignore quietly (or existing
  behaviour without breaking mode).

### Other

- Keep `map.js` (`ElectionMap`) as the one WebGL2 renderer class; a method like
  `setActiveMap('election' | 'weather')` plus the new `setBaseGeometry(...)`
  keeps App in charge of state. Update `aria-label` on the canvas by mode.
- Keep all data fetching in `lib/api.js` (relative `/api/...` paths only;
  response-supplied URLs validated to start with `/api/`).
- Verify with `npm run build` (clean) and headless Chrome against the running
  Blood backend at `http://127.0.0.1:8787` (do not stop/restart it): screenshots
  of election map (default + riding + collapsed), weather map (list + selected
  alert + collapsed), landing at 1600×900, 1280×800, 1024×768; check that
  election mode shows no weather polygons and weather mode shows no riding
  fills/polls; check Nunavut/Arctic/Hudson Bay/Great Lakes on the land base;
  check `?ed=`, `?alert=`, `?map=weather`, switching via the right panel
  resets view/selection; console clean; only `127.0.0.1:8787` requested.

### Credits page

A plain, linkable **Credits & Sources** page at **`/credits`** (it now also
owns the app/software info that used to sit in the right panel's ABOUT and
DATA SOURCES sections: live per-source status/updated/detail from
`/api/status`, licences, plus the about text/version/credits) (the Blood backend already
serves `index.html` for extension-less paths, so a full page load of `/credits`
works; the SPA reads `location.pathname` and renders the credits view instead
of the map shell — no map/API boot required). Style it with the same light
`Share Tech Mono` paper look (scanline background, square corners, centred
single column ~860 px, clear header with brand + a `← BACK TO MAP` link to `/`,
and a footer with version). It is a static list — no data fetching.

- Entry point: a `CREDITS & SOURCES →` link/button at the bottom of the right
  panel pointing at `/credits` (plain `<a href="/credits">` is fine). The
  right panel itself no longer contains DATA SOURCES or ABOUT sections.
- `<title>` should become `Credits & Sources — Situation Monitor Canada`;
  page heading e.g. `CREDITS & SOURCES`.
- Content — a list of everything we use, grouped:
  1. **Data sources** (each row: name, provider, what we use, link, licence/notes):
     - 2025 Canadian federal election — Elections Canada, 45th General Election
       (28 April 2025): Official Voting Results (summary tables 11/12 and
       poll-by-poll results) and 2025 boundary files (Federal Electoral
       Districts, Polling Division Boundaries); <https://www.elections.ca/> and
       the open data dataset <https://open.canada.ca/data/en/dataset/97a2a33c-54cc-4f2e-82c1-047ad8212f05>;
       under the Open Government Licence – Canada. Note: raw data as prepared by
       `fastCanadianElectionView`; advance/special ballots are in the totals but
       have no polling-division geography; static data stored with the backend.
     - Weather alerts — Environment and Climate Change Canada (weather.gc.ca),
       public weather alerts via the MSC GeoMet API
       (`https://api.weather.gc.ca/collections/weather-alerts/items`), Open
       Government Licence – Canada; fetched live by the backend (10-minute
       cache), active = not ended and not expired.
     - Canada base map — Natural Resources Canada, *Atlas of Canada National
       Scale Data 1:1,000,000* (Landmass, Waterbodies, Islands, BoundaryLines;
       2017 release), Open Government Licence – Canada,
       <https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520>;
       stored with the backend and projected to the Elections Canada LCC space.
  2. **Software & tools**:
     - Blood programming language (anomalyco/blood, v0.0.19, pre-alpha) —
       backend HTTP server + live weather pipeline.
     - Svelte 5 + Vite 6 — frontend framework/build.
     - WebGL2 — map rendering in the browser (all geometry precomputed on the
       backend).
     - Mapbox earcut (ISC licence) — triangulation in the data prep scripts
       (vendored in `backend/scripts/vendor/earcut.mjs`).
     - Shapely / GEOS (BSD) — offline polygon preparation for the land base.
     - Share Tech Mono (Carrois Type Design; bundled via
       `@fontsource/share-tech-mono`, SIL Open Font License 1.1).
     - Design/geometry lineage: `byelectionView` (visual language) and
       `fastCanadianElectionView` (election data prep and view maths).
  3. **Notes** (short): static data is hosted by this backend so the app doesn't
     rely on source providers at runtime; the browser only talks to this
     backend; coordinates are origin-relative Elections Canada Lambert
     Conformal Conic (GRS80) metres; this is a local dashboard.
- Keep the rows readable (two-column label/value grid or bordered list rows;
  links accent-coloured; external links `target="_blank" rel="noopener
  noreferrer"`). Must look good at 1600×900 and 1024×768 (scrolls naturally).


### 2021 election in the frontend (multi-election support)

- Map registry / `activeMap`: `'election-2025'` (default), `'election-2021'`,
  `'weather'`. Still exactly one data layer at a time on the land base.
- Right-panel **MAP** selector lists three options in this order:
  1. `2025 GENERAL ELECTION` — `Elections Canada · 343 ridings`
  2. `2021 GENERAL ELECTION` — `Elections Canada · 338 ridings`
  3. `WEATHER WARNINGS` — `Environment Canada · N active alerts`
  Switching follows the same rules (clear other selection, fit extent, update
  URL). All election UI (left summary, party table, legend, RidingDetail,
  candidate bars, poll split, map pick) is driven by the active election's meta
  and detail docs — no hard-coded 2025 fields. Geometry/meta for an election is
  fetched lazily when first selected (or prefetched in parallel) and cached in
  memory; while loading show the usual loading/banner state; fetch errors keep
  the previous map/land base working with a retry path.
- `lib/api.js` takes an election id: `electionsMeta(eid)`, `electionMeta(eid)`,
  `riding(eid, ed)`, `ridingFill(eid, url)`, `ridingBorders(eid, url)`,
  `polls(eid, ed)`, `pollFill(eid, url)`, `pollBorders(eid, url)`,
  `pick(x, y, eid)` → `/api/pick?x=&y=&election=<eid>`. Election geometry URLs
  come from the meta doc (validated `/api/...`). Base map, weather and status
  calls unchanged. `/api/election/...` legacy paths should no longer be needed.
  `/api/pick` responses for the active election; stale pick/detail responses
  guarded when switching maps/elections.
- Party palette additions for 2021-only affiliations (use in `parties.js` for
  colours + abbreviations; keep 2025 values unchanged):
  Free Party Canada `#2f8f8a` (FPC), Maverick Party `#b55d3d` (MAV),
  Pour l'Indépendance du Québec `#5b7fa6` (PIQ), VCP `#8b6fb0` (VCP),
  National Citizens Alliance `#7a6a55` (NCA), CFF - Canada's Fourth Front
  `#c27ba0` (CFF), Parti Patriote `#a0522d` (PPA), Nationalist `#6d7f5b` (NAT).
- Left panel for `election-2021`: election summary / riding detail exactly like
  2025 but from the 2021 meta/detail (title "44th General Election — September
  20, 2021", 338 ridings, its own seats/parties/totals/legend strings and
  source credit "Elections Canada — Official Voting Results (44gedata tables
  11/12 + poll-by-poll)"). Riding detail polling note applies (2021 advance and
  special ballots are in totals only). Left edge tab label still `ELECTION ▸`.
- URL / deep links: `?ed=<ed>` → election-2025 + riding (legacy default);
  `?map=election-2021&ed=<ed>` → 2021 + riding; `?election=2021` accepted as an
  alias for `?map=election-2021`; `?map=election-2025` accepted; `?map=weather`,
  `?alert=<id>` as before. Sync with `replaceState`: alert → `alert=`; weather →
  `map=weather`; election-2021 → `map=election-2021` (+ `ed=` if riding);
  election-2025 → `ed=` only if riding, else clean. Never both `ed` and `alert`.
  Unknown `ed` for the chosen election is ignored quietly. `Esc` clears riding
  and returns to the summary (map fit to extent).
- Credits page: add the 2021 election to the Elections Canada data-source entry
  (official voting results 44th GE tables 11/12 + poll-by-poll + 2021
  boundaries; same Open Government Licence – Canada).


## Addendum: dynamic data sources + poll hover

### `/api/status` source entries (extended)

Each entry in `sources` keeps its existing fields (`id`, `name`, `provider`,
`url`, `ready`, `updated`, `detail`) and adds:

```json
{"id": "election-2025", "kind": "election", "eid": "2025", "map": true,
 "label": "2025 GENERAL ELECTION", "name": "2025 Canadian federal election", ...}
{"id": "election-2021", "kind": "election", "eid": "2021", "map": true,
 "label": "2021 GENERAL ELECTION", "name": "2021 Canadian federal election", ...}
{"id": "weather-alerts", "kind": "weather", "map": true,
 "label": "WEATHER WARNINGS", "name": "Weather alerts", ...}
{"id": "base-map", "kind": "basemap", "map": false,
 "label": "CANADA BASE MAP", "name": "Canada base map", ...}
```

- `kind`: `"election"` | `"weather"` | `"basemap"` (escalate later).
- `map`: whether the source can be selected as the active map layer. Order in
  `sources` is the order shown. Weather stays third, base-map last.
- `eid` only on election sources. `label` is the short uppercase selector
  label. `ready`/`updated`/`detail` as before (weather detail stays
  `"<N> active alerts"`, election detail `"<N> ridings · official voting
  results"`).
- The **frontend right-panel MAP selector is generated from `sources.filter(s
  => s.map)`** (labels from `label`; sublines: election → `s.provider + " · " +
  meta.totals.ridings + " ridings"` (or `s.detail` until meta loads); weather →
  `"Environment Canada · N active alerts"` from the alerts doc or `s.detail`).
  The right panel no longer has a DATA SOURCES list or ABOUT section: all of
  that lives on the credits page. The **credits page fetches `/api/status` and
  builds its Data sources rows from all `sources`** — `name`, `provider`,
  `detail`, `updated`, ready status indicator, link `url` — plus per-id
  licence/notes text from a small local map with a sensible fallback if a
  source id is unknown; the page still renders if `/api/status` fails (static
  fallback rows + the software/tools/about info). Adding a new source in the
  backend must therefore show up without editing hard-coded source arrays in
  the components (the frontend still needs per-kind behaviour: `kind ===
  "election"` → `/api/elections/<eid>/...`, `"weather"` → weather endpoints;
  active map state / URL use the source `id`: `election-2025`, `election-2021`,
  `weather-alerts`; URL `?map=weather` stays accepted as an alias for
  `weather-alerts`).

### Poll detail for hover (`/api/elections/<eid>/polls/<ed>`)

The poll metadata doc gains a `polls` array with one entry per drawn poll
(same order as the fill buffer / `winners` counts):

```json
"polls": [
  {"n": 1, "name": "Salmon Cove--Perry's Cove", "winner": "Liberal",
   "votes": {"Liberal": 58, "Conservative": 39, "NDP-New Democratic Party": 8},
   "electors": 227, "rejected": 0,
   "bbox": [minx, miny, maxx, maxy],
   "rings": [[[x, y], ...], ...]}
]
```

- Poll-local coordinates (identical space to `/fill` and `/borders`: add
  `center` to get map space), rings open (no repeated closing point), rounded
  to 2 dp; all rings of all polygons of the poll (even-odd semantics).
- `winner` is the party name or `null`; `votes` maps party → vote count
  (possibly `{}`); `bbox` is poll-local `[minx, miny, maxx, maxy]`.
- The frontend keeps this list with the poll geometry and, while a riding's
  polls are shown on the election map, hit-tests hover (mousemove, not while
  dragging) with bbox prefilter + even-odd point-in-rings on
  `world - center`; if several polls match, the last one in doc order (the one
  drawn on top) wins. A hovered poll gets an outline highlight on the map
  (dark `#1b211d` ~1.5px / drawn above poll borders) and a tooltip near the
  cursor (square, panel-white, 1px line, mono, no pointer events): poll name
  (`n` + name, e.g. `POLL 12 · Victoria`), party-coloured winner line, votes
  by party sorted desc (swatch + party abbr + count), electors/rejected line,
  and a `no votes recorded` state for empty-vote polls. Clamp/flip the tooltip
  inside the viewport, hide it when the cursor leaves the poll/canvas, during
  drag/wheel zoom, when selection clears or the map switches; touch devices
  just don't get hover. Works for both 2025 and 2021 elections (2021 party
  colours come from the extended palette).


## Addendum 2: base-map layer toggles (lakes / rivers / roads)

New right-panel section **`BASE MAP`** (between MAP and VIEW, same square
toggle style as the old weather switch): three independent toggles —
`LAKES` (default **on**), `RIVERS` (default **off**), `ROADS` (default
**off**). They apply in every map mode (election 2025/2021 and weather).

### Backend: new base geometry files + routes (Natural Earth, static)

`scripts/prepare_land.py` produces (and the Blood server serves from
`data/derived/`):

| file | kind | route | content |
| --- | --- | --- | --- |
| `land_fill.bin` | 7 | `/api/base/geometry/land/fill` | Canada land triangles with lakes cut out (unchanged) |
| `land_fill_solid.bin` | 7 | `/api/base/geometry/land/fill-solid` | Canada land with **interior lakes filled as land** (the country polygon before the interior-lake subtraction; Hudson Bay and the Great Lakes remain water) |
| `coastline.bin` | 8 | `/api/base/geometry/coastline` | ocean + Great Lakes / Hudson Bay coastline of the solid land (drawn always; provides the shoreline outlines for the water that remains when LAKES is off) |
| `lake_shores.bin` | 8 | `/api/base/geometry/lake-shores` | lake / Great Lakes shoreline outlines |
| `province_borders.bin` | 9 | `/api/base/geometry/provinces/borders` | internal provincial borders (unchanged) |
| `rivers.bin` | 10 | `/api/base/geometry/rivers` | major rivers (Natural Earth 1:10m rivers & lake centerlines, clipped to Canada), blue lines |
| `roads.bin` | 11 | `/api/base/geometry/roads` | highways & major roads (Natural Earth 1:10m roads: Major Highway, Secondary Highway, Beltway, Bypass, Road; clipped to Canada), grey lines |

- `/api/base/geometry/land/borders` (old combined coastline+lake shores) is
  replaced by `coastline` + `lake-shores`; update `/api/status` `base-map`
  detail to mention rivers/roads (`"1:10m land, lakes, rivers, roads and
  provincial borders"`).
- New vertex colours (same 12-byte SMCG vertex layout, kind 10/11 are
  `gl.LINES`): rivers `#4a90d9` (74,144,217, a=235); roads `#8c8c84`
  (140,140,132, a=220). Coastline / lake shores keep `#6f7c76`; land fill
  `#e8e4d8`.
- Raw inputs added under `data/raw/naturalearth/`:
  `ne_10m_rivers_lake_centerlines.geojson`, `ne_10m_roads.geojson` (already
  copied). Projection/simplification as for the other base layers: LCC
  map space; coastline/lake shores 450 m, rivers ~400 m, roads ~450 m;
  rivers/roads clipped to Canada (small buffer so border rivers/highways are
  kept), filter roads to the five types above (no ferry routes). Emit line
  segments per consecutive vertex pair.
- `land_fill_solid.bin`: the Canada country polygon before lake subtraction
  (one exterior ring per polygon after simplify), earcut fill, same land fill
  colour.

### Frontend: toggles + render order

- Fetch all seven base buffers at boot (in parallel with the rest):
  `/api/base/geometry/land/fill`, `/api/base/geometry/land/fill-solid`,
  `/api/base/geometry/coastline`, `/api/base/geometry/lake-shores`,
  `/api/base/geometry/provinces/borders`, `/api/base/geometry/rivers`,
  `/api/base/geometry/roads`. (Keep loading gracefully: if rivers/roads fail
  to load, those toggles are disabled/ignored but the map still works.)
- Right-panel `BASE MAP` toggles: square checkbox-style buttons, `LAKES`,
  `RIVERS`, `ROADS` with on/off state (same visual language as the MAP
  options; `aria-pressed`). Persist to `localStorage` (optional but nice);
  toggling marks the map dirty and resets nothing (no refit).
- Per-frame draw order (both modes):
  1. land fill pass with colour + stencil REPLACE 1: use `land_fill` when
     **LAKES on**, `land_fill_solid` when **LAKES off** (with lakes off the
     interior lakes — Great Bear, Great Slave, Winnipeg, etc. — become land:
     the stencil mask includes them so ridings/polls fill them too, and
     `lake_shores` is not drawn; Hudson Bay and the Great Lakes deliberately
     stay water with their `coastline` outlines — Canada looked weird without
     them).
  2. province borders (kind 9).
  3. *election modes only*, stencil `EQUAL 1`: ridings fill (kind 1), ridings
     borders (kind 2), selected-riding outline, poll fill (kind 3), poll
     borders (kind 4) — all as now.
  4. **RIVERS on** → rivers (kind 10) with stencil test disabled (above
     fills, no clipping).
  5. **ROADS on** → roads (kind 11) with stencil test disabled (above
     rivers/borders; lines are pre-clipped to Canada by the backend).
  6. coastline (kind 8) always; **LAKES on** → lake shores (kind 8) too.
  7. *weather mode only*: weather fill (kind 5), weather borders (kind 6),
     selected-alert outline (rings).
  (So in election mode with rivers/roads on, the blue/grey lines sit over
  the party fills but under the coastline and weather overlays; in weather
  mode they sit under the translucent weather fills.)
- Poll hover / selection outlines / fit behaviour unchanged by the toggles.


## Addendum 3: map-only mode + deployment note

**Map-only (no dataset on top).** The user must be able to look at just the
base map with no election or weather layer. The existing `base-map` source in
`/api/status` becomes selectable: `"kind": "basemap"`, `"map": true`,
`"label": "MAP ONLY"` (order stays last: election-2025, election-2021,
weather-alerts, base-map). The dynamic MAP selector therefore shows four
options: 2025 GENERAL ELECTION / 2021 GENERAL ELECTION / WEATHER WARNINGS /
MAP ONLY (subline for MAP ONLY e.g. `Natural Earth · base map — no dataset`).

- `activeMap = 'base-map'` (source id): the renderer draws only the base map
  (land fill/stencil, province borders, coastline, lake shores when LAKES on,
  rivers/roads when toggled on) — no ridings, no polls, no weather polygons,
  no selection outlines; map click does nothing data-wise (don't call
  `/api/pick`). BASE MAP toggles still work. Switching away/back clears the
  previous map's selection as usual; switching to election/weather keeps
  working as specified.
- Left panel for `base-map`: info about what is shown — kicker `BASE MAP`,
  title like `CANADA`, subline `Natural Earth 1:10m · no dataset layer`, a
  short note ("No dataset layer is active. Pick a map under SYSTEM → MAP to
  show election results or weather alerts."), a small legend/state list of
  the base layers (land, lakes — on/off, coastline, province borders, rivers —
  on/off, roads — on/off, matching the current toggles), and the Natural Earth
  source credit. No rider summary, no weather list.
- URL: canonical `?map=base-map` when this mode is active; `?map=weather`
  remains the weather alias; reading `?map=base-map` selects it on load.
  Edge tab when left panel collapsed stays `ELECTION ▸`? No — use `MAP ▸` (or
  keep the active map's short label; simplest: `MAP ▸` in map-only mode,
  `ELECTION ▸` for both elections, `WEATHER ▸` for weather).
- `GET /api/pick` is simply not called in map-only mode.

**Deployment note (future).** This will eventually be hosted at
`situationMonitorCanada.12344man.dev`. Nothing to build now beyond keeping the
frontend strictly same-origin/relative (`/api/...`, `/credits`, no hardcoded
`localhost`/`127.0.0.1` in built assets) and the Blood backend serving
`frontend/dist` + API on one port behind whatever TLS reverse proxy fronts
that hostname (backend keeps binding `127.0.0.1`, `PORT` default 8787).
Mention this in README under a Deployment section; no server-side hostname
hardcoding.


## Addendum 4: official rivers & roads, highway labels

User feedback: Natural Earth rivers/roads are too coarse and misaligned with the
electoral map (e.g. the Bow River must run along Calgary Confederation's south
border, the Trans-Canada Highway along its north border). Use official
Government of Canada sources, and add toggleable highway labels.

### Backend data sources (replaces Natural Earth rivers/roads)

- **Rivers** (`rivers.bin`, kind 10, lines, still `#4a90d9` a=235):
  Natural Resources Canada — *Atlas of Canada National Scale Data 1:1,000,000 —
  Rivers* (`AC_1M_Rivers_sparse`, NRCan GeoGratis, Open Government Licence –
  Canada). Source CRS is NAD83 Canada Atlas Lambert (LCC: lat0 49, lon0 -95,
  sp1 49, sp2 77, FE/FN 0) — reproject via pyproj (prep command becomes
  `uv run --with shapely --with pyproj python scripts/prepare_land.py`) into
  our map-space LCC, clip to Canada (small buffer, ~0.02°), simplify lightly
  (≈15–20 m) and emit line segments. Keep all watercourse types in the layer
  (River etc.). Raw source + NRN downloads go to a temp/cache dir (not
  committed): document the URLs in the script; remove the old
  `data/raw/naturalearth/ne_10m_rivers_lake_centerlines.geojson` and
  `ne_10m_roads.geojson` files.
  **Boundary alignment refinement:** where a river stretch runs along an
  electoral-district boundary (the 2025 or 2021 riding rings are available in
  `data/raw/election-2025/ridings.json` / `election-2021/ridings.json`), align
  that stretch onto the boundary line so boundary rivers (e.g. Bow River along
  Calgary Confederation 48005) render exactly on the border. Suggested: for
  each river vertex, find nearest riding-boundary point; runs of ≥ ~6
  consecutive vertices within ~130 m of the boundary and roughly parallel to
  it (|cos| ≥ 0.8) and ≥ ~600 m long get snapped (replace with nearest
  boundary points, keeping river direction); leave everything else untouched.
  Verify: Bow River within ~10 m of the 2025 Calgary Confederation (48005)
  boundary along its shared stretch (it was ~70 m off before snapping).
- **Roads** (`roads.bin`, kind 11, lines, still `#8c8c84` a=220): Statistics
  Canada — *National Road Network (NRN)*, province/territory GeoPackages
  `https://geo.statcan.gc.ca/nrn_rrn/<pr>/nrn_rrn_<pr>_GPKG.zip` for
  ab,bc,mb,nb,nl,ns,nt,nu,on,pe,qc,sk,yt (≈1.55 GB total; download/cache in a
  temp dir, extract only the `*_GPKG_en.gpkg`, delete after processing, or
  keep in a gitignored cache if you prefer). Table `<PREFIX>_ROADSEG`; keep
  `ROADCLASS IN ('Expressway / Highway', 'Freeway', 'Arterial')`; geometry is
  GPKG-binary WKB in EPSG:4617 (lon/lat) — decode + project; clip to Canada
  (~0.02° buffer), simplify ≈8–12 m (keep city-level fidelity — NRN lines sit
  within metres of riding boundaries), emit line segments. Verified sample:
  NRN "Trans-Canada Highway / 16 Avenue" (route 1) sits at 0.0 m from
  Calgary Confederation's north boundary, Deerfoot Trail (route 2) along its
  east boundary.
- **Road labels** — new route `GET /api/base/road-labels` → JSON
  (`application/json`), file `data/derived/road_labels.json`:

  ```json
  {"count": 1234, "labels": [
    {"text": "HWY 1 · TRANS-CANADA HIGHWAY", "x": -1650123.0, "y": -1441234.0,
     "angle": 12.5, "length": 4200.0}
  ]}
  ```

  Built from the kept major-road arcs: `text` = uppercase display string —
  route = first non-empty `RTNUMBER1..5`; name = first usable of
  `RTENAME1EN..4EN` then `L_STNAME_C`/`R_STNAME_C` (ignore `None`/`Unknown`/
  empty). Rules: route + name → `HWY <route> · <NAME>` (e.g.
  `HWY 201 · STONEY TRAIL`); route only → `HWY <route>`; name only → `<NAME>`;
  skip arcs with neither. Anchor = arc midpoint (interpolate along the kept
  arc), `x`/`y` in map space, `angle` = road direction at the anchor in
  degrees counter-clockwise from +x in map space normalised to (-90, 90]
  (frontend rotates screen text by `-angle`), `length` = arc length in metres
  (used for priority/decluttering). Only arcs with length ≥ ~600 m produce an
  anchor; dedupe same `text` anchors within ~5 km keeping the longest arc.
  Expect on the order of 1–5k labels nationwide. Keep the JSON compact
  (round coordinates to 1 dp, angle 1 dp, length integer).
- `/api/status` `base-map` detail updated to e.g. `"Natural Earth land/lakes ·
  NRCan rivers · StatCan NRN roads · provincial borders"`. Capability of the
  other base routes (land fill/fill-solid, coastline, lake shores, province
  borders) is unchanged. README/credits list the new official sources.
- Tests: new routing for `/api/base/road-labels`; SMCG kinds 10/11 still valid;
  prep sanity numbers: rivers feature/segment count, snap counts, roads arcs /
  km, labels count, Bow River distance-to-48005-boundary before/after.

### Frontend: highway labels

- Fetch `/api/base/road-labels` at boot in parallel with the other base
  buffers (optional/non-fatal; if missing, the label toggle is unavailable and
  everything else works).
- Right-panel `BASE MAP` section: add a `ROAD LABELS` toggle that is **only
  shown when `ROADS` is on** (when ROADS is off it disappears entirely).
  Default ON; persisted with the other base toggles in `localStorage`. It is
  independent of LAKES/RIVERS.
- When ROADS + ROAD LABELS are on (any map mode: 2025, 2021, weather, map
  only): draw the labels over the map — small uppercase Share Tech Mono
  (~9–10 px CSS), dark ink (`#3f4642` or `--text` at ~85% opacity) with a
  `--bg`-coloured halo/outline so they stay readable over road lines, rivers,
  party fills and weather tints. Render in a dedicated 2D-canvas overlay (fixed,
  full-viewport, `pointer-events: none`, `aria-hidden`, between the WebGL
  canvas and the scanline/panel layers, above the map lines) that is redrawn
  whenever the map redraws (view change, resize, toggles, map switch) — no
  continuous loop. Transform: map world → screen via the map's current view;
  rotation `-angle` (CSS/screen sense); keep text upright per backend's
  (-90, 90] angle. Cull offscreen; declutter greedily by `length` desc: skip a
  label whose padded rotated bounding box intersects an already placed label
  (also don't draw labels under the open panels' covered area? drawing under
  the panels is harmless since they're opaque; just skip off-viewport).
  Zooming in reveals more labels automatically. Hide/clear labels when ROADS is
  off, ROAD LABELS is off, or labels failed to load. Labels must not intercept
  pointer events (poll hover, drag, click unchanged).
- Credits: Data sources — add "Rivers — Natural Resources Canada, Atlas of
  Canada 1:1,000,000 — Rivers (Open Government Licence – Canada)" and "Roads —
  Statistics Canada, National Road Network (NRN) (Open Government Licence –
  Canada)", and trim the Natural Earth entry to land/lakes/provincial borders.
  Per-source notes fallback entries in the credits page's local map (base-map
  id text) should reflect the official river/road sources.
- Verify with headless Chrome: select Calgary Confederation (`?ed=48005`, 2025
  election), turn ROADS + RIVERS on (labels default on) → screenshot shows the
  Bow River on the riding's south boundary, Hwy 1 / 16 Avenue along the north
  boundary, Deerfoot Trail (Hwy 2) along the east, labels like
  `HWY 1 · TRANS-CANADA HIGHWAY`, `HWY 2`, `HWY 201 · STONEY TRAIL`,
  `CROWCHILD TRAIL` legible and upright-ish; toggle ROAD LABELS off → labels
  vanish; toggle ROADS off → ROAD LABELS control disappears and labels vanish;
  check at country zoom (1600×900), 1280×800, weather mode, 2021, map-only;
  no console errors, only 127.0.0.1:8787 requests. Save screenshots as
  `/tmp/opencode/rd-official-*.png`.

## Addendum 5: outlines are topmost

Any highlight outline — the **selected riding outline**, the **hovered poll outline** and the
**selected alert outline** — must be drawn **on top of everything else on the map**:
above land fill, ridings, polls, rivers, roads, coastline/lake shores, weather fills and
borders, and above the road-label overlay. Previously they were drawn inside the WebGL
layer order (alongside/under later layers such as coastline, weather and labels).

- Move outline rendering out of the WebGL layer passes (no duplicate GL outline) into a
  top overlay layer (2D canvas above the label canvas, or the same overlay canvas drawn
  after the labels). Outlines are ~2–2.5 CSS px dark (`#1b211d`) with a subtle `--bg`
  halo/under-stroke so they stay crisp over party fills, roads, weather tints and labels.
- Keep the previous clipping semantics: selected-riding and hovered-poll outlines are
  still clipped to land when lakes are on (and use the solid-land mask when lakes are
  off) — clip the 2D overlay with a cached `Path2D` built from the `land/fill` (or
  `land/fill-solid`) triangles; the selected-alert outline is never land-clipped (alerts
  may cover water) and is drawn last/topmost. Order within the overlay: selected riding →
  hovered poll → selected alert.
- Redraw with the existing render/overlay sync (view changes, pan, zoom, resize, toggles,
  selection/hover changes, map switches); hide when no selection/hover; pointer events
  still pass through; labels remain independent (toggling ROAD LABELS does not remove
  outlines, and labels stay below outlines).

## Addendum 6: current temperature map (MSC SWOB real-time)

New live data map: **current temperatures across Canada** from the Meteorological
Service of Canada (MSC) real-time surface weather observations (SWOB) via the
MSC GeoMet OGC API — same family as the weather alerts feed. Shown as a smooth
colour field over the land base with a fixed **black → red** temperature ramp,
plus a left-panel legend / stats / station list and station markers.

### Data source & pipeline (backend, Blood)

- Fetch pages from
  `https://api.weather.gc.ca/collections/swob-realtime/items?f=json&lang=en&datetime=<now-75min>/..&limit=20000&offset=<k>&properties=tc_id-value,stn_nam-value,air_temp,date_tm-value`
  (`properties` trimming works and keeps the payload small; `limit=20000` works;
  in one 20-minute window ~8.5k records; paginate by `offset` until
  `numberReturned < limit` or no features). Use previous 75 minutes so hourly
  and 10-minute reporters are both captured.
- Deduplicate by station code `tc_id-value`, keeping the record with the latest
  `date_tm-value` that has a numeric `air_temp`. Station name =
  `stn_nam-value`; coordinates = feature geometry `[lon, lat, elev]` (project
  lon/lat → map-space LCC). Keep stations with lat in [40, 85], lon in
  [-142, -50], temp in [-70, 60].
- Compute `min`, `max`, `mean` (1 dp) over station temps.
- Build a **180 × 180-cell regular grid** over the canonical map extent
  (`[-2680477.51, -2712066.03, 2680477.61, 2712065.85]`; 181 × 181 vertices).
  Temperature at each grid vertex = **Voronoi-style nearest-station blend**
  (user: "we shouldn't revert to the mean, but instead have a voronoi style
  thing in the background to blend between different stations"): take the
  **3 nearest stations** (Euclidean distance in map space) and blend only
  those with weights `1 / d^3` (d in metres; if d = 0 use that station's temp
  exactly), normalised over the 3 — **no epsilon, no all-station average, no
  global-mean fallback**. Far from stations the nearest station dominates
  (each station's Voronoi cell carries its own reading — remote Nunavut shows
  the nearest Arctic station's temperature, not the national mean), and the
  transition between neighbouring stations blends smoothly across their
  Voronoi boundary. Clamp the result to [-60, 60] °C then map through the
  colour ramp. Emit 2 triangles per cell in a new SMCG kind **12** buffer
  (`data/temperature/fill.bin`, vertex colour = ramp RGB, alpha 255; ~2.35 MB).
  The grid covers the whole rectangle including ocean/US — the frontend clips
  it to land with the stencil mask.
- **Colour ramp (fixed, consistent): black → purple → blue → green → yellow → red
  → white**, range **−60 °C … +50 °C** (user: "colour range should be -60 to 50";
  white at the top for temperatures over ~50 °C). Temps ≤ −60 clamp to black,
  ≥ +50 clamp to white. Linear RGB interpolation between these stops (also
  returned in the doc so the frontend legend/swatches match):
  | t (°C) | colour |
  | --- | --- |
  | -60 | `#000000` (black) |
  | -45 | `#4a1a8a` (dark purple) |
  | -30 | `#7a3fd0` (purple) |
  | -15 | `#2f6fd0` (blue) |
  | 0 | `#2fa14a` (green) |
  | 15 | `#f0d020` (yellow) |
  | 30 | `#dc2a1e` (red) |
  | 40 | `#e0301f` (red) |
  | 50 | `#ffffff` (white) |
  (> 50 °C is white.)
- Refresh policy like weather alerts: TTL 300 s, `?refresh=1` forces, failure
  with previous cache keeps serving it, no cache + failure → 503. Persist
  `data/temperature/doc.json` + `data/temperature/fill.bin` atomically; load
  the cache at startup. (Live fetch may take ~2–6 s; blocking the loop like
  the weather refresh is acceptable.)
- New endpoints:
  - `GET /api/temperature` (optional `refresh=1`) →
    ```json
    {
      "source": "Environment and Climate Change Canada — MSC GeoMet (SWOB real-time surface observations)",
      "source_url": "https://weather.gc.ca/",
      "api_url": "https://api.weather.gc.ca/collections/swob-realtime/items",
      "fetched_at": "2026-12-26T01:12:05Z", "fetched_at_epoch": 1234567890,
      "unit": "°C", "count": 612,
      "min": -34.5, "max": 12.8, "mean": -7.2,
      "scale": {"min": -60, "max": 50, "stops": [{"t": -60, "color": "#000000"}, {"t": -45, "color": "#4a1a8a"}, {"t": -30, "color": "#7a3fd0"}, {"t": -15, "color": "#2f6fd0"}, {"t": 0, "color": "#2fa14a"}, {"t": 15, "color": "#f0d020"}, {"t": 30, "color": "#dc2a1e"}, {"t": 40, "color": "#e0301f"}, {"t": 50, "color": "#ffffff"}]},
      "grid": {"cols": 180, "rows": 180, "bbox": [-2680477.51, -2712066.03, 2680477.61, 2712065.85]},
      "stale": false,
      "fill_url": "/api/temperature/geometry/fill",
      "stations": [
        {"id": "XHA", "name": "HARROW CDA AUTO", "temp": 0.3,
         "observed": "2026-12-26T00:36:00.000Z", "x": 123456.7, "y": -987654.3}
      ]
    }
    ```
    `stations` sorted by `temp` desc (hottest first); `x`/`y` map space (1 dp);
    `temp` 1 dp.
  - `GET /api/temperature/geometry/fill` → SMCG kind 12 binary
    (`data/temperature/fill.bin`, `application/octet-stream`, exact
    Content-Length).
  - `/api/status` sources order becomes: `election-2025`, `election-2021`,
    `weather-alerts`, **`temperature`**, `base-map`. Temperature entry:
    `{"id": "temperature", "kind": "temperature", "map": true, "label":
    "TEMPERATURE", "name": "Current temperatures", "provider": "Environment
    and Climate Change Canada", "url": "https://weather.gc.ca/", "ready":
    <cache loaded>, "updated": <fetched_at or null>, "detail": "<count>
    stations · mean <mean> °C"}`.
- Tests: routing (`/api/temperature`, `/api/temperature/geometry/fill`), the
  Voronoi k-nearest blend (far grid vertex ≈ nearest station, not mean; smooth
  midpoint blend between two stations; exact match at station location), ramp
  endpoints (`-60 → #000000`, `0 → #2fa14a`, `50 → #ffffff`, `-80 → #000000`,
  `> 50 → #ffffff`), SMCG kind 12, doc/fill consistency; verify live after
  restart with curl.

### Frontend: temperature view

- `activeMap` gains the dynamic source `temperature` (`kind === 'temperature'`,
  already comes from `/api/status` so the MAP selector picks it up — label
  `TEMPERATURE`, subline e.g. `Environment Canada · N station temperatures` /
  `s.detail`). URL: `?map=temperature` canonical, read on load; left edge tab
  when collapsed `TEMP ▸`. Fetch `/api/temperature` lazily on first selection
  (or prefetch at boot — your call), cache doc + fill in memory; refresh
  button/support for `?refresh=1` reloading both + `/api/status`. Errors/loading
  states like weather; failures must not break the land base or other maps.
- Renderer: new layer `temperature` (SMCG kind 12, triangles, vertex colours,
  same 12-byte vertex layout). Temperature-mode draw order per frame:
  1. land fill (lakes on → land/fill, lakes off → land/fill-solid) colour +
     stencil REPLACE 1 (as today);
  2. temperature grid (kind 12) drawn with **stencil EQUAL 1** → clipped to
     land (lakes stay `--bg` when lakes on; land-filled when lakes off);
  3. province borders (kind 9) — after the temp fill so they stay visible;
  4. rivers (if on) → roads (if on);
  5. coastline (kind 8) + lake shores (when LAKES on);
  6. overlay: road labels (if on) → station markers → outlines.
  No ridings, polls or weather polygons in this mode. BASE MAP toggles keep
  working. (The black→red field is opaque; coastline/province borders, road
  labels with their paper halo, and station markers must stay legible on top
  of it.)
- Station markers + hover/selection (2D overlay, drawn with the other overlay
  layers; above the temperature fill, below panels; pointer events pass
  through to the GL canvas for pan/zoom):
  - Draw a small dot at each station's map position (≈2.5 px radius, fill
    `--bg`/white, 1.5 px dark `#1b211d` ring so it reads on black and red
    areas). Hide dots when zoomed far out? (they're small; culling offscreen
    is enough — you may thin them if visually noisy, but show on hover always).
  - Hovering within ~10 px of a station dot shows a small tooltip near the
    cursor: station name (uppercase), big temp (`-3.6 °C`, coloured with the
    ramp colour for that temp but keep readable — e.g. text in ink with a
    colour swatch), `observed HH:MM UTC`; hovered dot enlarges/highlights.
  - Clicking a station dot (or a station row in the left panel) selects it:
    zoom the map to the station (e.g. fit a ~500 km bbox around it in the
    visible strip), mark it with a clear ring outline (topmost outline rules),
    show its row highlighted; Esc / clicking empty map clears the selection
    and fits the extent. Clicking the map away from a station clears
    selection (do not call `/api/pick` in this mode). Keep it simple and
    robust; if station selection proves fiddly, at minimum hover tooltip must
    work.
- Left panel in temperature mode (`TemperaturePanel`):
  - header: kicker `CURRENT CONDITIONS`, title `TEMPERATURE`, subline
    `ENVIRONMENT CANADA · WEATHER.GC.CA` (link), refresh button, `updated
    HH:MM UTC · N stations` (+ `stale cache` note if flagged).
  - summary stats: `MIN` / `MEAN` / `MAX` °C with swatches using the ramp
    colour at those values (e.g. −34.5 / −7.2 / 12.8 °C).
  - legend: horizontal continuous gradient bar built from `scale.stops`
    (black → purple → blue → green → yellow → red → white, clamped to
    `[scale.min, scale.max]` = −60…+50) with tick labels at −60, −50, …,
    50 and a `°C` caption (note that ≥ 50 °C is white); explain the fixed
    range & that the field is a Voronoi-style blend of each grid point's
    nearest stations (remote areas take the nearest station's reading, not a
    national average).
  - station list (scrollable, `stations` order = hottest first): each row =
    colour swatch (ramp at temp), station name, temperature (`−3.6°C`),
    observed `HH:MM UTC`; selected row highlighted & scrolled into view when
    chosen; whole panel body scrolls cleanly at 1600×900 / 1280×800 / 1024×768.
  - loading / error / retry states.
- Credits: add `Current temperatures — Environment and Climate Change Canada,
  MSC GeoMet SWOB real-time surface weather observations (Open Government
  Licence – Canada), fetched live by the backend; Voronoi-style nearest-station
  blended colour field with a black→purple→blue→green→yellow→red→white ramp`; per-id notes fallback for id `temperature`.
  Also mention MSC GeoMet in the weather-alerts entry text if not already.
- Verify with headless Chrome: select TEMPERATURE via the selector and via
  `?map=temperature`; screenshot 1600×900 (and 1280/1024) showing the black→red
  temperature field clipped to Canada (lakes/Hudson Bay as bg when LAKES on),
  province borders/coastline/rivers/roads/labels legible, station dots; hover a
  station → tooltip with name/temp/time; click a station → zoomed & ring
  highlight, left row highlighted; Esc/empty click clears; refresh button
  reloads; BASE MAP toggles still work in this mode; left panel legend ticks &
  stats; no console errors; only 127.0.0.1:8787; other maps (2025, 2021,
  weather, map-only) unaffected. Screenshots `/tmp/opencode/rd-temp-*.png`.

Note (MSC): both live weather datasets come from the Meteorological Service of
Canada's MSC GeoMet API (`api.weather.gc.ca`): weather alerts
(`collections/weather-alerts`) and current temperatures
(`collections/swob-realtime`). Credits should name MSC GeoMet for both.

## Addendum 7: touch gestures (pinch zoom, two-finger pan, no rotation)

The user is using the map on a phone: two-finger pinch zoom does nothing today
(single-finger drag works via the single-pointer path). Add proper multi-touch
support in `frontend/src/lib/map.js` (and make sure the surrounding UI behaves
on phone-sized viewports):

- Track all active pointers in a `Map` (pointerId → last client position); keep
  the existing single-pointer drag/click behaviour for mouse, pen and
  single-finger touch (click threshold < ~4 px CSS, drag pans).
- When **two (or more) touch/pen pointers** are down: enter pinch mode.
  - Compute the two pointers' distance and midpoint on each move (any two
    active pointers; extra pointers ignored). Scale factor =
    `currentDistance / startDistance` applied to the view scale captured when
    the gesture started (clamp to the normal current min/max scale, including
    the strip-aware limits).
  - Anchor the zoom at the midpoint using the world point under the starting
    midpoint: keep that world point under the *current* midpoint (so moving
    both fingers also pans while pinching). `cx = wx - (midX - W/2)/scale`,
    `cy = wy + (midY - H/2)/scale` (device px, same convention as the wheel
    handler).
  - **Never rotate** the map (ignore finger angle/spread rotation).
  - Marker `markDirty()` only; no refit; clamp view as usual.
- Gesture lifecycle: pointerup/pointercancel removes that pointer. If one
  pointer remains after a pinch, re-baseline the single-pointer drag from that
  pointer's current position (no jump). A gesture that used two pointers must
  not fire `onPick`/click, must not trigger hover tooltips, and must not leak
  pointer capture. Touch pointers should not start hover-tooltip logic.
  Also add `gesturestart`/`gesturechange`/`gestureend` preventDefault on the
  canvas (older iOS Safari page-pinch guard) and keep `touch-action: none` /
  `user-select: none` on the canvas; page viewport meta stays as is (no
  disabling of browser accessibility zoom globally).
- Phone-sized viewports: make sure the map stays usable — e.g. at 390×844
  with one/both panels open the insets currently subtract fixed 330/350 px
  widths and can exceed the viewport (negative strip). Clamp/derive insets so
  the fit rect is always valid on narrow screens (e.g. treat panels as
  full-width drawers and/or only inset while a positive strip remains; at
  minimum the map, pinch/drag, edge tabs and × buttons must work without
  horizontal overflow and panels must scroll if taller than the viewport).
  Don't break desktop/tablet behaviour (1024/1280/1600 tests).
- Verify with headless Chrome mobile emulation + CDP `Input.dispatchTouchEvent`
  (two touch points): pinch-out zooms in around the midpoint (scale roughly
  doubles when distance doubles), pinch-in zooms out, pinch + two-finger drag
  pans while zooming, anchor stays under the midpoint, no rotation occurs for
  rotated two-finger gestures (e.g. one finger up/one down rotates the pair
  but scale unchanged → view unchanged), single-finger drag still pans,
  no click/pick after a pinch, mouse wheel/click drag unaffected, phone
  viewport 390×844 layout usable (panels open/close, no overflow, pinch works
  with panels closed and with one panel open). Screenshots optional.

## Addendum 8: fast on slow networks (compression, lazy loading, caching)

Goal: make the app usable on slow links. Today the default view pulls ~35 MB
uncompressed (all elections/base layers incl. rivers 7.3 MB + roads 12.7 MB +
labels 2 MB + weather + temperature on boot) with `Cache-Control: no-store`
everywhere and `fetch(..., {cache:'no-store'})` on every call. Fix on both
sides.

### Backend (Blood)

1. **Precompressed static siblings** — new `backend/scripts/compress_assets.mjs`
   (Node stdlib `zlib`): for every file under `backend/data/derived/**` (json +
   bin) and `frontend/dist/**` (skip `.br`/`.gz`, skip fonts `.woff2/.woff`),
   write `<file>.br` (brotli quality 11, lgwin 24, size hint) and `<file>.gz`
   (gzip level 9) next to it, skipping when an up-to-date sibling already
   exists (`--force` to redo). Print totals/savings. Run it after prep /
   frontend build — `run.sh` must invoke it before starting the server
   (`node backend/scripts/compress_assets.mjs`, cwd-independent) — and mention
   it in README. Precompressed sizes observed: ridings_fill 751 KB,
   ridings_borders 500 KB, land_fill 378 KB, coastline 183 KB, lake_shores
   139 KB, rivers 1.67 MB, roads 3.37 MB, road_labels 424 KB, polls docs
   ~5-10× smaller, JS 50 KB, CSS 7 KB.
2. **Content-Encoding negotiation** in the Blood server:
   - Parse `Accept-Encoding` on requests: prefer `br` if accepted, else `gzip`,
     else identity (simple token match ignoring q-values is fine; handle `*`).
   - For every disk-served derived/static response (elections meta/ridings/
     polls/geometry, `/api/base/...`, static frontal dist files incl. JS/CSS/
     index.html; keep `/api/weather/*`, `/api/temperature*`, `/api/status`
     dynamic) serve the `.br`/`.gz` sibling when present for the chosen
     encoding with `Content-Encoding: br|gzip`, `Content-Length` = compressed
     byte length, `Vary: Accept-Encoding`, same Content-Type; fall back to raw
     when no sibling / identity. Works for `HEAD` too. SMCG binaries are
     transparently decoded by the browser fetch.
   - **Dynamic JSON** (`/api/weather/alerts`, `/api/temperature`, optionally
     `/api/status` and weather/temperature geometry): gzip on the fly with
     `std.compress.gzip.compress` when the client accepts gzip (and not br-only
     pretending; if `br` only, either serve identity or gzip is not accepted —
     check gzip token) — set `Content-Encoding: gzip`, `Content-Length`,
     `Vary: Accept-Encoding`. (Weather alerts 394 KB → ~55 KB; temperature doc
     59 KB → 14 KB; weather fill/borders 93/69 KB → 22/18 KB.) Cache gzipped
     bytes in memory if cheap.
3. **Cache-Control policy** (instead of blanket no-store):
   - frontend `/assets/*` (content-hashed): `Cache-Control: public, max-age=31536000, immutable`.
   - other static (`/`, SPA fallback `index.html`, etc.): `Cache-Control: no-cache`.
   - disk-derived API data (`/api/elections/...`, `/api/base/geometry/...`,
     `/api/base/road-labels`): `Cache-Control: public, max-age=3600`.
   - dynamic APIs (`/api/status`, `/api/weather/*`, `/api/temperature*`,
     `/api/pick`, 4xx/5xx): `Cache-Control: no-store`.
   - Keep CORS header on `/api/*`, traversal 404s, exact Content-Length etc.
4. Tests: encoding negotiation (br/gzip/identity/HEAD, q/`*` handling, Vary,
   Content-Length == encoded bytes, compressed body decodes to the raw file
   for a sample), cache headers per class, dynamic gzip for weather/temperature,
   fallback when sibling missing; `blood check/test/lint` clean, rebuild +
   restart 8787. Verify with curl `-H 'Accept-Encoding: br'`, `gzip`, none,
   `br;q=0, gzip` etc. against a geometry binary, JS asset, meta, weather
   alerts, temperature doc, static index; report compressed sizes.

### Frontend

1. **Lazy loading + boot priority** (keep all existing behaviour/tests working):
   - Critical boot (parallel): `/api/status`, active election (default 2025)
     meta + ridings fill + ridings borders, base `land/fill`, JS/CSS/fonts.
     Start the status/meta/geometry fetches immediately (they are the long
     pole); paint the map as soon as land + ridings fill + meta are in (do not
     wait for every optional buffer). Ridings borders / coastline /
     lake_shores / province borders can be applied when they arrive (fetch
     them right away in parallel or right after first paint — progressive
     draw; keep a calm loading indicator in the map banner until the default
     view is complete).
   - Deferred on demand:
     * `land/fill-solid` — fetch on first use (LAKES turned off) or background
       after first paint; toggle handles brief loading.
     * weather alerts doc + geometry — fetch on first selection of WEATHER
       WARNINGS (selector subline falls back to `status` `detail`, e.g.
       `151 active alerts`, until the doc is loaded); show existing
       loading/error/retry states; refresh button reloads. (Boot no longer
       fetches weather.)
     * rivers / roads / road-labels — fetch on first enabling of the RIVERS /
       ROADS toggle (labels with roads); while loading show a disabled/loading
       state on the toggle rather than blocking; persisted enabled toggles
       trigger their fetch after first paint; failure keeps existing `n/a`
       fallback.
     * temperature — stays lazy on first selection; 2021 election stays lazy.
   - Make sure pick/hover/refresh/selection logic still works when layers
     arrive asynchronously, and existing test suites (which may assume layers
     are present after boot) are updated to trigger/await lazy loads.
2. **`lib/api.js` cache modes**: stop forcing `cache: 'no-store'` on the
   cacheable disk-derived endpoints (elections meta/ridings/polls/geometry,
   base geometry, road-labels → `cache: 'default'`, letting the backend's
   `Cache-Control: public, max-age=3600` work); keep `cache: 'no-store'` for
   dynamic ones (`/api/status`, `/api/weather/alerts`, `/api/temperature`,
   `/api/pick`). Refresh calls still bypass cache.
3. **Verify on throttled networks** with headless Chrome CDP
   `Network.emulateNetworkConditions` (+ `Network.setCacheDisabled(true)` for
   cold runs, cache enabled for warm runs):
   - Profiles: e.g. Fast 3G (download ~1.6 Mbps = 200000 B/s, latency 150 ms)
     and Slow 3G (download 400 kbps = 50000 B/s, latency 400 ms); also a
     3 Mbps / 100 ms case if useful.
   - Measure & report: cold default view — total bytes transferred and time to
     first map paint (land + ridings visible, no blocking banner) and time to
     full default view; then first-time weather select, 2021 switch,
     temperature, roads/rivers toggle (bytes + seconds each); warm repeat
     visit with cache enabled (bytes/time — should be tiny/near-instant).
     Compare with current numbers (default boot was ~35 MB raw / many seconds).
   - Confirm deferred layers are NOT requested on initial load; console clean;
     only 127.0.0.1:8787; all existing tests pass (adapted where they assumed
     eager loading).
   - README notes on `compress_assets.mjs` + run.sh I'll handle; report your
     measured numbers in the final message.

## Addendum 9: multiple enabled layers, grouped MAP list, no MAP ONLY entry

User change: layers can be enabled **simultaneously** (e.g. Weather Warnings +
Temperature, or an election + Weather Warnings); the MAP list is grouped into
subcategories (`POLITICAL`, `WEATHER`); **MAP ONLY is removed** (turning every
layer off is "just the map"); the left panel shows the **most recently enabled**
layer when several are on (re-enable = disable then enable again; UX to be
revisited later).

### `/api/status` (backend)

- Add `"group": "POLITICAL"` to `election-2025` and `election-2021`;
  `"group": "WEATHER"` to `weather-alerts` and `temperature`; `base-map` keeps
  `kind: "basemap"` but **`"map": false`** again (not selectable as a layer),
  label `"CANADA BASE MAP"` (no longer `MAP ONLY`), no group needed. Order of
  sources unchanged: election-2025, election-2021, weather-alerts,
  temperature, base-map. Everything else about the sources unchanged.
- No other backend/API changes (temperature/elections/weather endpoints as-is;
  `/api/pick` unchanged — the frontend decides which pick result to use).

### Layer model (frontend)

- Replace the single `activeMap` with an **ordered list of enabled layers**
  `enabledLayers: string[]` of source ids in enable order (oldest → newest;
  the **last** entry is the most recently enabled). Default on first load (no
  URL state): `['election-2025']`.
- Allowed combinations: at most **one election** layer at a time (enabling 2021
  while 2025 is enabled swaps them: disable 2025 + its selection/polls, add
  2021 as newest). `weather-alerts` and `temperature` are independent and can
  both be enabled, with or without an election layer. Enabling an already
  enabled layer isn't a thing (click = disable); disabling removes it from the
  list; re-enabling appends it (moves it to newest).
- Disabling a layer clears that layer's selection state: election → selected
  riding, riding detail, polls, outlines; weather-alerts → selected alert;
  temperature → selected station. Its lazy data (election geometry/meta,
  weather doc/geometry, temperature doc/fill) is still fetched on first enable
  and cached; disabling does not discard caches.
- Right-panel `MAP` section becomes **grouped toggle lists**: group heading =
  `source.group` in order of first appearance (`POLITICAL`, `WEATHER`);
  entries = `sources.filter(s => s.map)`; each entry is a checkbox-style
  toggle (square indicator filled ✓ when enabled, accent border/panel-hi when
  enabled; `aria-pressed`), label + subline as before. **No MAP ONLY entry**
  (base-map has `map: false` so the dynamic list excludes it automatically).
  Clicking toggles the layer. BASE MAP toggles (lakes/rivers/roads/labels),
  VIEW (reset view + controls) and CREDITS stay.
- **Left panel = the most recently enabled layer** (last entry of
  `enabledLayers`): election layer → election summary / riding detail (that
  election); weather-alerts → weather panel; temperature → temperature panel;
  **no layers enabled → base-map info panel** (the existing BaseMapPanel:
  kicker BASE MAP / CANADA / "No layers enabled. Enable layers under SYSTEM →
  MAP…", base-layer state list reflecting toggles, Natural Earth credit etc.).
  Selecting a feature on the map does NOT change which layer's panel is shown
  (selection detail appears inside that layer's panel when it becomes the
  most-recently-enabled layer again). Left edge tab when collapsed: `ELECTION ▸`
  (election most recent), `WEATHER ▸` (weather-alerts), `TEMP ▸` (temperature),
  `MAP ▸` (none enabled).
- Refresh buttons / loading / error / retry states live in each layer's own
  left panel as today (weather refresh, temperature refresh); degraded/failed
  layers never block other enabled layers or the base map.

### Render composition (bottom → top, every frame)

1. land fill colour + stencil REPLACE 1 (land/fill if LAKES on, land/fill-solid
   if off, as today).
2. **Temperature enabled** → temperature grid (kind 12) with stencil EQUAL 1
   (clipped to land).
3. province borders (kind 9).
4. **Election layer enabled** → ridings fill (kind 1, stencil EQUAL 1) →
   ridings borders (kind 2, stencil EQUAL 1) → poll fill (kind 3, stencil
   EQUAL 1, center offset) → poll borders (kind 4, offset) when polls are
   loaded for the selected riding.
5. rivers (if on) → roads (if on).
6. coastline (kind 8) + lake shores (if LAKES on).
7. **Weather Warnings enabled** → weather fill (kind 5) → weather borders
   (kind 6). (Weather polygons are translucent and sit on top of election
   fills/temperature/roads as before.)
8. 2D top overlay: road labels (if ROADS+labels on) → station dots (if
   temperature enabled and loaded) → outlines, topmost: land-clipped group
   (selected riding outline, hovered poll outline) then unclipped group
   (selected alert outline, selected station ring), alert/station last.
   (Existing land-mask/2D composite outline mechanism unchanged.)
   So: temperature + weather-warnings = temperature field with alert polygons
   on top; election + weather-warnings = familiar ridings with alert overlay;
   election + temperature = ridings cover the temperature field (temperature
   is the bottom data layer; acceptable for now); anything with no layers =
   pure base map. Polls/riding detail only when an election layer is enabled
   and a riding is selected.

### Selections & map interaction with multiple layers

- Single selection focus across layers: `selectedEd` (riding, needs an
  election layer enabled), `alertId` (weather-alerts enabled), `stationId`
  (temperature enabled) — selecting any one clears the other two. Esc or a
  click on empty map clears the selection (all three) and refits the extent.
  Selection outlines/highlights/tooltips only for enabled layers.
- Hover (mouse): station-dot hover tooltip when temperature is enabled and the
  cursor is within 10 px of a dot (takes priority); otherwise poll hover
  tooltip when polls are loaded for the selected riding (election enabled).
- Click (not drag), priority:
  1. temperature enabled and within 10 px of a station dot → select that
     station (fit ~500 km box, ring, row highlight in temperature panel when
     shown).
  2. else if an election layer is enabled → `/api/pick?x=&y=&election=<eid>`:
     riding non-null → select riding; null → clear selection. (Alerts are not
     picked by map click while an election layer is enabled — select alerts in
     the weather list.)
  3. else if weather-alerts is enabled → `/api/pick?x=&y=` (alerts only, most
     severe first): first id → select alert; none → clear selection.
  4. else (temperature only, no station hit; or no layers) → clear selection
     (no `/api/pick` if no election/weather layer enabled).
- Weather alert list (in the weather left panel) still selects alerts as
  before; temperature station list selects stations; election riding detail
  back button clears riding. Selecting a riding fits/zooms as before; alert
  select fits alert; station select fits station.
- Existing hover/selection features keep working when their layer is the only
  enabled one (all previous single-layer behaviour/tests must still pass, with
  MAP ONLY removed and selection/URL adapted).

### URL / deep links

- Canonical state: `?layers=<comma-separated source ids oldest→newest>` when
  any layer is enabled (omit when none), plus `ed=<ed>` when a riding is
  selected (election layer enabled), `alert=<id>` when an alert is selected,
  `station=<id>` when a station is selected. Sync with `history.replaceState`
  on every enable/disable/selection change. Examples:
  `/?layers=weather-alerts,temperature`, `/?layers=election-2025,weather-alerts&ed=35099`,
  `/?layers=temperature&station=AQY`, `/?layers=election-2021&ed=35099`.
- Reading on load: `layers=` gives the ordered enabled list (unknown ids
  ignored; enforce ≤1 election, keep order; missing 2025/2021 geometry/meta
  lazy-loads as usual). Legacy params still accepted when `layers` absent:
  `?map=<id or comma list>` (aliases: `weather` → weather-alerts; `base-map` /
  `map-only` → ignored, i.e. no layer), `?ed=` implies election-2025,
  `?alert=` implies weather-alerts, `?election=2021` implies election-2021,
  `?station=` implies temperature. Selections from `ed`/`alert`/`station`
  apply after their layers' data loads. No layers → clean URL (no params).
  Unknown riding/alert/station ids are ignored quietly.

### Credits / misc

- Credits page unchanged except wording if any mentions MAP ONLY — base map
  remains a data source row (`map:false` in status); dynamic rows still come
  from `/api/status`.
- README to be updated by main agent. Keep slow-network lazy loading (layers
  fetch on first enable), compression/caching, pinch gestures, outlines
  topmost, road labels/stations overlays, base toggles.

## Addendum 10: provincial temperature networks (fuller station coverage)

User: "pull temperature data from the relevant provincial authorities as well
to get a more full map". The temperature pipeline merges the federal MSC SWOB
observations with provincial networks that publish clean machine-readable
current observations. Feasibility was checked (see notes at the end); two
provincial feeds are integrated now, structured so more can be added later:

- **QC — Québec MELCCFP, Réseau de surveillance du climat du Québec (RSCQ)**
  `https://stqc380donopppdtce01.blob.core.windows.net/donnees-ouvertes/Climat/Observations/Recentes/Horaire/CSV/Horaire_GROUPER_24h.csv`
  (~1.17 MB CSV, hourly last 24 h, wide format). Columns include `NO_STATION`,
  `NOM_STATION`, `DATE_RECUEILLIE` (local ISO, no zone), `TINS` (instant temp)
  / `TMOY`, `LONGITUDE`, `LATITUDE`. Parse by header names (simple quoted CSV),
  skip rows with no numeric temp (`TINS` preferred, fall back to `TMOY`), keep
  the **latest `DATE_RECUEILLIE` per `NO_STATION`**; ~255 stations.
- **MB — Manitoba Agriculture, AgriMaps current weather conditions**
  `https://mbagweather.ca/partners/agol/hourly-data.csv` (~23 KB CSV).
  Columns `DATE` (mm/dd/yyyy), `TIME` (HH:MM local), `StnNAME`, `StnID`, `Lat`,
  `Long`, `AirTemp(Celsius)` (may be blank → skip). Keep the latest row per
  `StnID`; ~110–120 stations. (Host is TLS 1.2-only while Blood's client is
  TLS 1.3-only: fetch tries HTTPS then falls back to the same public feed over
  plain HTTP; the backend HTTP client is configured with `allow_http: true` for
  this.)
- Time zones: convert their local observation times to UTC ISO like SWOB
  (`2026-12-26T02:00:00.000Z`): Québec = America/Toronto (UTC−5 standard,
  UTC−4 DST), Manitoba = America/Winnipeg (UTC−6 standard, UTC−5 DST); Canadian
  DST rule: second Sunday of March 02:00 local → first Sunday of November
  02:00 local. A small DST helper is fine (exactness to the hour is enough).
- Station ids/names: MSC keeps its `tc_id` (e.g. `XHA`); provincial ids are
  namespaced strings so they never collide: `QC-<NO_STATION>` (e.g.
  `QC-70200F7`), `MB-<StnID>` (e.g. `MB-544`). Name = station name from the
  feed (trimmed).
- **Dedupe**: if a provincial station lies within **2 km** of an already-kept
  station from a higher-priority provider (priority MSC > QC > MB), skip it
  (avoids double stations at the same airport/site).
- **Merge & blend**: all kept stations (MSC + QC + MB, ~700+) are merged and
  used for `min`/`max`/`mean`, the station list, and the Voronoi-style 3-nearest
  `1/d³` blend of the 180×180 grid — unchanged method, denser cells in QC/MB.
- **Failure handling**: fetch/parse all three providers on refresh; one
  provider failing (or returning zero usable stations) does not fail the
  refresh — serve the merged result of the others and record the failed
  provider as `ok: false`; refresh only fails (stale-cache fallback / 503) if
  **no** stations at all were obtained. Same TTL (300 s), `?refresh=1`, retry
  backoff, cache files (`data/temperature/doc.json` + `fill.bin`).
- **Doc additions** (`/api/temperature`):
  - each station gains `"source": "MSC" | "QC" | "MB"`;
  - top-level `"providers"`: `[{"id": "MSC", "name": "ECCC MSC SWOB real-time", "count": N, "ok": true}, {"id": "QC", "name": "MELCCFP RSCQ (Québec)", "count": N, "ok": true}, {"id": "MB", "name": "Manitoba Agriculture (AgriMaps)", "count": N, "ok": true}]`
    (in that order; `count` = kept stations from that provider, `ok` = provider
    fetch/parse succeeded this refresh).
  - `count`, `min`, `max`, `mean`, `stations` cover all merged stations;
    `source` string may mention provincial networks too.
- **Frontend**: temperature station rows + tooltip show a small source tag
  (`MSC` / `QC` / `MB`) next to the id; the legend note / a small line in
  `TemperaturePanel` mentions stations come from ECCC MSC SWOB plus provincial
  networks (Québec MELCCFP RSCQ, Manitoba Agriculture) and may list provider
  counts from `doc.providers`; Credits "Current temperatures" `what we use` /
  `links` / `notes` entries add the two provincial networks (with
  donneesquebec.ca and gov.mb.ca / mbagweather.ca links). Fallback rows too.
  No other UI changes; existing single `temperature` layer/blend interplay
  stays.
- **Notes on other provinces checked (not integrated now)**: Alberta ACIS
  (acis.alberta.ca / agriculture.alberta.ca) timed out / no public JSON API
  reachable; BC WFWX Datamart API returns empty collections; Saskatchewan SRC
  mesonet host unresolved; Ontario / Atlantic provinces: no clean public
  real-time station feed found. The provider structure makes adding them
  straightforward if/when an endpoint is available.

## Addendum 11: progressive loading for weather alerts

User: "can we do progressive loading for the weather info, this is a lot of
info and it takes a bit to load". The weather alerts doc is heavy because every
alert carries full `text_en` / `text_fr` paragraphs and its `rings` geometry,
though the list only needs summary fields and only the selected alert needs its
text + rings. Split the payload so the list + map draw immediately and details
stream in on demand.

### Backend (Blood)

- `GET /api/weather/alerts` (and `?refresh=1`) keeps the same top-level doc
  (`source`, `source_url`, `api_url`, `fetched_at`, `fetched_at_epoch`,
  `expires_soonest`, `total`, `counts`, `provinces`, `colors`, `stale`,
  `fill_url`, `borders_url`, …) but each entry in `alerts[]` is now a **summary
  alert**: `id`, `code`, `type`, `name_en`, `short_en`, `name_fr`, `short_fr`,
  `region`, `province`, `status`, `issued`, `expires`, `bbox`, `center`,
  `color` — **no `text_en`, no `text_fr`, no `rings`** — plus
  `"detail_url": "/api/weather/alerts/<id>"`. (List doc should drop to roughly
  1/4 of the old size; gzip on the fly as before.)
- New `GET /api/weather/alerts/<id>` → the **full alert**: all summary fields
  above plus `text_en`, `text_fr`, `rings` (same shapes as the old full entry).
  200 `application/json`, dynamic gzip ok; unknown id → `404 {"error":"alert
  not found"}`; no weather cache → `503 {"error":"…"}`. Served from the
  in-memory active-alerts cache (no extra network); static/geometric routes
  unchanged (`/api/weather/geometry/fill|borders` unchanged). If
  `/api/weather/alerts/` (empty id) or deeper subpaths are requested → 404.
- Refresh/TTL semantics unchanged (600 s, `?refresh=1`, stale fallback). The
  on-disk `data/weather/alerts.json` cache may keep the full entries (seed /
  reload); the served list is the stripped view, details are looked up by id
  from the loaded cache. Update `weather_tests.blood` / `api_tests.blood`
  (list excludes text/rings and includes `detail_url`; detail endpoint returns
  text+rings; 404 unknown id; 503 no cache; gzip negotiation unchanged),
  rebuild/restart/compress, verify with curl (list size/gzip, one detail
  fetch + decoded content, 404), report sizes.

### Frontend

- Weather layer first load: fetch the **summary list doc** and the geometry
  buffers (fill/borders) in parallel; render the left-panel alert list as soon
  as the summary doc arrives (geometry draws when ready — no need to block the
  list on it). Keep existing lazy-on-first-selection behaviour, error/retry,
  refresh (reload summary doc + geometry; clear cached details; keep selected
  alert id if it still exists in the new list and refetch its detail).
- Selecting an alert (list row click, map click → `/api/pick`, deep link
  `?alert=`): show the detail card immediately using the summary fields
  already in the list (name, region/province, status, issued/expires, etc.)
  with a small muted `loading alert text…` placeholder where the full text
  goes, and fetch `GET <detail_url>` (i.e. `/api/weather/alerts/<id>`); when it
  arrives fill in `text_en` (and `text_fr` if displayed), draw the alert's
  `rings` highlight outline via the usual top-overlay outline (rings only
  known after detail arrives), cache the detail per id in memory (invalidate
  on refresh). If the detail request fails show a small inline error + retry
  in the card (summary fields and the rest of the UI still work). Selecting a
  different alert cancels/ignores stale detail responses. Weather-only click
  priority unchanged (`/api/pick` → alerts[0] → select → detail fetch).
- Temperature / election / base layers unaffected. Update tests for the
  split endpoints; verify with headless Chrome (list visible before/without
  waiting for detail; detail text + outline appear after the detail fetch,
  with network blocked/slow for the detail URL showing the loading state;
  refresh; deep link `?alert=`; error/retry; slow-network totals for weather
  select now much smaller). Screenshots optional (`/tmp/opencode/rd-wx-*.png`).

## Addendum 12: progressive loading for the temperature map (and the general pattern)

User clarification: the progressive-loading request was about the **temperature**
map (the weather split in Addendum 11 stays — and the goal is to eventually do
progressive loading for every dataset). Temperature currently arrives as one
~98 KB doc (with ~700–870 stations) + one 2.33 MB (≈215 KB br) 180×180 grid,
and a stale cache blocks the first request for a ~4 s live refresh. Apply the
same "cheap summary first, heavy pieces in stages, stale-while-revalidate"
pattern:

### Backend (Blood)

1. **Split the doc**:
   - `GET /api/temperature` (`?refresh=1`) now returns the **summary doc**
     without the `stations` array: all other fields (`source`, `source_url`,
     `api_url`, `fetched_at`, `fetched_at_epoch`, `unit`, `count`, `min`, `max`,
     `mean`, `scale`, `providers`, `grid`, `stale`, `fill_url`, …) plus
     `"stations_url": "/api/temperature/stations"`, `"fill_low_url":
     "/api/temperature/geometry/fill-low"`, and `grid` gains `"low_cols": 45,
     "low_rows": 45` (alongside cols/rows/bbox). Tiny (~1–2 KB).
   - `GET /api/temperature/stations` → `{"count": N, "providers": [...],
     "stations": [ …same station objects with source/x/y/temp/observed… ]}`
     sorted temp desc (dynamic gzip ok; served from cache; 503 if no cache).
   - Cache files: `data/temperature/doc.json` may keep the full internal cache
     (stations included) for compatibility with existing cache/seed; the
     served summary is stripped, stations served by the new route.
2. **Coarse-to-fine grid**: keep `GET /api/temperature/geometry/fill` (180×180
   cells, kind 12) and add `GET /api/temperature/geometry/fill-low` — the same
   grid at **45×45 cells** (46×46 vertices, 12,150 vertices ≈ 146 KB raw
   ≈ 15 KB br; same SMCG kind 12 vertex layout/colour ramp, same IDW Voronoi
   3-nearest blend sampled on the coarse lattice). Cache files `fill_low.bin`
   written next to `fill.bin` on every refresh; precompressed `.br/.gz`
   siblings (extend compress_assets coverage to data/temperature as already
   done). Static negotiation/gzip paths unchanged.
3. **Stale-while-revalidate**: when a cache exists, `/api/temperature`,
   `/api/temperature/stations`, `/api/temperature/geometry/fill` and
   `/api/temperature/geometry/fill-low` are served **immediately even if older
   than the 300 s TTL**, with `"stale": true` in the doc when the cache is
   older than the TTL (no blocking auto-refresh on plain GETs any more). The
   live fetch only happens when `?refresh=1` is passed (doc endpoint) or when
   there is no cache at all (then the first request refreshes synchronously as
   before; still 503 if it fails with no cache). `?refresh=1` on failure keeps
   the previous cache and returns it. `/api/status` temperature `ready/updated/
   detail` reflect the cache as before. (Weather alerts keep their existing
   TTL behaviour; only temperature switches to SWR.)
4. Tests: summary doc has no `stations`, has stations_url/fill_low_url/grid
   low dims; stations route shape/order; fill-low SMCG kind 12 count == 46×46
   grid triangles ×3 and colours match the blend; stale flag semantics (stale
   cache served immediately with stale:true, refresh=1 refreshes); gzip/br
   siblings fresh after refresh/compress. Rebuild/restart, verify with curl
   (sizes raw/br/gz of summary, stations, fill-low, fill; stale behaviour),
   report numbers.

### Frontend

- Selecting TEMPERATURE runs a **staged load** (all parallel where possible,
  rendering as each stage lands; keep everything cached per session):
  1. fetch **summary** (`/api/temperature`) + **low-res fill** (`fill_low_url`)
     → render the left-panel header/stats/legend/providers and the coarse
     temperature field (stencil-clipped to land like the full one) as soon as
     they arrive; the field refines in place when the full fill lands. Show
     subtle loading hints for the parts not yet in (station list / dots region
     can show a small `loading stations…` muted line instead of an empty list).
  2. fetch **stations** (`/api/temperature/stations`) → render the station list
     and dots overlay, enable station hover/click; apply a deep-linked
     `?station=` selection when stations arrive.
  3. fetch **full-res fill** (`fill_url`) → replace the coarse buffer with the
     detailed one (same stencil path; just swap the uploaded geometry).
  Failure isolation: summary failure → existing error/retry; low-fill failure
  → keep waiting for full fill (banner/loading if field missing); stations
  failure → inline error/retry for the list/dots while field/legend still
  work; full-fill failure → keep the coarse field + small notice/retry; the
  map/other layers unaffected.
- **Stale-while-revalidate client side**: if the summary doc comes back with
  `stale: true`, render the cached data immediately and quietly kick off a
  background `GET /api/temperature?refresh=1`; when it succeeds reload
  summary + stations + low/full fills and swap them in (preserve the selected
  station id if still present, otherwise clear selection); ignore the
  response if the temperature layer was disabled meanwhile or a newer refresh
  started. The explicit REFRESH button keeps showing its refreshing state
  (it calls `?refresh=1` and reloads everything). `stale` indicator text can
  show while data is stale and disappear after the refresh lands.
- Keep the bottom-up progressive UX smooth on slow networks: first temperature
  paint only needs summary + low fill (~16 KB compressed total), then stations
  (~15 KB br) and the full field (~215 KB br) stream in. Reuse the
  `setTemperatureGeometry` swap for coarse→full; station dots/selection rings
  behaviour unchanged once stations exist. Deep links `?layers=temperature`
  (+ `station=`) keep working; tests updated (mock endpoints/stage timing:
  list `loading stations…` state, coarse field before full, stale background
  refresh swap); measure on Fast/Slow 3G when reporting slow-network numbers
  (temperature first paint vs complete).
- General pattern for later datasets (note in README/CONTRACT): summary/list
  + low-res/lite payload first, heavy detail/refined geometry on demand or in
  the background, plus stale-while-revalidate; weather alerts already use the
  summary + per-alert detail split (Addendum 11).

## Addendum 13: live transit for Canadian cities (zoom-based, progressive)

User: live transit for individual cities, starting with the TTC (vans/streetcars
vehicle positions from `bustime.ttc.ca/gtfsrt/*`, subway trip updates from
`gtfsrt.ttc.ca/trips/subway`, "locations of the vehicles, live arrival
predictions at every given stop, every stop, locations of all the service alerts,
and whatnot"; transit is another category on the side). Extended to Vancouver,
Victoria, Calgary, Edmonton, Ottawa, Montreal, Kitchener-Waterloo and Quebec
City, structured so transit **pops in when you zoom into the city** and loads
progressively by zoom. Clarification: **cities without live data are omitted
entirely** ("don't show it at all, ignore that city").

### Scope and city roster (live only)

New independent map layer **`transit`** (`LIVE TRANSIT`) under a new right-panel
group **`TRANSIT`** (after WEATHER). It can be combined with other layers like
weather. Cities shown are only those with a live source configured:

Always live (keyless official GTFS-RT):
| id | city / agency | mode notes | live feeds |
|---|---|---|---|
| `toronto` | Toronto — TTC | bus, streetcar, subway (incl. LRT-classified route 6 in subway feed) | vehicles `https://bustime.ttc.ca/gtfsrt/vehicles`; trip updates `https://bustime.ttc.ca/gtfsrt/trips` + subway `https://gtfsrt.ttc.ca/trips/subway?format=binary`; alerts `https://gtfsrt.ttc.ca/alerts/all?format=binary`; static `https://opendata.toronto.ca/toronto.transit.commission/ttc-routes-and-schedules/OpenData_TTC_Schedules.zip` |
| `victoria` | Victoria — BC Transit (Victoria Regional Transit System, operatorIds=48) | bus | vehicles `https://bct.tmix.se/gtfs-realtime/vehicleupdates.pb?operatorIds=48`; trips `.../tripupdates.pb?operatorIds=48`; alerts `.../alerts.pb?operatorIds=48`; static `https://bct.tmix.se/Tmix.Cap.TdExport.WebApi/gtfs/?operatorIds=48` (slow download ~16 MB) |
| `calgary` | Calgary — Calgary Transit | bus + CTrain | vehicles `https://data.calgary.ca/download/am7c-qe3u/application%2Foctet-stream`; trips `https://data.calgary.ca/download/gs4m-mdc2/application%2Foctet-stream`; alerts `https://data.calgary.ca/download/jhgn-ynqj/application%2Foctet-stream`; static `https://data.calgary.ca/download/npk7-z3bj/application%2Fzip` (redirects) |
| `edmonton` | Edmonton — ETS | bus + LRT | vehicles `https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb`; trips `.../TripUpdate/TripUpdates.pb`; alerts `.../Alert/Alerts.pb`; static `https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/GTFS/gtfs.zip` (use https) |
| `waterloo` | Kitchener–Waterloo — Grand River Transit | bus + ION LRT | **combined** endpoints (do NOT use `/1` `/2`, those return empty/cancelled only): vehicles `https://webapps.regionofwaterloo.ca/api/grt-routes/api/vehiclepositions`; trips `.../tripupdates`; alerts `.../alerts`; static bus `.../staticfeeds/1` + LRT `.../staticfeeds/2` (merge) |

Listed **only when an API key is configured** (official free-key live feeds):
| id | city / agency | key config | feeds |
|---|---|---|---|
| `vancouver` | Vancouver — TransLink | env `SMC_TRANSLINK_API_KEY`, query `?apikey=KEY` | vehicles `https://gtfsapi.translink.ca/v3/gtfsposition`; trips `.../v3/gtfsrealtime`; alerts `.../v3/gtfsalerts`; static `https://gtfs-static.translink.ca/gtfs/google_transit.zip` |
| `ottawa` | Ottawa — OC Transpo | env `SMC_OCTRANSPO_KEY`, header `Ocp-Apim-Subscription-Key` | vehicles `https://nextrip-public-api.azure-api.net/octranspo/gtfs-rt-vp/beta/v1/VehiclePositions`; trips `.../gtfs-rt-tp/beta/v1/TripUpdates`; **no alert feed** (RSS only — alerts unsupported); static `https://oct-gtfs-emasagcnfmcgeham.z01.azurefd.net/public-access/GTFSExport.zip` |
| `montreal` | Montréal — STM | env `SMC_STM_API_KEY`, header `apiKey` | vehicles `https://api.stm.info/pub/od/gtfs-rt/ic/v2/vehiclePositions`; trips `.../v2/tripUpdates`; **no alert feed** (i3 service status is a separate API — omit); static `https://stm.info/sites/default/files/gtfs/gtfs_stm.zip` |

- **Quebec City (RTC): no public live data → not implemented/not listed anywhere** (no layer entry, no city, no credits row). README explains why.
- With no keys configured the visible cities are Toronto, Victoria, Calgary, Edmonton, Kitchener–Waterloo. If a key is configured the city appears in `/api/transit/cities`, status, credits and UI automatically. Never expose keys in responses/logs. Keys are read from env at startup (maybe also `backend/data/transit/keys.json` optional).
- No static-only cities: if a city is not live-capable/configured it is absent. No per-city data fetched unless the layer is enabled and the viewport is within the city's zoom thresholds.

### Feed quirks (observed 2026-12-26)

- GTFS-RT is the **current** official proto (v2 alert numbering): TripUpdate `trip=1, stop_time_update=2, vehicle=3, timestamp=4, delay=5`; StopTimeUpdate `stop_sequence=1, arrival=2, departure=3, stop_id=4, schedule_relationship=5`; TripDescriptor `trip_id=1, start_time=2, start_date=3, schedule_relationship=4, route_id=5, direction_id=6, block_id=7, shape_id=8`; VehiclePosition `trip=1, position=2, current_stop_sequence=3, current_status=4, timestamp=5, congestion=6, stop_id=7, vehicle=8, occupancy=9, occupancy_percentage=10`; Position `lat=1(f32), lon=2(f32), bearing=3(f32), odometer=4(f64), speed=5(f32)`; VehicleDescriptor `id=1, label=2, license_plate=3`; Alert `active_period=1, communication_period=2, impact_period=3, informed_entity=5, cause=6, effect=7, url=8, header_text=10, description_text=11, tts_header=12, tts_desc=13, severity=14, image=15, image_alternative_text=16`; EntitySelector `agency_id=1, route_id=2, route_type=3, trip=4, stop_id=5, direction_id=6`; TranslatedString `translation=1` (text=1, language=2); TimeRange `start=1,end=2`. Enum: effect 1 NO_SERVICE, 2 REDUCED_SERVICE, 3 SIGNIFICANT_DELAYS, 4 DETOUR, 5 ADDITIONAL_SERVICE, 6 MODIFIED_SERVICE, 7 OTHER_EFFECT, 8 UNKNOWN_EFFECT, 9 STOP_MOVED, 10 NO_EFFECT, 11 ACCESSIBILITY_ISSUE; cause 1 UNKNOWN,2 OTHER,3 TECHNICAL,4 STRIKE,5 DEMONSTRATION,6 ACCIDENT,7 HOLIDAY,8 WEATHER,9 MAINTENANCE,10 CONSTRUCTION,11 POLICE,12 MEDICAL,13 SPECIAL_EVENT; severity 1 UNKNOWN,2 INFO,3 WARNING,4 SEVERE. Decoder must skip unknown fields/wire types gracefully.
- **TTC**: bus+streetcar vehicle feed: 931 vehicles, ~310 missing route_id → map trip_id→route via static trips; trip updates (1058 trips) include absolute arrival/departure times (some NO_DATA=2 / NEW=8 etc.); subway feed (68 trips, routes 1/2/4/6) has no vehicle positions — only trip updates with stop_time_updates starting at the next stop (absolute arrival times) and vehicle id/label; synthesize subway train positions as `estimated: true` markers placed along the line between previous and next stops (derive station order per route/direction from static shapes+platform stops, or whatever reliable approach; fallback next stop) so subway trains appear and move. TTC alerts: 27 alerts incl. accessibility (effects 6/11/10), each has route_id and/or stop_id informed entities, multi-language translations (`en`/`fr`); no geometry in feed.
- **Calgary**: vehicle positions omit `route_id` and have an unusable timestamp — map route via static trip lookup and use feed header timestamp; trip updates have absolute arrival/departure; alerts have empty header_text, HTML in description (`<div data-effect="STOP_MOVED"></div><p>…</p>`), no cause/effect/severity → strip HTML/entities, derive title (first sentence/line or route label + effect text from `data-effect`), effect from `data-effect` if present; refs are route/stop ids.
- **Edmonton**: trip updates: only ~131 arrival events vs 8,888 departure events → predicted time = arrival.time if present else departure.time; schedule_relationship 1=SKIPPED entries have no times (skip); some trips missing route_id (trip lookup); alerts rich/standard; vehicle positions standard (91 vehicles).
- **Victoria**: standard; 49 vehicles, 138 trip updates, 18 alerts; route ids like `95-VIC`; trip ids composite with colons (URL-encode trip ids only where path params; ours are query/body, fine).
- **Waterloo**: combined endpoints; during off-hours feeds can be tiny/empty → handle 0 vehicles gracefully.
- **GRT alerts**: agency-wide alerts may have no route/stop informed entities → keep in list, no map marker.
- **Alerts generalized**: title = first `en` header_text (fallback fr/description/type), description plain text; informed route_ids + stop_ids; locations: stop coords for stop entities; for route entities sample representative route shape point(s) (e.g. midpoint/up to 2 per route) → `markers`; dedupe nearby; alert detail returns full text/url/active periods/stops/routes with simplified polylines for map highlight. Active filtering: include alerts returned by feed (ignore periods only if clearly expired? prefer showing all feed entries, flag active_now).
- **Static GTFS** (all cities keyless): download zip lazily on first city use, cache on disk `backend/data/transit/<city>/static/`, refresh when older than ~24 h (serve stale cache immediately + refresh). Parse ONLY `stops.txt`, `routes.txt`, `trips.txt`, `shapes.txt` — never inflate `stop_times.txt` (TTC is 306 MB uncompressed; TransLink/STM similar). Need: stops (id, name, x, y map space via `geo.project`), routes (id, short/long name, colour/text colour, mode from route_type: 0 streetcar/tram, 1 subway/metro, 2 rail, 3 bus, 4 ferry, else other; GRT ION probably route_type 0/1), trip lookup (trip_id → route_id, direction_id, headsign, shape_id; TTC 199k trips), and simplified representative route polylines (one per route+direction where available, or per shape used; tolerance ~10–15 m; project to map x/y). TTC route types: 3=bus, 0=streetcar (incl. routes 5/6), 1=subway (1,2,4). Use zip central directory + raw inflate (`std.compress.inflate` exists; Node helper via Process also acceptable if cleaner — run.sh already requires node; keep it self-contained/robust). Static download timeouts generous (≥120 s); Victoria static is slow. Merge GRT's two zips; TransLink/OC/STM static only fetched when their city is listed (key configured). If static fetch fails: summary still reports error/retry, live vehicles/alerts can still work without stops.
- Coordinates: everything in Elections Canada 2025 LCC map space (same as rest of app; use `geo.project`). `center`/`bbox`/`markers` as `[x,y]` arrays; stops/vehicles use `x,y` numbers. City bboxes/thresholds hardcoded in lon/lat or map space (compute at load).
- Runtime networking: Blood HTTP client is TLS1.3-only; all 8 live endpoints + static endpoints are HTTPS and worked in probes (Edmonton use https; STM static redirects to https getcontentasset). Use timeouts ~8–10 s for live feeds. TTL caches: vehicles/trip-updates ≥ 8 s (serve cached snapshot on upstream error with `stale:true`; do not crash), alerts 45–60 s, static 24 h. `?refresh=1` forces refresh but still enforce a small floor (e.g. 2 s) to avoid hammering. Never fetch all cities at once.

### Backend API (new; all JSON, dynamic gzip, same-origin; HTTP cache `no-store` for live endpoints)

- `/api/status` gains source `transit`: `{id:"transit", name:"Live Transit", provider:"TTC · BC Transit · Calgary Transit · ETS · GRT" (plus configured keyed agencies), kind:"transit", group:"TRANSIT", map:true, label:"LIVE TRANSIT", eid:"transit" (if useful), url, ready:true, updated:<now/registry>, detail:"5 live cities · Toronto, Victoria, Calgary, Edmonton, Kitchener–Waterloo"}` — computed without network fetches. Sources order: elections 2025, 2021, weather-alerts, temperature, transit, base-map (base-map still last, map:false).
- `GET /api/transit/cities` → `{cities:[{id,name,agency,province,center:[x,y],bbox:[minx,miny,maxx,maxy],metro_m,street_m,modes:["bus","streetcar","subway",…],feeds:{vehicles:true,predictions:true,alerts:true|false},timezone:"America/Toronto",attribution,source_urls:[…],license_url,note?}], count}` — only listed cities (keys respected). Thresholds: metro_m ≈ 100–180 km (viewport width &lt;= metro_m + bbox intersects → pop in), street_m ≈ 20–45 km (stops+routes load; tune per city bbox). Tiny (~2–4 KB).
- `GET /api/transit/<city>/summary` → city metadata + static status `{city, name, agency, center, bbox, metro_m, street_m, modes, timezone, feeds, static:{ready:bool, stops_count, routes_count, fetched_at, stale, ttl_s, source_urls}, live:{configured, last_updated, ok?, note?}, attribution}`. Does not need live network calls (may ensure/load static cache; if static missing, may fetch synchronously or asynchronously and report ready:false — define consistently and document; frontend needs a loading state). 404 unknown/hidden city.
- `GET /api/transit/<city>/vehicles` → `{city, updated, fetched_at, stale, vehicles:[{id, vehicle, route_id, route_label, route_name, mode, x, y, bearing?, speed_mps?, trip_id, headsign?, direction?, current_status?, stop_id?, next_stop:{id,name,x,y,eta?}|null, estimated:bool, occupancy?}], counts:{total, by_mode:{bus:n, streetcar:n, subway:n,…}}, notices?:[…]}`. TTC merges bus+streetcar vehicles and synthetic subway trains (`estimated:true`, `mode:"subway"` or `"light_rail"`? keep mode from static route type; route 6 static=streetcar/tram → label it as streetcar/LRT? mode names: use `bus|streetcar|subway|rail|ferry|other`; TTC subway feed routes 1/2/4 are `subway`; route 6 static type 0 → `streetcar` (LRT)). Enrich with next stop name/ETA where cheap.
- `GET /api/transit/<city>/alerts` → `{city, updated, fetched_at, stale, supported:bool, alerts:[{id, title, summary (plain, ≤240 chars), route_ids:[…], route_labels:[…], stop_ids:[…], effect, effect_label, cause?, severity?, active_from?, active_until?, active_now, markers:[[x,y],…], detail_url:"/api/transit/<city>/alerts/<id>"}], count}` — all alerts in feed, including accessibility. Cities without alert feed: `supported:false, alerts:[], count:0`.
- `GET /api/transit/<city>/alerts/<alert_id>` → full alert detail: summary fields + `description` (full plain text), `url?`, `active_periods:[{start,end}]`, `informed:{routes:[…], stops:[…], agencies:[…], trip_ids:[…]}`, `stops:[{id,name,x,y}]`, `routes:[{id,label,colour,polylines:[[[x,y],…]]}]` (simplified, for map highlight). 404 `{"error":"alert not found"}`; unsupported city alerts → 404.
- `GET /api/transit/<city>/stops` → `{city, updated, stops:[{id, code?, name, x, y}]}` (all stops; TTC ~9,331 incl. subway platform stops). Lazy, only at street zoom. May be gzip/br precompressed or dynamic gzip; large but cacheable briefly.
- `GET /api/transit/<city>/routes` → `{city, updated, routes:[{id, label, name, colour?, text_colour?, mode, polylines:[[[x,y],…]]}]}` (simplified shapes; one per route+direction or route). Lazy at street zoom. 404 unknown city.
- `GET /api/transit/<city>/stops/<stop_id>/arrivals` (`?refresh=1`) → `{city, stop:{id,name,x,y}, updated, fetched_at, stale, arrivals:[{route_id, route_label, route_name, mode, headsign?, direction?, trip_id, vehicle?, time (epoch s), iso, minutes, schedule_relationship?, estimated?}], count, notices?}` — from cached merged trip updates (bus+streetcar+subway for TTC), all stop_time_updates at that stop with predicted time ≥ now−60 s (arrival.time else departure.time), skip SKIPPED/NO_DATA without times, sort ascending, dedupe per trip, cap ~60? include all reasonable (≤90 min). 404 unknown stop; 503/empty arrivals if no live data (e.g. off-hours). Works for every stop in `/stops`.
- Deep links: `?layers=transit&city=<id>&stop=<stop_id>` and `&transit_alert=<alert_id>` (and optionally `&vehicle=<id>`); weather `alert=` stays separate.
- Extra unknown `/api/transit/...` paths → 404 JSON; no traversal.

### Frontend

- Right panel: new group **TRANSIT** driven by `/api/status` (`transit` → toggle `LIVE TRANSIT`, label from status). Independent multi-layer semantics; enabled layer id `transit`; left panel shows transit when it is most recently enabled; edge tab e.g. `TRANSIT ▸` or `TTC ▸`? use `TRANSIT ▸`. Base map toggles/others unchanged.
- When transit layer is enabled, fetch `/api/transit/cities` once (lazy; never at boot while disabled). **Zoom-based pop-in**: compute viewport width in map units; for each city whose bbox intersects viewport and width ≤ `metro_m`, city activates:
  - Stage 1 (metro): parallel fetch `/summary`, `/vehicles`, `/alerts` → draw vehicles, alert markers (and city context); left panel shows city header/stats/live status + alerts list + hints. City "pops in" here.
  - Stage 2 (street): when width ≤ `street_m` for an active city, parallel fetch `/stops`, `/routes` → draw route lines and all stop dots; enable stop hover/click and stop search; subtle loading hint while pending. Stops/routes never fetched at metro-only zoom or country zoom.
  - When zooming out, hide city rendering below `metro_m`; keep caches in memory for session; pause polling when city inactive/hidden. Multiple active cities allowed (rare overlap); handle per-city state. Clicking a city in the left-panel city list flies/zooms to that city at street-ish level and activates it. At country/region zoom with no active city, left panel lists live cities (name/agency/modes) + hint "Zoom in to a city to load live transit" (no city data fetched).
  - Polling while active/visible: vehicles ~12–15 s, alerts ~45–60 s, selected stop arrivals ~15 s; pause on hidden tab/layer off/city out of view; ignore stale responses on city switch/refresh; manual REFRESH reloads summary+vehicles+alerts(+arrivals) with refreshing state. Stale/error states inline with retry; one failed feed shouldn't break others.
- Map interactions:
  - Vehicles: mode-coloured/oriented markers (bus, streetcar, subway/rail); hover tooltip (route, headsign, vehicle, next stop/ETA); click selects vehicle → topmost ring outline + left-panel vehicle card (mark `estimated` subway trains clearly, e.g. "estimated from subway predictions"). Subway trains for TTC visible and moving on refresh.
  - Stops: small dots at street zoom; hover tooltip name; click selects stop → topmost ring + left-panel stop card with live arrivals (route badge, headsign, "due"/"N min" + time; loading, empty, error/retry states; auto-refresh; route list sorted soonest). Stop search box filters loaded stops (name/code) and selecting zooms/selects → arrivals. Deep link `stop=` applies once stops load.
  - Alerts: map markers at `markers` (visible at metro zoom), list rows in left panel (title, effect chip, route labels, active state); selecting (marker or list or deep link) shows detail card (full text, affected routes/stops, active periods) and highlights affected routes/stops on map via topmost overlay (polylines/stops from detail; land-clipped not needed for city; must draw above road labels and other layers like other selection outlines). Cities with no alert feed show a short "service alerts not published" note (not an error).
  - Selection outlines for selected transit stop/vehicle/alert topmost above everything incl. road labels (reuse overlay system). Click priority when transit layer active: transit marker hit first → select; otherwise existing pick behaviour; clicking empty clears transit selection; Esc clears. Selections cleared/updated sensibly on city change/zoom-out.
  - Styling: share existing light Share Tech Mono, square corners, palette; transit markers use route colours where available / mode colours readable on the pale base; keep clutter low at metro zoom.
- Left panel layout (transit): title + refresh; no active city → live city list + zoom hint; active city → summary card (agency, live status, vehicle counts by mode, alerts count, stops/routes counts, updated time/feed errors), active alerts list / selected alert detail, selected stop card with arrivals + search, selected vehicle card; route/stops loading indicators. Keep phone viewport usable (panel overlay/tabs already responsive).
- Credits page: add transit attribution rows (from `/api/transit/cities` or status): agency, data source/license links (TTC Open Data / Toronto OGL, BC Transit open data terms, Calgary Open Data, Edmonton OGL, GRT/Region of Waterloo, TransLink/STM/OC when configured); note static GTFS + GTFS-RT feeds. Update credit-count assertions in tests.
- URL state: `?layers=transit&city=<id>&stop=<stop_id>&transit_alert=<id>` (+ optional vehicle); sync on interaction/back-forward; doesn't collide with weather `alert=`.
- Slow network: transit data never fetched at boot or when layer disabled; at country zoom only `/api/transit/cities`; per-city stages as above (summary ~2KB, vehicles ~25KB gz, alerts ~5–15KB gz at metro; stops ~150–250KB gz + routes ~100–200KB gz at street). Measure enabling transit while zoomed into Toronto at Fast 3G/Slow 3G: time to transit first paint (vehicles+alerts) and time to stops+routes complete; report.
- Tests/verification: backend unit tests for protobuf decoding (v2 alert field numbers), city registry/key gating, TTC merge + synthetic subway, Calgary quirks, stop arrivals, alert markers/detail, static parsing, caches/errors; live curl checks per city (counts, arrivals at a busy stop, alerts, gzip, times). Frontend headless tests for zoom-gated loading (no city calls at country zoom; stage 1 at metro; stage 2 at street), city list fly-to, vehicles/stop click cards + arrivals, alert list/detail/highlight, multi-layer combos, URL deep links, phone viewport/touch, selection outline topmost; screenshots optional (`/tmp/opencode/rd-transit-*.png`). QA pass.

## Addendum 14: transit route lines — bus, streetcar, subway, rail, ferry

User: "also for these cities, I want bus routes and train routes and whatnot to be
available to see". Route geometry is a first-class part of the transit layer, not just
stops/vehicles.

### Backend

- `/api/transit/<city>/routes` (already planned in Addendum 13) must cover **all** route
  types in static GTFS: bus, streetcar/tram, subway/metro, rail/LRT, ferry, other
  (map `route_type` 0/1/2/3/4/5… to `mode`: 0 → `streetcar`, 1 → `subway`, 2 → `rail`,
  3 → `bus`, 4 → `ferry`, else `other`; keep the raw `route_type` too). Per route:
  `id`, `label` (route_short_name), `name` (route_long_name), `mode`, `route_type`,
  `colour` (GTFS route_color hex), `text_colour`, `polylines: [[[x,y],…],…]`.
- Use representative shapes with good coverage: longest shape per direction where a
  route has many variants (short-turns/express branches may be omitted if they duplicate
  the main line; include up to 2 shapes per route when both directions differ
  substantially, or all distinct long shapes if few, e.g. LRT/subway lines). Simplify
  (~8–12 m tolerance, cap points per polyline ~600) after projecting to map space. Include
  every route that has shapes (TTC 224 incl. subway 1/2/4 + streetcar 5/6/501+ + buses;
  TransLink incl. SkyTrain/SeaBus; Calgary CTrain; Edmonton LRT; Ottawa O-Train; GRT ION
  LRT + buses; BC Transit; STM metro + buses). Routes with no usable shapes still appear
  with `polylines: []` (metadata only).
- Keep `/api/transit/<city>/routes` lazily served from the cached static index
  (gzip; maybe precompressed siblings). 404 unknown city. No new endpoint strictly
  required, but if useful `/api/transit/<city>/routes/<route_id>` may return that route's
  record (+ 404 unknown).

### Frontend

- Draw **all route polylines** once the street stage loads (alongside stops): mode
  hierarchy — rail-ish (subway, rail, streetcar/LRT) thicker (≈2.5–3 px at mid zoom,
  scaled with zoom), buses thinner (≈1.2–1.6 px); route colour from GTFS `colour` when
  valid, else palette fallback by mode (e.g. subway/rail dark red/charcoal, streetcar
  red/orange, bus muted blue/grey; keep readable on the pale base). Render bus lines
  under rail lines under stops/vehicles/selection overlays; cache paths/offscreen so
  pan/zoom stays smooth. Lines visible at street zoom and beyond; at metro-only zoom
  routes are still not fetched (progressive), but clicking a city / deep link flies to
  street zoom so routes appear immediately.
- Route interaction: hover route line → tooltip with route badge/label, long name, mode,
  live vehicle count on that route; click/tap route line (hit-test within ~6 px, after
  transit marker hit priority) → select route: topmost highlight outline along its
  selected polyline(s) above everything incl. road labels + left-panel route card
  (colour badge, label, name, mode, live vehicle count / active headsigns?, clear
  button). Clicking empty/Esc clears. Deep link `&route=<route_id>` (+ URL sync)
  selects the route once routes load.
- Route discovery in left panel: a search box covering **routes and stops** (routes by
  label/name, stops by name/code; results grouped; selecting a route zooms to its shape
  bbox and selects it, selecting a stop zooms/selects it and shows arrivals). Mode filter
  chips (only modes present in the city): `ALL`, `BUSES`, `TRAINS` (subway/rail/streetcar/
  LRT; label may be `RAIL` if clearer), `FERRY` where applicable — filter route lines and
  vehicle markers by mode group (stops/alerts unaffected). Default `ALL`.
- Selection overlay priority remains: selected stop/vehicle/alert/route outline topmost
  above road labels and all route lines. Test route drawing/selection/filter/search/deep
  link + slow-network measurement for the routes stage (routes payload size/time now part
  of "full city view").

## Addendum 15: transit overlay stays glued to the ground on zoom/pan (bug fix)

User report: in the frontend the transit map did not stay glued to the ground and
kept a fixed scale — reproducible by zooming in, zooming out one mouse-wheel tick,
then panning/zooming: the transit route lines stayed frozen on screen at the old
scale/position. Root cause: transit route Path2D objects were cached in **screen
coordinates** keyed by the view; when zooming out past `street_m`, the cache-rebuild
branch skipped the city (`!st.street`) but the draw pass still replayed the cached
screen-space Path2D, so the old route geometry stayed painted at its old screen
position/scale while vehicles moved and stops disappeared. Fix: cache route Path2D
in **map space** per city + mode filter only, and stroke it under the current view
transform (`ctx.transform(scale, 0, 0, -scale, W/2 - cx*scale, H/2 + cy*scale)` with
line width divided by scale) so routes always pan/zoom with the map and are never
stale; once loaded, routes stay visible while the city is active (including the
metro zoom band), and route hover/click hit-testing is enabled whenever the city is
active and routes are loaded. Stops remain street-zoom (`st.street`) only, as
before. Verified: after zooming in, zooming out one tick, and dragging (180, 60 px)
the overlay shifts exactly (180, 61 px, correlation 0.76 vs 0.14 at 0); after two
more zoom-out ticks a drag (120, 40 px) shifts the overlay exactly (120, 40 px,
correlation 0.98); no console/network errors.

## Addendum 16: transit visible across more zoom levels

User: "make the transit map visible in more zoom levels". Widen the city
activation / street thresholds in the city registry (map-space viewport width in
metres):
- toronto metro 480_000 / street 60_000; vancouver 450_000 / 60_000; calgary
  420_000 / 55_000; edmonton 420_000 / 55_000; ottawa 420_000 / 55_000; montreal
  450_000 / 55_000; waterloo 340_000 / 38_000; victoria 260_000 / 36_000
  (previously metro 85–120 km, street 22–30 km).
- Fly-to / city deep-link framing must NOT widen with street_m: cap the focus
  width at ~30 km (min(street_m, 30000)); route fit uses the same cap.
- Once loaded, route lines stay drawn and scaled across the whole active range
  (see Addendum 15); stops/routes load at the wider street threshold, stop dots
  shrink slightly when the street band is zoomed far out (scale ~0.62–1 between
  36 km and 60 km) so 9k stops stay readable; stop dots still hide beyond
  street_m while routes/vehicles/alerts remain visible while active.
- Multi-city activation at regional zoom (e.g. Toronto + Waterloo, Vancouver +
  Victoria) must work; route hover/click hit-testing enabled whenever routes
  are drawn; no city data fetched outside the active range.

## Addendum 17: fast transit map loading on localhost

User: "make the loading a lot faster, it should not take seconds to load a
transit map while on the same computer as the server". Measured problem:
`/api/transit/<city>/vehicles` took 0.7–3.3 s and arrivals 1.8–2.1 s on every
poll because each request synchronously spawned `node scripts/transit_fetch.mjs`
(0.8–1.6 s per feed) for every stale feed and parsed/built inside the
single-threaded Blood server (blocking other requests too); `/vehicles` for
Toronto also refreshed both trip feeds. Requirement:
- Normal transit requests on localhost return in milliseconds (warm) and the
  server event loop is never blocked for seconds by upstream feeds.
- Background prefetch: a detached Node prefetcher (`scripts/transit_prefetch.mjs`
  or equivalent) started by the server fetches configured cities' live feeds
  (vehicles, trips, alerts) on interval into `data/transit/live/<city>/…`
  (atomic writes + metadata; persistent keep-alive connections; parallel across
  feeds/cities; ~8–12 s vehicles/trips, ~45–60 s alerts), reading URLs/headers
  incl. API keys from a private mode-600 config file (never argv/logs/API),
  single-instance, exits when the server pid dies.
- Blood transit endpoints serve from in-memory built docs keyed by snapshot
  version/mtime, reading raw snapshots from disk (fast), parsing only when the
  snapshot changes; stale-on-error/error notices preserved; `?refresh=1` still
  yields fresh data (trigger immediate prefetch cycle and/or fall back to
  synchronous fetch within ~1–2 s); if the prefetcher/snapshot isn't ready yet
  (e.g. first request right at server start) fall back to the existing
  synchronous fetch so behaviour never breaks; static GTFS caches unchanged.
- Prewarm at server startup so the first transit map load after boot is fast;
  static caches stay on demand.
- Verify: after server start + prefetcher first cycle, all `/summary`,
  `/vehicles`, `/alerts`, `/stops`, `/routes`, `/arrivals` timings are
  milliseconds (single-digit/tens of ms) for all 7 cities, parallel/concurrent
  requests don't block each other, responses/payloads semantically unchanged
  and tests pass; direct fetch fallback still works when prefetcher disabled;
  kill/restart leaves only one prefetcher; CPU modest (no busy loop).

## Addendum 18: 10 ms maximum request generation time on the backend

User: "can we set a maximum time for a request to generate on the backend to
10 ms". Treat 10 ms as a hard server-side **response-generation budget** for API
requests (time from route dispatch to response headers+body ready, excluding
socket transmission time):
- Instrument generation duration on every `/api/*` response (e.g. `Server-Timing:
  gen;dur=<ms>` header; optional debug log when > 10 ms). QA can measure it.
- Warm/cached requests (status, elections, base, weather summary/detail,
  temperature summary/stations/fills, transit summary/vehicles/alerts/detail/
  stops/routes/arrivals, credits/static assets) must generate in ≤ 10 ms,
  including content-encoding; precompute/encode response bodies in caches
  rather than compressing large JSON on the request path.
- No request path may block on upstream network, large downloads, protobuf/CSV
  parsing, or heavy compression. Those run in background (detached prefetcher /
  background jobs / helper processes / non-blocking tasks). When live data or
  static GTFS isn't ready yet, return immediately with the best cached/stale
  snapshot or a loading/503 response (never block seconds) and let the
  background job fill it; frontend should retry/poll automatically where
  needed.
- `?refresh=1` for transit (and weather/temperature refresh buttons) must also
  return within 10 ms: trigger the background refresh and return the current
  cached payload immediately (ideally with a `refreshing` indicator); the
  frontend then polls/reloads once the background refresh lands (keeping
  current refreshing UI state) instead of waiting in the request. Update
  backend tests + frontend refresh flows accordingly.
- Cold-start static GTFS downloads / missing weather/temperature cache loads are
  backgrounded (first request returns immediate loading/stale; background
  prepares); persistent disk caches keep normal use warm.
- Verify: every API route's server-measured generation time ≤ 10 ms (p50/p99/
  max) under sequential + concurrent requests, including immediately after a
  new live snapshot arrives and during background refreshes; report measured
  max and any unavoidable exceptions explicitly.

## Addendum 19: decouple data fetching from serving

User: "can we also decouple the data fetching and serving". Separate the
processes/roles cleanly:
- **Serving process** (`situation-monitor` HTTP server): only serves the built
  frontend, static/derived files and API responses from in-memory/on-disk
  prepared artifacts. It never performs outbound network fetches and never runs
  heavy ingestion on the request path (supports the 10 ms generation budget,
  Addendum 18).
- **Worker / fetcher process(es)** separate from the server own all upstream
  fetching + heavy processing: transit live GTFS-RT (vehicles, trips, alerts),
  static GTFS downloads/extraction, weather alerts refresh (fetch, projection,
  triangulation, geometry buffers), temperature refresh (MSC/QC/MB fetch, blend
  grids, doc/summary/stations, sibling compression), and any refresh jobs.
  Workers write ready-to-serve artifacts atomically into `backend/data/…` with
  generation/version metadata (and pre-encoded bodies where useful).
- Communication is via those cache artifacts + small request/status markers on
  disk (or IPC): the server reads them, picks up new versions without blocking,
  and `?refresh=1` writes a refresh-request marker and returns the current
  payload immediately (frontend polls until the worker publishes the next
  version). Cold caches return immediate loading/stale responses.
- Worker lifecycle: started/managed alongside the server (`run.sh` or server
  supervisor), single instance per role (lock/pid, heartbeat), exits with the
  server, no busy loops, keys remain private (mode 600 config, never
  argv/logs/API). Serving must keep working from existing cache artifacts if a
  worker is down (with stale/error notices in `/api/status`).
- Document the two-process architecture in README (run instructions, data
  flow, cache dirs). Tests cover worker-produced artifacts + serve-only paths;
  verify live that the serving process makes no outbound connections during
  normal requests/refresh and that timings stay ≤ 10 ms while the worker
  refreshes in the background.

## Addendum 20: serve the most recent fetch

User clarification: "serving should serve the most recent fetch". The serving
process must always answer with the newest successfully fetched artifact the
worker has published — never an older cached version once a newer one exists:
- Worker publishes versioned artifacts + an atomic current-generation pointer
  per dataset/city (transit vehicles/trips/alerts, weather alerts, temperature
  doc/fills, refreshed static index). The server checks the published version
  cheaply (pointer/mtime, in-memory current generation) and serves that
  generation immediately (prebuilt/pre-encoded bodies loaded off the request
  path or eagerly when the new version is detected) — no TTL-based delay that
  would pin an old snapshot, no serving previous generation after the new one
  is complete.
- If a fetch fails, the last successful fetch remains "most recent" and is
  served with stale/error notices; status surfaces the failure.
- `?refresh=1` + frontend polling: as soon as the worker publishes the new
  generation, the next poll serves it (and the refresh UI ends).

## Addendum 21: deeper maximum zoom

User: "we should be able to zoom in deeper, the transit maps are not big
enough at the smallest zoom level". Increase `MAX_SCALE_FACTOR` in
`frontend/src/lib/map.js` from 400 to 3200 (~8× closer max zoom; ≈2.1 m/px,
≈3.3 km viewport at 1600 px instead of ≈26.7 km). Keep the min zoom, the ~28 km
city/deep-link focus framing, and all projection/clipping/outline/hit-testing
behaviour correct at the new max scale (stop-click focus at ~3.2 km now fits
without clamping); wheel + pinch reach it; update tests that assumed the old
max clamp. Document in README.

## Addendum 22: accurate city shorelines / hydrography overlay

User: "can we have more accurate maps of the cities, toronto's shoreline looks
strange with the accurate transit info". Natural Earth 1:10m merges Toronto's
harbour/islands into land and is coarse for all cities. Derived city water data
already exists in `backend/data/derived/city_water/` (see its `index.json`):
per-city `toronto, vancouver, victoria, montreal, ottawa, calgary, edmonton,
waterloo` JSON with delta-encoded water polygons (outer rings CCW + holes for
islands), river polylines, map-space bboxes, `suggested_zoom_m` (~77–99 km),
`fade_from_m` (~155–161 km), OSM ODbL attribution. Integration:
- **Backend**: produce pre-triangulated ready WebGL buffers from the JSON via
  the vendored earcut pipeline (`scripts/land_fill.mjs`): per city water fill
  triangles (SMCG kind 13, colour = map background `#f4f3ee` opaque, holes
  handled), shoreline line buffer (kind 14, LAND_BORDER `#6f7c76`), river line
  buffer (kind 15, RIVER_LINE colour) under `data/derived/city_water/`
  (`<city>.fill.bin`, `<city>.shore.bin`, `<city>.rivers.bin`), with `.br/.gz`
  siblings (compress_assets already walks derived). Keep sizes modest (tune
  simplification if a city's br fill exceeds ~350 KB; drop sub-visible ponds if
  needed). Extend `index.json` manifest with buffer filenames/sizes/counts.
  Serve via pure-artifact routes: `GET /api/base/city-water` (manifest),
  `GET /api/base/city-water/<city>/fill|shore|rivers` (SMCG binary, precompressed
  siblings negotiated, derived cache headers, 404 JSON unknown/deeper paths);
  optionally `GET /api/base/city-water/<city>` raw JSON. ≤10 ms generation.
- **Frontend**: new lazy WebGL base layer, independent of transit:
  manifest fetched only once viewport width ≤ ~200 km (never at boot/country
  zoom); for each city whose `map_bbox` intersects the view and viewport width
  ≤ its `fade_from_m`, fetch fill/shore/rivers buffers in parallel (cached per
  session; optional opacity fade between `suggested_zoom_m` and `fade_from_m`).
  Draw order in WebGL: … coastline → lake shores → **cityWaterFill** →
  **cityWaterShore** → cityWaterRiver → weather (so water covers coarse
  coastline/lake lines and coarse roads/rivers over water, islands holes reveal
  land/base layers, and weather/selection overlays stay above it). LAKES off
  hides the city water overlay (solid-land toggle still works); RIVERS toggle
  controls the city river-line buffer; shoreline stays with LAKES on. Pan/zoom
  at any scale incl. the new deep max zoom stays aligned. No transit layer
  required; works with all layer combinations.
- **Credits/docs**: add `© OpenStreetMap contributors` (ODbL 1.0,
  openstreetmap.org/copyright) attribution row on `/credits` (from manifest
  metadata), README data sources/architecture + note that NRCan national hydro
  archives were impractical (GB-scale) so OSM was used. CONTRACT updated.
- **Verify**: Toronto harbour/shoreline now shows Lake Ontario, Inner/Outer
  Harbour, Toronto Islands as land holes, Downtown land; Vancouver False
  Creek/Burrard Inlet/islands; Montreal island; Ottawa River; Calgary/Edmonton
  rivers; Waterloo Grand River; combos with transit/weather/temperature/
  election layers; LAKES/RIVERS toggles; screenshots; slow-network stage payload/
  timing; QA pass.

## Addendum 23: land colour follows the actual shoreline too (islands/land fill)

User: "can we have the background colour match the actual shoreline of these
cities?" The water overlay paints accurate water `#f4f3ee`, but islands (holes
in water polygons, e.g. Toronto Islands, Granville/Lulu, Montreal's island
holes) currently show the underlying Natural Earth layer, which at city scale
is often water-coloured (coarse NE lake cut-out) → islands look like water
colour instead of land. Fix: also paint the accurate **land** fill for island
holes:
- Backend: add `<city>.land.bin` SMCG triangles (new kind 16, land fill colour
  `#e8e4d8` opaque) triangulated from each water polygon's hole rings (islands;
  handle nested rings sensibly if an island contains water), plus manifest
  metadata (`buffers.land`), API route `/api/base/city-water/<city>/land`,
  compressed siblings, tests, ≤10 ms.
- Frontend: fetch/upload land buffer with fill/shore/rivers (cached), draw
  order `cityWaterFill` → **cityWaterLand** → `cityWaterShore` → rivers →
  weather; keep under LAKES toggle. Once a city's water overlay has been loaded,
  keep drawing it while its `map_bbox` intersects the view (don't flip back to
  the coarse NE base at `fade_from_m` when zooming out) so background/land
  colours continue to match the actual shoreline across zoom levels; loading
  threshold stays lazy. Verify island interiors are land colour (Toronto
  Centre/Hanlan's, Vancouver Granville/Lulu, Montreal island etc.), water is
  `#f4f3ee`, shoreline strokes intact, combos/toggles/credits unaffected.

## Addendum 24: remove Natural Earth 1:10m — government base-map sources only

User: "can we not use natural earth 1:10m at all and instead get rid of it
and stick to govt sources". Remove Natural Earth entirely from the project's
data and runtime base map:
- Replace all NE-derived base layers (`land_fill.bin` land with lakes cut out,
  `land_fill_solid.bin`, `coastline.bin`, `lake_shores.bin`,
  `province_borders.bin`) with official Government of Canada open-data sources
  (evaluate NRCan CanVec+/National Hydro Network 1:50k, NRCan Atlas of Canada
  1:1M, Statistics Canada census cartographic boundaries; pick the best
  practical nationwide official data), keeping the same SMCG kinds/colours/map
  projection/API paths and compressed siblings. This also removes the coarse
  Natural Earth Lake Ontario inland wedge at Dufferin/Springhurst.
- Delete `backend/data/raw/naturalearth/`, NE download/prep code and every
  Natural Earth attribution/mention in README, CONTRACT notes, `/credits`,
  source details and status text; credits list the official GoC sources with
  their Open Government Licence – Canada / StatCan terms.
- City hydrography overlay: investigate official federal/provincial hydrography
  (CanVec+/NHN/provincial water data) as a replacement for the OSM city water;
  if practical use official data, otherwise keep the accurate city overlay as
  the only non-government supplement and document why (NRCan archives are
  GB-scale / no city-scale REST coverage).
- Rebuild/compress all derived layers, restart, verify country/base view,
  Great Lakes/coasts/Arctic/province borders, election land clipping,
  Toronto Dufferin/Springhurst land solid, city overlays still aligned,
  boot payload sizes/timings, credits/docs/status, QA pass.

## Addendum 25: government-only base & city hydrography (completed)

The Natural Earth 1:10m base was replaced with NRCan Atlas of Canada 1:1,000,000
(Official GoC, OGL-Canada) layers (`prepare_base_gov.py`, rewritten
`prepare_land.py`; rivers NRCan 1:1M & roads StatCan NRN unchanged). City
hydrography was replaced with official provincial sources via rewritten
`prepare_city_water.py`: Ontario Hydro Network (OGL-Ontario) for Toronto,
Waterloo and Ontario side of Ottawa; BC Freshwater Atlas + TRIM EBM Ocean
(OGL-BC) for Vancouver/Victoria; Alberta Base Hydrography (OGL-Alberta) for
Calgary/Edmonton; Québec GRHQ (CC-BY 4.0) for Montréal and Québec side of
Ottawa. US-side waters omitted (outside Canada is base background); BC water
clipped against US Census TIGERweb land. OSM/NE removed from data, APIs,
credits and docs. WebGL city-water buffers + manifest regenerated from the
official JSON by `prepare_city_water_buffers.mjs`; compressed siblings fresh.

## Addendum 26: container pulls data at startup in parallel with the server

The Docker image is data-free again; the entrypoint launches
`docker_data_bootstrap.mjs` in the background (retrying with backoff) at the
same time as the web server and workers. The server listens immediately
(cold requests return loading/unavailable), and once the archive lands in
`data/` everything works without a restart — `/api/pick` lazily loads pick
indexes + weather cache when they first appear. Build-time `SMC_DATA_URL` /
`SMC_DATA_SHA256` args only become default runtime ENV values (workflow passes
repo vars/secrets); runtime env can override. Bootstrap skips when data is
already present (mount/volume), uses `SMC_DATA_FORCE=1` to replace, validates
gzip magic, normalises `storage.cloud.google.com` URLs. Weather/temperature
dirs are created before writes so a fresh `derived/`-only archive works.

## Addendum 27: Census part of the site — 2026 Census boundaries

User: "I want to have a census part of the site, let's start by being able to
add the census boundaries:
https://www12.statcan.gc.ca/census-recensement/2026/geo/sip-pis/boundary-limites/index2026-eng.cfm?year=26".
The StatCan page itself is behind a browser check, but the official 2026 Census
boundary files are published as Esri REST services on geo.statcan.gc.ca
(Generalized cartographic boundary files = best for web mapping):
`https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_cartographic_boundary_files/MapServer`
(layers: 0 lpr_000c26s_e Provinces/territories 13, 1 lcar000c26s_e Census
agricultural regions 72, 2 ler_000c26s_e Economic regions 76,
3 lfed000c26s_e Federal electoral districts (2023 RO) 343,
4 lcd_000c26s_e Census divisions 290, 5 lccs000c26s_e Census consolidated
subdivisions 1711, 6 lcsd000c26s_e Census subdivisions 5046,
7 lada000c26s_e Aggregate dissemination areas 5493,
8 lda_000c26s_e Dissemination areas 59,606, 9 ldb000c26s_e Dissemination
blocks 508,286). NAD83 Statistics Canada Lambert (EPSG:3347). Licence: Open
Government Licence – Canada, credit "Statistics Canada, 2026 Census Boundary
Files". Data is NOT committed to the repo (git-ignored); prep script + derived
files live under `backend/data/derived/census/2026/` and are packed into the
runtime data archive like other derived data.

### Data preparation (new `backend/scripts/prepare_census_2026.py`)

- Use the Generalized cartographic REST service (paginate `resultOffset` /
  `resultRecordCount` with `orderByFields=OBJECTID`; supports `f=geojson`).
  Fetch levels `pr, car, er, fed, cd, ccs, csd, ada` (8 layers). Evaluate
  whether `da` can also fit modest budgets (≤ ~2.5 MB br, ~60k features);
  include only if practical; omit DA/DB otherwise and say so in the manifest
  / README (they are 59.6k / 508k polygons). Do not include DB.
- Project EPSG:3347 → origin-relative Elections Canada 2025 LCC map space (the
  same space as everything else). Simplify/dedupe/filter tiny coastal islands
  & holes so per-level border buffers stay web-friendly (targets: br ≤ ~0.5 MB
  for pr/car/er/fed/cd, ≤ ~1.5 MB for ccs/csd/ada; tune tolerance and ring
  area thresholds; preserve every feature's main polygon and border lines;
  validate picks/coverage with probes). 
- Per level write under `backend/data/derived/census/2026/<level>/`:
  - `borders.bin` — SMCG kind **17** LINES (pre-coloured, e.g. indigo
    `RGB(55,65,120)` alpha ~210), each ring emitted as line pairs in the usual
    SMCG 12-byte vertex format, map space.
  - `pick.bin` — SMCP pick index (same format as
    `elections/<eid>/ridings_pick.bin`, see `backend/smcg.blood`):
    feature index 0..N-1 in the `ed` field, bbox + even-odd polygon rings for
    each feature in map space; feature order matches `features.json`.
  - `features.json` — `{level, features:[{uid, dguid, name, name_fr, type?,
    province?, land_area_m2}]}` (normalize StatCan field names per layer;
    ADA/DA have no names → label like "ADA 35250001"/uid; keep English name).
- `backend/data/derived/census/2026/index.json` manifest: `{year:2026,
  title:"2026 Census boundary files", source:{name:"Statistics Canada",
  dataset_url:"https://www12.statcan.gc.ca/census-recensement/2026/geo/sip-pis/boundary-limites/index2026-eng.cfm?year=26",
  open_data_url:"https://open.canada.ca/data/en/dataset/edf21f3a-33c2-4602-9694-d6e1361692a9",
  service_url:"https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_cartographic_boundary_files/MapServer",
  licence:"Open Government Licence – Canada",
  licence_url:"https://open.canada.ca/en/open-government-licence-canada"},
  levels:[{id:"pr", name:"Provinces and territories", group:"Administrative",
  count, description, border_bytes, border_br_bytes, point_count}, ...],
  geometry:{crs, encoding, kind:17}}`. Run `compress_assets.mjs` to create
  `.br/.gz` siblings.

### Backend API (pure artifact server, ≤10 ms generation, gzip/br/precompressed siblings)

- `/api/status` gains source `census-2026` in order after `transit`, before
  `base-map`: `{id:"census-2026", kind:"census", map:true, group:"CENSUS",
  label:"2026 CENSUS BOUNDARIES", name:"2026 Census boundary files",
  provider:"Statistics Canada", url:<StatCan dataset URL>, ready:<index.json
  exists>, updated:"2026-11-18", detail:"Provinces, regions, FED, CD, CCS,
  CSD, ADA · 2026 Census Boundary Files"}`. (No runtime network.)
- `GET /api/census/2026/meta` — the manifest (tiny, precompressed/negotiated).
- `GET /api/census/2026/geometry/<level>/borders` — SMCG kind 17 binary with
  precompressed `.br/.gz`, derived cache headers, 404 JSON unknown/deeper.
- `GET /api/census/2026/pick?level=<level>&x=<f64>&y=<f64>` — map-space point
  → `{level, index, feature:{uid,dguid,name,name_fr,type,province,
  land_area_m2} | null}` using the level's `pick.bin` (lazy-load once per
  level when data appears after container start, like `/api/pick`); 400 bad
  params, 404 unknown level/loading.
- `GET /api/census/2026/feature/<level>/<index>` — `{level, index,
  feature:{...}, rings:[[[x,y],...]]}` (rings from `pick.bin`) for the
  topmost selected-feature outline; 404 unknown.
- `GET /api/census/2026/features/<level>` — the level's `features.json`
  feature list (attributes only, precompressed siblings; used by left-panel
  search/list); 404 unknown/loading; ≤10 ms.
- Tests for routes, 404s, pick probes, lazy loading, timings.

### Frontend

- New right-panel group **CENSUS** (after TRANSIT) with toggle `2026 CENSUS
  BOUNDARIES` (layer id `census-2026`), independent multi-layer layer; left
  panel follows most-recent-layer rule. Works combined with elections/weather/
  temperature/transit.
- Left panel (CensusPanel): title "2026 CENSUS" / Statistics Canada · 2026
  Census boundary files; level chips (Administrative: Provinces & territories,
  Census divisions, Census subdivisions; Statistical: Economic regions,
  Census agricultural regions, Census consolidated subdivisions, Aggregate
  dissemination areas; Federal: Federal electoral districts (2023)); default
  level `cd`; search box filtering features for levels with names (debounced,
  result click zooms to feature & selects); selected feature card (name,
  type, UID, DGUID, province, land area km², clear); loading/error/retry;
  credit line with OGL-Canada note.
- Map: when layer enabled fetch `/api/census/2026/meta` + current level's
  `borders` buffer; draw census boundary lines in WebGL (new layer
  `censusBorder`, kind 17, above city-water layers/elections, below weather;
  pre-coloured); level change fetches on demand (cache per level in session).
  Hover via throttled pick → tooltip with feature name/type; click selects
  feature (ring outline topmost via the 2D overlay after fetching
  `/feature/<level>/<index>`, above road labels/everything), shows card.
  Click priority: transit marker hit first; when census is the most recent
  enabled layer, census pick takes precedence over election/weather pick;
  otherwise existing pick priority then census fallback. Empty click / Esc
  clears. Deep link `?layers=census-2026&census_level=cd&census=<uid>`;
  URL sync. Hover/selection highlight aligns at all zooms incl. new deep zoom.
- Credits page: add Statistics Canada 2026 Census Boundary Files row
  (Open Government Licence – Canada, dataset URL, note about generalized
  cartographic files/levels included; dynamic from manifest/status + static
  fallback); update credit-count assertions; README/CONTRACT docs.
- Verify with headless Chrome: layer appears under CENSUS; level switching/
  buffers; boundaries align with base map/elections; hover tooltip; click
  pick + selected outline topmost; feature card; search; combos; URL deep
  link; no data requests at boot; payload/timing; mobile usable; credits;
  regression suites. QA pass.

## Addendum 28: all released 2026 Census boundary levels (DA + DB)

User: "I also want the subdivisions and whatnot, I want to see all the data
that has been released so far." The Nov 18, 2026 boundary release covers 10
levels; Addendum 27 included 8 (pr, car, er, fed, cd, ccs, csd, ada) and
omitted DA (59,604) and DB (508,248 because too large for single buffers. Add
both so every released boundary level is viewable:
- **DA (Dissemination areas)**: standard full level if practical — data agent
  may include it as a normal `<level>/` (`borders.bin`/`pick.bin`/`features.json`)
  with a looser border budget (target br ≤ ~4 MB) and verified urban pick
  probes; if pick gaps/size make that impractical, DA may use the tiled scheme
  below instead (state which). Must be selectable/searchable as a normal level
  if full.
- **DB (Dissemination blocks, 508,248 features)**: **tiled level** under
  `backend/data/derived/census/2026/db/`:
  - `manifest.json`: `{level:"db", tiled:true, grid:{tile_m:int, ...}, tile_count,
    feature_count:508248, tiles:[{id, bbox:[minx,miny,maxx,maxy], features:n,
    border_bytes, border_br_bytes, features_bytes, pick_bytes}], source…}`.
    Fixed map-space square grid (tile_m chosen e.g. 20–40 km so typical urban
    tile borders br ≤ ~300 KB; every feature assigned to **every tile its bbox
    intersects**, geometry not clipped — duplicates harmless same colour;
    invariant: any point inside a feature lies in a tile containing it).
  - `tiles/<tileId>/` (`<tileId>` = safe `x_y` grid indices):
    `borders.bin` SMCG kind 17 lines for tile features, `pick.bin` SMCP local
    index 0..n-1, `features.json` local feature attrs (uid=DBUID, dguid,
    `name:"DB <uid>"`, name_fr, province, land_area_m2; DB has no names), all
    with `.br/.gz` siblings. Every DB feature kept (may drop tiny extra
    islands/holes; tune simplification tolerance, e.g., 10–30 m, while keeping
    points/size manageable; target total DB derived compressed growth modest;
    validate pick coverage across cities/rural and all 508,248 features present
    in ≥1 tile).
  - `index.json`: add `da` and `db` entries (db has `tiled:true`; groups:
    Statistical; counts/types; omit removed from `omitted_levels`; update
    README/credits/status detail to list all 10 levels; no DA/DB omission text
    except notes if DA tiled).
- Backend pure-artifact routes (+ tests, ≤10 ms):
  - `GET /api/census/2026/tiles/<level>` → tile manifest JSON (precompressed
    siblings; 404 unknown/non-tiled).
  - `GET /api/census/2026/tile/<level>/<tile_id>/borders` → SMCG kind 17 tile
    buffer (br/gz; 404 bad tile).
  - `GET /api/census/2026/tile/<level>/<tile_id>/pick?x=&y=` → tile pick using
    localized tile `pick.bin` (lazy-load/cache tile pick+features in server;
    return `{level,tile,index,feature | null}`); same 400/404 rules.
  - `GET /api/census/2026/tile/<level>/<tile_id>/feature/<index>` → attrs +
    rings for topmost outline; `GET .../features` optional.
  - Strict tile id validation; unknown/non-tiled level 404; lazy data arrival
    after startup works.
- Frontend: level chips now show all 10 released levels (statistical group
  includes Dissemination areas and Dissemination blocks). Full levels use
  existing path. For tiled level(s) (DB, and DA if tiled):
  - fetch tile manifest; only when viewport width ≤ threshold (e.g., ~80–120 km)
    fetch/display visible tiles (bbox intersect + small margin; cap tiles per
    view/parallelism; show hint "Zoom in to see dissemination blocks" when too
    wide; loading indicator). WebGL census layer supports multiple tile
    buffers (upload per loaded tile in `censusBorder`; cache session; clear on
    level switch/disable). Pan/zoom loads new visible tiles.
  - hover/click: determine tile containing map point, call tile pick endpoint
    (throttled); tooltip; click selects block → topmost outline via tile
    feature rings endpoint + card fields (DB names `DB <uid>`); Esc/empty clears;
    click priority unchanged; zoom/pan selection clears if out of view? keep if
    still loaded.
  - DB tiled level: no global search/deep-link selection initially (disable
    search with note "Search available for larger boundary levels — click a
    block on the map"; `census=<uid>` ignored/dropped for tiled level) unless
    backend provides a search/index cheaply; URL still keeps
    `census_level=db`.
  - Credits/static fallback/README: all 10 levels + tiled-loading note.
- Verify/QA: counts (DA 59,604; DB 508,248), tile manifest/data sizes & br,
  every feature covered once per intersecting tile, pick probes across
  cities/rural/holes, tiles load as zoom/pan, no requests at boot/wide zoom,
  buffer draw alignment & deep zoom, selection outline, phone, credits,
  regressions, data archive/Cloud Run deployment updated afterward.
- Deployment note: with all 10 levels the runtime archive is ~565 MB and
  extracts to ~1.1 GB of derived data, so the Cloud Run bootstrap extraction
  peak exceeds 2 GiB alongside the running server/workers. Cloud Run therefore
  runs with 4 GiB memory (2 CPU, CPU always allocated, min-instances 0,
  max-instances 1, CPU boost); the server still answers immediately and all
  sources become ready ~17 s after a cold start. README documents `--memory 4Gi`.

## Addendum 29: two-finger touch rotation + deepest census level at max zoom

User: "ok, can we add the 2 finger touch rotate to mobile, as well as go to the
deepest layer for census subdivisions when you zoom in all the way?"

### Two-finger map rotation (touch)

- The WebGL map gains a view rotation (radians, default 0 = north up), part of
  `view.rotation`; all projections (main WebGL shader, offscreen land mask for
  outline clipping, 2D overlay canvases: road labels, stations, transit routes/
  stops/vehicles/alerts, riding/poll/alert/transit/census outlines, selected
  route highlight), screen↔world picking/hover conversion, and drag panning
  use the same rotation. Rotating is lossless at every zoom incl. deep zoom;
  map data/selection/tooltip pick coordinates stay correct.
- Two-finger touch gesture on the map canvas rotates around the gesture
  midpoint while continuing to pinch-zoom and two-finger pan: baseline stores
  start distance/scale, anchor world point under the start midpoint, and
  cumulative finger angle. Single-finger drag pans along the rotated axes;
  wheel zoom anchors the world point under the cursor with rotation preserved.
  Pointer lift/re-baseline (2→1→2 fingers) continues without jumps; multi-touch
  gestures suppress click/hover. Mouse/desktop wheel/drag behavior unchanged.
- Fits preserve the current rotation (fitting the rotated bbox), except
  `reset view` clears rotation to north-up along with selection/extent; a small
  square Share Tech Mono compass button appears in the map's uncovered area
  whenever rotation is not north-up (arrow points to north / rotates with the
  map) and clicking it resets rotation to 0 without changing centre/scale/
  selection. While rotated, viewport culling/fetch bounds for city water,
  transit cities and census tiles use the rotated view AABB; cache keys
  include rotation so overlays and loading update on rotation alone. URL
  state/pick API are unchanged (no rotation query param).
- Vehicle headings in the transit overlay rotate with the map (and use the
  correct map-bearing-to-canvas orientation).

### Auto deepest census level at maximum zoom

- When the census layer is enabled and a user zoom gesture (wheel or touch
  pinch) zooms in to the deepest zoom level (scale within ~0.5% of `maxScale`),
  automatically switch the active census level to the deepest available level
  from the manifest (Dissemination blocks / `db` in the current 10-level set).
  This covers any current level (Census subdivisions etc.); already-deepest is
  a no-op. Trigger once per zoom-in crossing (re-armed only after zooming back
  out below the threshold), so panning/rotating at max zoom or manually
  choosing another level chip at max zoom is respected; programmatic fits
  (search/selection/deep links/boot) do not trigger it. Switching uses the
  normal level switch path (clears old selection/hover, updates
  `census_level=db` in the URL, loads DB tile manifest/visible tiles at the
  deep view); no notice/error banner. Reset view re-arms the trigger.
- Verify with headless Chrome (touch emulation + desktop): two-finger twist
  rotates map/labels/overlays, pinch+pan+rotate simultaneously, single-finger
  drag and pinch still work, compass reset restores north, hover/click/pick
  and selected outlines align after rotation at country/city/deep zoom,
  rotation survives fitting/selection/census level switches and clears on
  reset view, no console errors/requests at boot changes; auto deepest census
  triggers at max wheel/pinch zoom, updates chip/URL/tile rendering,
  re-arms only after zooming out, respects manual chip choice at max zoom and
  does not trigger on programmatic fits/with census off; phone drawer/touch and
  existing regression suites pass; rebuild dist + compress assets, docs updated,
  commit/push, CI image, data archive unchanged, Cloud Run redeployed and
  verified.

## Addendum 30: 2026 Census Road Network File (RNF)

User: "also can we use the census's road network file as well?" and later
"and move all the data when streaming to the frontend into a tile based system
for all of it".

- Source: 2026 Census **Road Network File** (RNF), official Statistics Canada
  ArcGIS REST service `https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer`
  (also the generalized service `Generalized_Road_Network_File`). Layers 0–4
  correspond to RANK 1–5 (highest to local streets); counts 22,526 / 40,644 /
  95,143 / 247,670 / 1,839,142 (2,225,125 arcs). SR EPSG:3347, project to app
  map space like other data. Fields include `NGD_UID`, `NAME`, `TYPE`, `DIR`,
  address ranges, `CSDDGUID/UID/NAME/TYPE_L/R`, `PR...`, `RANK`, `CLASS`.
  Licence Open Government Licence – Canada; credit "Statistics Canada, 2026
  Road Network File". No data committed to git.
- Replace the base-map ROADS layer data source (currently older NRN province
  GeoPackages) with the 2026 Census RNF. Update road labels from RNF attributes
  (same label schema: text, map-space x/y, angle, length; labels for major roads
  ranks 1–3/4; local rank5 need not be labelled), base-map panel detail,
  `/api/status` base-map detail ("StatCan 2026 RNF roads"), README, credits
  (new Statistics Canada 2026 Road Network File row + source links/licence;
  dynamic + static fallback credit counts updated), NOTICE. Existing base-map
  ROADS/ROAD LABELS toggles and styling/palette stay; RNF roads stream through
  the new tile system (Addendum 31), zoom/level-gated: country tiles use major
  ranks only (RANK 1–2/3) for legibility, region tiles add more (RANK 1–3/4),
  city tiles include street-level detail where present (RANK 1–5) — document
  exact rank cut per level in catalog/README; simplify appropriately (≈10 m
  city, coarser at region/country) and clip/assign to tiles; road labels tiled
  too. Keep old `/api/base/geometry/roads` `/api/base/road-labels` compatible
  via tile-backed/country buffers if needed for tests.
- Data prep script `backend/scripts/prepare_rnf_2026.py` caches raw RNF under
  `/tmp/opencode/rnf2026/` (not repo), writes canonical prepared files under
  `backend/data/derived/rnf/` (or replaces `roads.bin`/`road_labels.json` only
  if writer/tiler consumes them) and validation: counts per rank, geometry
  validity, map-space alignment with base map, city probes (Toronto/Montreal/
  Vancouver/Calgary/Ottawa etc pick/contain road segments), flattened line
  buffers; report sizes. Because all frontend streaming becomes tiled, RNF
  roads/labels are emitted as tiles by the tile builder (or writer pipeline)
  and served from the GCS tile DB like all other layers.

## Addendum 31: Tiled data plane + GCS DB with reader/writer Cloud Run services

User: "and move all the data when streaming to the frontend into a tile based
system for all of it, also set up the backend to be 2 servers, 1 that just
loads from a db(say a gcs bucket) and 1 that writes the tiles to the db, and
have them both be on Google cloud run, and the reader is able to answer the
user instantly, and the writer spins up after a reader spins up and sends a
"update this" signal to the writers endpoint"; "also don't forget to swarm it";
"the tiles should have 1 main level that is all for Canada, 1 level for a say
Alberta wide section, and a layer for the cities and whatnot like we already
have and it shouldn't have the lowest level across all of Canada"; "also
neither should have min instances set to 1, they should both be 0".

### Tile scheme (3 levels, map space)

Universe = app map extent `MAP_EXTENT = [-2680477.51, -2712066.03,
2680477.61, 2712065.85]` (LCC map metres). Every layer catalog lists the levels
it has; catalog carries grid definitions so frontend/backend compute tiles.

1. **`country`** — one tile for all Canada: `tile_id = "0_0"`, bbox =
   MAP_EXTENT. Used at country/continental overview zoom (one request per
   layer; contains the full-layer overview buffer / RNF major ranks only).
2. **`region`** — Alberta-wide sections: fixed **4 × 4 grid** over MAP_EXTENT
   (tile ≈ 1,340 × 1,355 km), `tile_id = "r<ix>_<iy>"` with ix,iy 0..3,
   bbox = extent cell (`dx=(maxx-minx)/4`, `dy=(maxy-miny)/4`). Only non-empty
   tiles stored. Used for regional/province-scale zoom.
3. **`city`** — city/detail level **only where cities are, NOT across all of
   Canada**: reuse the existing census-block city grid origin `[-2700000,
   -2800000]`, `tile_m = 30000` (30 km square cells, ids `"c<ix>_<iy>"`,
   ix=floor((x-ox)/30000), iy=floor((y-oy)/30000), bbox cell). Generate city
   tiles ONLY for cells intersecting a configured city coverage list derived
   from the 8 existing city-water cities' `map_bbox` expanded by ~45 km
   (`derived/city_water/index.json`: toronto, vancouver, victoria, montreal,
   ottawa, calgary, edmonton, waterloo). No lowest-level tiles elsewhere in
   Canada; the catalog lists city coverage boxes. Frontend requests city tiles
   when viewport ≤ ~180 km and visible city tiles exist; otherwise uses
   region tiles (or country tile when wider) — outside city coverage there is
   no city level. (Census DB: retain its already-tiled detailed data for
   coverage but expose it via the unified tile API/catalog; do not proliferate
   new lowest-level tiles countrywide. If full 3-level DB region/country tiles
   are impractical, catalog DB city coverage + country/region overview as
   appropriate; document decisions.)
- Tile content:
  - Geometry tiles are SMCG buffers (raw, clipped/assigned per tile bbox;
    duplicates harmless; lines clipped to tile + small margin; triangles
    clipped to tile rect; map-space vertices; preserve original kinds/colours;
    kind 17 census indigo, kind 11 roads etc). Every tile has `.br` and `.gz`
    siblings. JSON tiles (road labels etc) also precompressed.
  - **All layers streamed to the frontend become tile-based**: base
    land/fill, land/fill-solid, coastline, lake shores, province borders,
    rivers, roads (2026 RNF), road labels; election ridings fill/borders (both
    2025/2021); weather fill/borders; temperature fill/fill-low; 2026 Census
    boundaries for all levels (pr,car,er,fed,cd,ccs,csd,ada,da,db); city water
    buffers/labels and transit static geometry/JSON as applicable; polls /
    per-entity detail JSONs remain on-demand API artifacts stored in GCS DB
    (small, not whole-map streams). Live weather/temperature/transit data must
    continue working (writer refreshes them into the DB or equivalent; reader
    never fetches external feeds/tiles itself except reading GCS). Determine
    practical live-refresh handoff and document it; at minimum all static data
    and map geometry streams are tiles from GCS.
- **Layer catalog** `/api/tiles/catalog` (JSON, precompressed; also stored in
  GCS `smc-db/tiles/v1/catalog.json`): `{version, generated_at, map_extent,
  levels:{country:{...},region:{grid:4,...},city:{origin,tile_m,coverage:[
  {id,bbox}...]}}, layers:{ "<layer>": {kind:7|8|..., levels:["country",
  "region","city"], levels_available: {...}, url_template, ... } } }`.
  Frontend fetches catalog once (on first map data request/layer enable, not
  boot if no map data? boot needs base tiles, so once at map boot) and then
  loads visible tiles per layer/level, caching per session (bounded LRU),
  uploading multiple buffers into the appropriate WebGL layer (map.js must
  support multi-buffer layers like censusBorder tiles). Labels/road labels are
  tile JSONs fetched for visible tiles; client merges visible labels with
  dedupe/culling. Progressive loading/error/retry states; no whole-country
  geometry endpoints used by frontend anymore. Preserve existing interactions
  (picking, selections, tooltips, census search/level chips/DB tiles/auto
  deepest census, rotation, transit overlays etc) and regressions.

### GCS database + reader + writer (2 Cloud Run services, both min-instances 0)

- **Bucket DB**: existing bucket `situation-monitor-canada-bucket`; new prefix
  `smc-db/` (objects public-read or reader authenticated; reader fetches via
  HTTPS from `storage.googleapis.com`, no 565 MB archive download/extraction
  at reader startup). Layout:
  - `smc-db/tiles/v1/<layer>/<level>/<tile_id>.bin|.json` (+ `.br`/`.gz`);
    catalog `smc-db/tiles/v1/catalog.json` (written last/atomically; version/
    generation marker); Census DB existing tiles can live under the same
    prefix (`census/db/...`).
  - `smc-db/data/derived/...` for small on-demand API artifacts (election
    meta/detail/pick, census meta/features/pick, weather/alerts JSONs,
    temperature doc/stations, city water json, road labels if not tiled, etc)
    plus live snapshots; reader loads needed objects lazily from GCS and
    caches in memory. No secrets/keys in bucket.
  - `smc-db/writer/status.json`: last update status/time/stats.
- **Reader Cloud Run service** (`situationmonitorcanada`, existing public URL):
  Blood server + frontend dist only. **Does not download/extract the data
  archive or prepare tiles.** Answers immediately on cold start (server listens
  at once; static shell instant). All `/api/...` data/tile requests read from
  GCS DB (in-memory LRU cache; serve precompressed sibling negotiated; cache
  headers; `Server-Timing` generation target ≤10 ms for cached responses; GCS
  reads outside generation timing or measured separately). Keep `/api/status`
  (ready based on DB manifests/objects, no long bootstrap), pick/feature
  endpoints (lazy-load pick/features from GCS), `/api/tiles/...` routes,
  legacy API routes backed by GCS artefacts (or tile-backed where geometry now
  tiled). Memory modest, `--min-instances=0 --max-instances=1
  --no-cpu-throttling --cpu-boost`, CPU 2, memory e.g. 1–2 GiB (document).
  On startup send a fire-and-forget **“update this”** signal (HTTP request
  with shared secret env, e.g. `POST {SMC_WRITER_URL}/internal/update`
  header `X-SMC-Writer-Secret`) to the writer endpoint; must not block or
  slow responses; retry/backoff; log outcome; don't leak secret. Keep API
  keys for live feeds if any live path remains in reader; document.
- **Writer Cloud Run service** (new service e.g. `situationmonitorcanada-writer`
  in same project/region, `--min-instances=0 --max-instances=1
  --no-cpu-throttling --cpu-boost`, 4 GiB/2 CPU, long request timeout):
  endpoint `/internal/update` (secret-validated; `POST`/`GET`) wakes writer,
  runs the **tile builder + RNF/all-layers stream + data artifact publisher**
  and writes tiles/catalog/data to `smc-db/` in GCS; returns JSON status
  (`{ok, generation, started_at, finished_at, tiles_written, ...}`); dedupes
  concurrent requests; writes `writer/status.json`; `/healthz`. Writer must
  actually generate/upload tiles (not just copy prebuilt tiles): source =
  canonical prepared/source data archive in GCS (`SMC_SOURCE_URL` e.g.
  updated `smc-data.tar.gz` / source objects) + live upstream feeds as needed;
  build script included in image (Node preferred; Python only if installed in
  image). Both reader and writer images can share one image with role env
  (`SMC_SERVICE_ROLE=reader|writer` or entrypoint chooses writer when
  `SMC_ROLE=writer-service`/env) — document; no data baked in image.
  - Writer must be able to run end-to-end from an empty `smc-db/` when first
    triggered (upload all tiles/catalog/data), and on later triggers refresh
    tiles/data idempotently (overwrite + generation/catalog last, don't delete
    unrelated objects). RNF source included in source archive/prep.
  - Live weather/temperature/transit data: writer uploads refreshed
    snapshots/tiles to DB on update; reader serves from DB. Handle live
    freshness practically (e.g., writer background live worker while alive or
    reader-triggered refresh signals) while keeping reader data reads from
    GCS; document approach. Existing live transit/weather/temperature tests
    must still pass locally.
- **Deployment/CI/docs**: update Dockerfile/workflow as needed (image shared;
  writer/reader roles; source data archive); README architecture/API/deploy
  docs (2 services, tile levels, GCS DB, trigger, both min-instances 0);
  CONTRACT this addendum; NOTICE/credits. Pack/upload canonical source/archive
  to bucket (do not commit data). Create/update Cloud Run reader
  (`situationmonitorcanada`) and writer (`situationmonitorcanada-writer`) both
  `--min-instances=0 --max-instances=1 --no-cpu-throttling --cpu-boost`;
  reader env writer URL/secret/bucket; writer env bucket/source/secret/API keys
  via existing secret refs; deploy via digest. Verify live: reader cold start
  instant `/api/status` + frontend shell, GCS tile requests, reader startup
  triggers writer (writer logs status/updated catalog), all layers render
  from tiles, RNF roads/labels, census DB/auto-deepest/rotation/transit/
  weather/temp/elections work, latency/GCS caching, both min-instances 0,
  regression suites + fresh browser QA. Note Cloud Run can't guarantee
  background writer lifetime with min 0; ensure trigger/update path works
  from cold reader and document status.

## Addendum 32: Keep higher-level tiles visible while lower-level tiles load

User: "can we keep showing the higher level tiles while we are loading the lower ones?"

- `TileManager` level switches use a stale-while-loading fallback: when the
  target level (country → region → city, or back) differs from the currently
  displayed level, the old level's WebGL tile buffers and JSON road labels stay
  on screen while the new level's visible tiles load. New geometry tiles are
  not uploaded into the shared layer group until every wanted tile for the
  target level is ready (cached or fetched), then the swap happens
  synchronously: new buffers upload, old buffers are removed before the next
  animation frame, labels are republished, and a failed upload rolls back to
  keep the old level. No frames mix/double-draw fills or blank the layer.
- Cache LRU pins both wanted (incoming) and displayed/fallback tiles so old
  level data cannot be evicted mid-load. Same-level pan/loads still upload
  progressively and unload out-of-view buffers as before. If the target level
  fails/times out, the previous level remains visible with the existing error/
  retry UI; retrying swaps once all tiles arrive. Layer deactivate/refresh/
  version-bump resets fallback state. Status still reports loading for the
  target level until it swaps/settles.
- Verified with CDP Fetch interception (country→region request blocked): old
  country land fill/ridings pixels remain non-background and old country road
  labels stay placed while region tile requests are held; releasing all region
  tiles swaps to region geometry + labels with no console/JS/network errors.
  Live Cloud Run QA confirms fallback swap on the deployed reader.
