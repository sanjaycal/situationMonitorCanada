# Situation Monitor Canada

A full-screen map of Canada that layers public data on top of a real
Canada land base (enable one map or several at once, or none for just the map) (official Government of Canada base map: NRCan Atlas of Canada 1:1M coastlines, lakes, Arctic islands and provincial borders). Maps so far:

- **2025 Canadian federal election** (45th General Election, 28 April 2025) — 343 ridings
  coloured by winning party, clipped to the actual land (so Arctic islands, Hudson Bay and
  the Great Lakes look like Canada, not electoral-district wedges). Click a riding for
  official results in the left panel; the map zooms in and splits the riding into its
  polling divisions, each coloured by the party that won that poll.
- **2021 Canadian federal election** (44th General Election, 20 September 2021) — 338
  ridings (2013 representation order boundaries), same interaction and same data shape as
  2025: winner-coloured ridings clipped to land, riding detail, polling-division split.
- **Current temperatures** — live surface air-temperature observations from Environment and
  Climate Change Canada's Meteorological Service of Canada (MSC GeoMet SWOB real-time feed,
  `api.weather.gc.ca`), blended by the backend into a smooth colour field over the land
  base with a Voronoi-style nearest-station blend (each grid point uses only its 3 nearest
  stations, weighted 1/d³ — remote areas take the nearest station's reading, never a
  national mean; fixed −60…+50 °C scale: black → purple → blue → green → yellow → red →
  white at ≥ 50 °C) with station dots (hover for name/temp/time, click to zoom), a colour
  legend, stats and a station list in the left panel.
- **Weather warnings** — current Environment Canada alerts from `https://weather.gc.ca/`
  (retrieved from the MSC GeoMet public-alert feed `api.weather.gc.ca`, the data behind
  the weather.gc.ca alert map/table), drawn over the neutral land base map. Active
  warnings, watches, advisories and statements are listed in the left panel with counts,
  refresh and full alert text.
- **Live transit** — live vehicle positions, arrival predictions at every stop, all stops,
  route shapes and service alerts for Canadian city transit networks, loaded from official
  GTFS / GTFS-Realtime feeds: **Toronto (TTC: buses, streetcars, subway)**, **Victoria
  (BC Transit)**, **Calgary (Calgary Transit)**, **Edmonton (ETS)** and **Kitchener–Waterloo
  (GRT bus + ION LRT)** out of the box, plus **Vancouver (TransLink)**, **Ottawa (OC
  Transpo)** and **Montréal (STM)** when their free API key is configured (see below).
  Quebec City's RTC publishes no open real-time feed, so it is omitted. Transit is
  zoom-activated: zoom into a city and its network loads progressively (vehicles + alerts
  first, then stops + route lines at street zoom). Click a stop for live arrivals, a
  vehicle for its route/next stop, an alert for full text and a highlighted map footprint.
- **2026 Census boundaries** — all 10 released 2026 Census Boundary Files levels from
  Statistics Canada (Generalized cartographic boundary files, Open Government Licence –
  Canada) rendered as an indigo WebGL line overlay: provinces and territories, census
  divisions (default), census subdivisions, economic regions, census agricultural regions,
  census consolidated subdivisions, aggregate dissemination areas, dissemination areas,
  dissemination blocks and federal electoral districts (2023 representation order).
  Dissemination areas are a full standard level in the 2026 release (59,604 features;
  feature list ~431 KB br). All non-DB levels (including DA) stream their indigo boundary
  lines through the unified tile catalog (`census/2026/<level>/borders`, visible
  country/region/city tiles); dissemination blocks (508,248 features) remain a tiled
  level on a 30 km map-space grid (11,904 non-empty tiles; manifest ~5 MB raw / ~208 KB
  br) and the panel only loads visible DB map tiles when zoomed in (viewport width ≤
  ~90 km, up to 24 tiles per view, 4 parallel fetches, bounded session tile cache of 48
  tiles / 40 MB); wider views show a “Zoom in to see dissemination blocks” hint and a
  disabled search note. If a manifest marks another level tiled it uses the same tiled
  path. Full levels have a debounced feature search (name, UID, DGUID, type or province);
  all levels have a selected-feature card (name, type, UID, DGUID, province, land area
  km²), tooltip on hover, click selection with a topmost outline, loading/error/retry
  states and `census_level` URL sync (plus `census=<uid>` deep links for full levels;
  tiled levels ignore/drop the uid). Combines with elections, weather, temperature and
  transit; credits list dataset/level details.

The look is the light, square-cornered `Share Tech Mono` dashboard style; election
geometry/results are rendered with a WebGL2 canvas fed by precomputed buffers (no WebGPU,
no client-side triangulation or earcut in the browser). The 2025 election is prepared from
Elections Canada's 45th GE official results, poll-by-poll files and boundary shapefiles;
the 2021 election is prepared from Elections Canada's 44th GE official results,
poll-by-poll files and 2013-representation-order boundary shapefiles in the same way.

**Tiled data plane (Addenda 30–31).** All streamed map geometry — base land/lakes/coast/
province borders, rivers, 2026 Census Road Network File (RNF) roads, road labels,
election ridings fill/borders, weather fill/borders, temperature fill/fill-low and 2026
Census boundaries (all non-DB levels) — is fetched from `/api/tiles/catalog` and
`/api/tiles/<layer>/<level>/<tileId>` (SMCG buffers or JSON road labels, compressed by
the browser via `.br`/`.gz` siblings). The catalog has three map-space levels: one
`country` tile (`0_0`), a 4×4 `region` grid and `city` tiles (30 km cells only over the
8 city-water coverage boxes, anchored at `[-2700000,-2800000]`). The frontend chooses
`country` when the viewport is wider than ~2,200 km, `region` for medium widths (or when
city coverage does not intersect the view / the layer lacks city tiles) and `city` at
≤ ~180 km viewport width when the rotation-aware visible bounds intersect city coverage
(only visible tiles, up to 32 nearest city tiles with a small margin). Country tiles are
one request per layer; region requests the visible 4×4 cells. Tiles load through a small
global fetch queue (5 parallel), bounded in-memory LRU cache (256 tiles / 64 MB), upload
into per-layer WebGL tile groups (multiple buffers per layer; out-of-view buffers are
unloaded while cached tiles remain available), and auto-retry failures once with manual
retry paths. Only active layers request tiles (base land fill + coastline/lake shores/
province borders at boot; elections/weather/temperature/census/transit only when
enabled; rivers/roads/road-label tiles lazily on toggle or persisted prefs; road labels
only while ROADS and ROAD LABELS are both on). Pans/zooms/rotations/resizes schedule a
throttled tile sync using the same rotation-aware `visibleMapBounds` culling as the
overlays. Explicit weather/temperature refresh reloads the catalog (`?t=...`, no-store)
and bumps cache-busting tile query versions (`?v=N`) after clearing the JS cache so
updated live geometry is fetched. Level changes are stale-while-loading: while the
new country/region/city tiles load, the previous level's WebGL buffers and road
labels stay on screen (pinned in the tile cache) and are swapped out atomically
when every wanted tile for the target level is ready, so zooming never blanks the
map or double-draws fills. Sparse/empty valid grid tiles return 200 with an empty SMCG
header (or `{"labels":[]}` for label JSON); unknown/malformed tile requests remain 404. In the deployed reader/writer architecture the tile catalog and tiles are
served from the GCS tile DB (`smc-db/tiles/v1/...`); locally the same API is served from
`backend/data/tiled/tiles/v1/`.

## Interface

- **The whole screen is the map.** The WebGL2 canvas fills the viewport; two panels slide
  in from the left and right edges (both open by default, collapse with `×`, reopen with
  the left edge tab — `ELECTION ▸` when an election layer is most recent, `WEATHER ▸`
  for weather alerts, `TEMP ▸` for temperature, `TRANSIT ▸` for live transit, `MAP ▸`
  when no layer is enabled — and the `◂ SYSTEM` right edge tab).
- **Left panel = info about the most recently enabled layer** (with everything off it
  shows base-map info). On an election map: the election
  summary (seats, popular vote, totals, legend, source) or, with a riding selected, that
  riding's result (winner, stats, candidate bars, polls won). On the weather map: active
  alert counts, refresh button, the alert list and the selected alert's full text
  (progressive: the list + map draw from the summary doc, then the selected alert's full
  text and outline geometry load on demand). On the
  temperature map: min/mean/max stats, the −60…+50 °C black→white colour legend, refresh
  and the station list (hottest first) — loaded progressively: the header/legend and a
  coarse field paint from the tiny summary + coarse grid, then the station list/dots and
  the full-resolution field stream in. On the transit map: a list of live cities when
  zoomed out (click one to fly there); zoomed into a city, its live summary (modes,
  vehicle counts, alerts, feed status), active service-alert list with detail card, stop
  search, and the selected stop's live arrival predictions or selected vehicle's route /
  next stop. With no layers enabled: base-map info with a
  live legend/state of the base layers. Click a riding
  on an election map or an alert (on the map or in the list) to zoom to it; `Esc` or
  clicking empty space clears the selection.
- **Accurate city shorelines & water bodies (Addenda 22–23).** The coarse national base
  map (official NRCan Atlas 1:1M, simplified ~600 m) still merges Toronto's harbour and
  islands into land and is too coarse for every city at street zoom. When you zoom in
  (viewport width ≤ ~220 km) the base map lazily fetches the official provincial
  hydrography manifest, then for each covered city whose region intersects the view
  (viewport ≤ its `fade_from_m`) fetches water-fill, island land-fill, shoreline and river
  buffers in
  parallel (cached for the session; fetching never happens at country zoom). Covered
  cities: Toronto, Vancouver, Victoria, Montréal, Ottawa, Calgary, Edmonton and
  Kitchener–Waterloo, sourced from official provincial open data — Ontario Hydro Network
  (OGL–Ontario) for Toronto, Kitchener–Waterloo and the Ontario side of Ottawa; BC
  Freshwater Atlas + TRIM Enhanced Base Map Ocean (OGL–BC) for Vancouver and Victoria
  (US-side waters omitted; BC water clipped against US Census TIGERweb land); Alberta
  Base Features Hydrography (OGL–Alberta) for Calgary and Edmonton; Québec GRHQ (CC-BY
  4.0) for Montréal and the Québec side of Ottawa (Ottawa merges OHN + GRHQ). The opaque
  water fill (`--bg`) is drawn above the coarse
  coastline/lake shores and coarse roads/rivers; each water polygon's hole rings (islands)
  are painted with an opaque **land fill** (`<city>.land.bin`, SMCG kind 16, `#e8e4d8`)
  right after the water fill so islands read as land instead of the underlying coarse
  base layer — followed by accurate shoreline lines and blue river lines, with
  weather alerts staying above everything. Once a city's buffers have started loading, its
  overlay stays drawn whenever its `map_bbox` intersects the view, including after zooming
  back out past `fade_from_m` (the coarse base is not restored for loaded cities; the
  rectangular city clip region can become visible at very wide zooms). Switching `LAKES`
  off hides the whole city-water overlay (the solid-land toggle still works); `RIVERS`
  controls the city river lines while the shoreline stays with `LAKES` on.
- **Deeper zoom (Addendum 21).** The maximum zoom is 8× closer than before
  (`MAX_SCALE_FACTOR = 3200`, ≈2.1 m/px, ≈3.3 km across a 1600 px viewport): scroll-wheel
  and two-finger pinch zoom reach it, stop-click focus frames ~3.2 km, city/deep-link
  fly-to framing stays at the ~28 km core view, and route-fit/overlap projections,
  hit-testing, outlines, labels and the city-water overlay use the same map-space
  projection so everything stays aligned at every scale. Transit stop dots grow slightly
  at very deep zoom (< ~6 km viewport) to stay usable.
- **Refresh & cold-loading behaviour (Addenda 17–20).** `↻ refresh` (weather, temperature,
  transit city) and the background stale-while-revalidate temperature refresh call
  `?refresh=1`, which returns the current cached payload immediately with `X-Refreshing: 1`
  and `X-Data-Generation`; the panel keeps its `◌ refreshing…` state while polling normal
  GETs (~600 ms, up to 30 s) until `X-Data-Generation` (or `updated`/`fetched_at`) changes,
  then swaps all dependent stages (weather list + geometry + selected detail; temperature
  summary + stations + coarse/full fills; transit summary/vehicles/alerts + selected
  arrivals/alert detail). If the worker does not publish within 30 s the old data stays on
  screen with a small inline error and `↻ retry`. When a live cache is cold the backend
  returns 503 `loading` (weather/temperature cache unavailable; transit stops/routes/
  arrivals/alert detail) or a minimal `loading: true` transit doc (summary/vehicles/alerts);
  the frontend shows a muted `preparing live data…` state and auto-retries about every 1 s
  for up to 55 s before falling back to the usual inline error + retry buttons.
- **Tiled base map & overlays.** The base map, elections, weather, temperature and
  census boundary geometry stream as tiles from `/api/tiles/catalog` (country / region /
  city levels), including the 2026 Statistics Canada Road Network File (RNF) roads and
  RNF road labels. A subtle `map tiles · loading N` / failed indicator with retry appears
  under BASE MAP in the right panel while base tiles are loading or retried; inactive
  layers request nothing. City water buffers, transit overlays, poll geometry and
  election/census detail/pick/feature endpoints remain on their existing on-demand APIs.
- **Road labels.** With ROADS on, a `ROAD LABELS` toggle appears under BASE MAP (default
  on): RNF road names/numbers (e.g. `HWY 1`, `HWY 401`, `FINCH AVE W`) are loaded from
  `base/road-labels` JSON tiles for the visible tiles (merged and deduped by anchor),
  drawn along the roads, decluttered by importance and revealing more as you zoom in.
  Labels load only while ROADS and ROAD LABELS are both on; turning them off unloads the
  label tiles while caching them for a fast re-enable; if the catalog has no label layer
  the toggle shows n/a.
- **Poll hover.** While a riding's polling-division split is shown (2025 or 2021), hovering
  a poll highlights its outline and shows a tooltip with the poll number/name, winning
  party, votes by party (with party colours), electors and rejected ballots (or "no votes
  recorded"). Backed by the per-poll `polls` array in `/api/elections/<eid>/polls/<ed>`.
- **Right panel = software/system panel.** Brand header, the **MAP** layer toggles grouped
  into subcategories — **POLITICAL** (2025 General Election, 2021 General Election; one
  election at a time), **WEATHER** (Weather Warnings, Temperature), **TRANSIT** (Live
  Transit — zoom-based, city networks pop in as you zoom in) and **CENSUS** (2026 Census
  Boundaries — Statistics Canada boundary lines with level chips, search, hover tooltip
  and click selection) — turn on as many as you like, or none for just the base map.
  The left panel describes the most recently enabled layer (disable and
  re-enable a layer to bring its panel back). **BASE MAP**
  toggles (Lakes on/off — off fills interior lakes as land while Hudson Bay and the
  Great Lakes stay water; Rivers blue lines; Roads grey lines; Road labels appears only
  while Roads is on), **VIEW** (reset view +
  controls) and a `CREDITS & SOURCES →` link. Source status and app/about info live on
  the credits page.
- **Credits page at `/credits`** ("Credits & Sources") — data sources listed dynamically
  from the backend status (Elections Canada 2025 & 2021, Environment Canada weather
  alerts and temperatures, live transit agencies, Statistics Canada 2026 Census Boundary
  Files, Statistics Canada 2026 Road Network File (RNF), NRCan Atlas 1:1M government base
  map, official provincial city hydrography) with live ready/updated/detail info, plus
  licences,
  software/tools, hosting notes and app/about info. `← BACK TO MAP` returns to `/`.
- Drag to pan, scroll to zoom; on touch screens one-finger drag pans and **two-finger pinch
  zooms** (anchored at the finger midpoint, two-finger drag pans while pinching) and
  **two-finger rotate** turns the map around the gesture midpoint. Map labels, overlays,
  outlines and picking rotate with the data. When rotated off north a small square compass
  button appears at the bottom-left of the map strip; clicking it snaps back to north-up
  without changing centre/zoom/selection. `reset view` also resets rotation.
- With the census layer on, zooming all the way in (wheel or pinch) automatically switches
  the active level to the deepest available level (Dissemination blocks); zooming back out
  and in again re-arms it, and a manual chip choice at max zoom is respected.
  Deep links: `/?layers=election-2025,weather-alerts&ed=35099` (2025 ridings + weather
  warnings, riding selected), `/?layers=election-2021&ed=35099`, `/?layers=temperature`,
  `/?layers=weather-alerts,temperature`, `/?layers=weather-alerts&alert=<id>`,
  `/?layers=temperature&station=<id>`, `/?layers=transit&city=toronto`,
  `/?layers=transit&city=toronto&stop=<stop_id>`, `/?layers=transit&city=toronto&route=<route_id>`,
  `/?layers=transit&city=toronto&transit_alert=<id>`,
  `/?layers=census-2026&census_level=cd&census=<uid>`
  (census level defaults to `cd`; `census_level` is kept in the URL whenever the census
  layer is enabled);
  legacy `?ed=`, `?alert=`, `?map=weather`, `?map=temperature`, `?map=election-2021` are
  still accepted.
- The browser talks to **nothing except the Blood backend** (same-origin `/api/...` and
  static files; fonts are bundled; the backend serves the built frontend itself).

## Architecture

```
frontend/   Svelte 5 + Vite 6 app. Full-viewport WebGL2 canvas (stencil mask clips ridings
            and polls to the land base; no WebGPU, no client-side triangulation) plus
            sliding left/right overlay panels and the /credits page. Same-origin requests only.
backend/    Blood-lang HTTP server + background worker roles (same binary, package
            `backend`, entry `backend.main`; role selected by `SMC_ROLE`).
            Serving process: pure artifact server — serves frontend/dist and the
            JSON/binary API from prebuilt/ready files in memory/disk, does point
            picking per election, and adds `Server-Timing: gen;dur=<ms>` to every
            `/api/*` response. It makes no outbound network calls, never parses
            feeds or static GTFS, and never compresses large bodies on the request
            path.
            Worker role `SMC_ROLE=worker`: owns transit (spawns the detached
            `transit_prefetch.mjs` Node fetcher for live GTFS-RT feeds; downloads/
            extracts static GTFS via `transit_static.mjs`; parses protobuf/CSV in
            Blood and writes ready-to-serve transit JSON, precompressed `.gz/.br`
            siblings and compact binary arrivals/stop stores under
            `data/ready/transit/<city>/` with an atomic `current.json` pointer).
            Worker role `SMC_ROLE=refresh`: owns weather alerts and temperature
            refresh (HTTPS fetch, projection/triangulation/blend, compression
            helper) and publishes ready weather/temperature files under
            `data/ready/weather/` and `data/ready/temperature/` with atomic
            `current.json` pointers. `run.sh` starts supervisor loops for both
            roles (single instance per role via pid files; they exit when the
            server pid stops; restart automatically if a worker crashes).
            `?refresh=1` on transit/weather/temperature writes a refresh marker
            for the workers and immediately returns the current generation with
            `X-Refreshing: 1` / `X-Data-Generation: <gen>` (the UI keeps its
            refreshing state and polls until the generation changes).
backend/scripts/
            Data preparation tooling (run once; not the runtime server):
              prepare_election_2021_raw.py  Elections Canada 44th GE sources -> 2021 raw JSON
              prepare_election.mjs          <raw dir> <out dir>: triangulated SMCG election
                                            buffers, meta, riding details, poll sets, pick
                                            index (used for both 2025 and 2021)
              prepare_base_gov.py           official Canada base map (uv + shapely + pyproj
                                            + pyshp): NRCan Atlas of Canada 1:1M Landmass/
                                            Waterbodies/Islands/BoundaryLines -> land fills
                                            (lakes cut / solid), coastline, lake shores,
                                            province borders; calls land_fill.mjs + vendored
                                            earcut for fills (run directly or via prepare_land)
              prepare_land.py               NRCan Atlas 1:1M Rivers (snapped to riding
                                            boundaries where a river forms one) + legacy
                                            StatCan NRN roads/labels fallback; runs
                                            prepare_base_gov.py first by default
              prepare_rnf_2026.py           Statistics Canada 2026 Census Road Network File
                                            (Ranks 1–5, detailed ArcGIS REST) -> map-space
                                            SMCG rank buffers + RNF road labels + manifest
              build_tiles.mjs               Node-only 3-level tile builder (country 1 tile,
                                            region 4x4, city 30 km only in city coverage);
                                            emits SMCG/JSON tiles + catalog + .br/.gz
              validate_tiles.mjs            deep tile validation (headers, bounds, colours,
                                            siblings, coverage invariants)
              writer_server.mjs             Cloud Run writer HTTP service (/internal/update,
                                            /healthz, secret-protected)
              writer_pipeline.mjs           source archive -> live refresh -> build tiles ->
                                            upload derived data + tiles + catalog to GCS DB
              reader_start_trigger.mjs      fire-and-forget reader startup signal to writer
                                            (+ ?refresh=1 file watcher, retry/backoff)
              weather_reference.mjs         reference weather pipeline; seeds data/weather/
                                            cache (the runtime pipeline is Blood code)
              compress_assets.mjs           precompresses derived data + frontend/dist into
                                            .br/.gz siblings (run by run.sh, incremental)
              compress_files.mjs            recompresses specific files (used by the backend
                                            after a temperature refresh so .br/.gz stay fresh)
              transit_fetch.mjs             Node HTTPS fetch helper for agency feeds/static
                                            GTFS whose hosts need TLS 1.2 or redirects
              transit_static.mjs            static GTFS zip extraction (only stops/routes/
                                            trips/shapes; never stop_times) + shape simplify
              transit_prefetch.mjs          persistent GTFS-RT prefetcher (keep-alive,
                                            parallel feeds, atomic raw snapshots)
              transit_fetch.mjs             single-feed Node fetch helper (temperature
                                            provincial fallback)

backend/data/
            raw/election-2025/   prepared 2025 raw JSON (ridings/results/polls) + info.json
            raw/election-2021/   prepared 2021 raw JSON + info.json
            (official base-map layers come from NRCan's Atlas of Canada 1:1M, downloaded
            into a temporary prep cache and not kept in the repo; e.g. /tmp/opencode/gov-base-cache)
            derived/elections/2025/  meta.json, ridings/, polls/, SMCG binaries, pick index
            derived/elections/2021/  same layout for the 2021 election
            derived/land_fill.bin, land_fill_solid.bin, coastline.bin,
                    lake_shores.bin, province_borders.bin   base map buffers
            derived/rivers.bin, roads.bin, road_labels.json   rivers + legacy roads/labels
            derived/rnf/              2026 Census Road Network File: rank1..5.bin (SMCG
                                      kind 11 lines) + road_labels.json + manifest.json
                                      (all + .br/.gz)
            tiled/tiles/v1/           built 3-level tile store + catalog.json (+ .br/.gz);
                                      populated by build_tiles.mjs / uploaded to smc-db/
            derived/city_water/       official provincial city hydrography: index.json manifest
                                      + per-city <city>.fill.bin / .land.bin / .shore.bin /
                                      .rivers.bin (+ .br/.gz)
            derived/census/2026/      2026 Census boundary files: index.json manifest + per-level
                                      borders.bin (SMCG kind 17) / pick.bin / features.json
                                      for full levels; tiled levels (db, and da if tiled) add
                                      tiles/<tileId>/ borders.bin / pick.bin / features.json
                                      plus db/manifest.json (grid tile_m + tile bboxes)
                                      (all + .br/.gz)
            weather/             live alert cache (alerts.json, fill.bin, borders.bin)
            temperature/         live temperature cache (doc.json, fill.bin, fill_low.bin)
            transit/<city>/      static GTFS cache per live city (extracted stops.txt,
                                 routes.txt, trips.txt, shapes.txt + meta.json; ~24 h TTL)
            transit/live/<city>/ raw GTFS-RT snapshots (`vehicles-*.bin`, `trips-*.bin`,
                                 `alerts-*.bin`) + per-feed metadata written by the
                                 prefetcher; `transit/tmp/` holds private worker config
                                 (mode 600, never served), pid/heartbeat/trigger files
            ready/transit/<city>/ immutable `g<generation>/` directories holding ready
                                 transit artifacts (`summary`, `vehicles`, `alerts` +
                                 details, `stops`, `routes` + details, binary arrivals/
                                 stop stores incl. precomputed gzip slices, `.gz/.br`
                                 siblings) written completely before the atomic
                                 `current.json` pointer flip; previous generations stay
                                 for a grace period
            ready/weather/       immutable `g<generation>/` dirs with ready weather
                                 summary/detail JSON + fill/borders buffers (`.br/.gz`)
                                 and the atomic `current.json` pointer (incl. failure
                                 metadata)
            ready/temperature/   immutable `g<generation>/` dirs with ready
                                 summary(fresh/stale)/stations JSON + fill/fill_low
                                 buffers (`.br/.gz`) and `current.json`
            ready/refresh/       on-demand refresh marker files written by the server
                                 and consumed by the workers
```

Static data (election 2025 + 2021, base map) is stored and prepared with the backend so
the app doesn't depend on those sources being online. Live datasets — weather alerts,
current temperatures and transit GTFS/GTFS-Realtime — are fetched and processed by the
background workers (separate processes, never the serving process) and published as
ready-to-serve generations under `backend/data/ready/`.

**Slow networks.** The Blood server negotiates `Accept-Encoding`: precompressed Brotli
(.br, q11 from `compress_assets.mjs`) / gzip siblings are served for all derived geometry,
JSON and built frontend assets (e.g. ridings fill 4.96 MB → 769 KB br, roads 12.7 MB →
3.46 MB br, JS 264 KB → 72 KB br, CSS 69 KB → 8 KB br, city-water Toronto fill 1.98 MB →
336 KB br). Small water polygons may be omitted from `fill.bin` only to keep its br under
~350 KiB for Montréal (623 of 899 polygons) and Ottawa (681 of 1046)
(`buffers.fill_only_omissions` in the manifest); `land.bin`, `shore.bin` and `rivers.bin`
always include every polygon, ring and line. Worker-published ready payloads (weather, temperature, transit) are built in
immutable `g<generation>/` directories with pre-encoded `.br`/`.gz` siblings (q5 for live
ready JSON/geometry; arrivals stop JSON is pre-gzipped in the worker's `arrivals.bin`
slices) and only become visible when the complete generation's `current.json` pointer is
atomically flipped — the server never sees half-written raw/compressed siblings. Only
small status/pick and cold/fallback responses are compressed dynamically on request.
Hashed
`/assets/*` are `immutable` for a year, disk-derived API data and ready artifacts are
cacheable for an hour, dynamic APIs are `no-store`. The frontend only loads the critical default view at
boot (status, 2025 meta + ridings geometry, land fill) and fetches the rest lazily on first
use: ridings borders/coastline/lake shores/province borders apply progressively, while
weather alerts, rivers, roads, road labels, solid land fill, temperature, transit and the
2021 election are not requested until you open or enable them (and for transit, only the
city you zoom into). `run.sh` recompresses changed
files automatically (first run ~2.5 min for the full derived set, then ~0.1–0.6 s).

**Progressive loading (the general pattern).** For every live dataset we aim to send a
cheap summary first, then heavy detail or refined geometry on demand or in the
background, with stale-while-revalidate so cached data paints immediately:
- **Weather alerts** — `/api/weather/alerts` is a summary list (no text or rings), and
  selecting an alert fetches `/api/weather/alerts/<id>` for its full text and highlight
  rings.
- **Temperature** — `/api/temperature` is a tiny summary doc (no station array) and the
  frontend fetches it together with the coarse 45×45 `geometry/fill-low` grid to paint the
  header, legend and field immediately; `/api/temperature/stations` adds the station
  list/dots/selection, then the full 180×180 `geometry/fill` replaces the coarse field.
  Plain GETs serve the cache immediately with `"stale": true` once older than the 5-minute
  TTL; the frontend renders stale data and quietly refreshes via `?refresh=1` in the
  background (as does the REFRESH button).
- **Live transit (progressive by zoom)** — enabling the layer only fetches the tiny city
  registry. Zooming into a city (`viewport width ≤ city.metro_m`) fetches its summary,
  live vehicles and alert summaries in parallel and paints vehicles + alert markers; zooming
  in further (`≤ city.street_m`) fetches all stops and simplified **route lines** (every
  bus, streetcar, subway, rail/LRT and ferry route) in parallel. Once loaded, route lines
  stay glued to the map (drawn in map space, scaling/panning with it) at every city zoom
  level; stops appear at street zoom. Route lines are mode-styled (rail thicker than
  buses), hoverable/clickable (route card with live vehicle count, topmost highlight),
  searchable alongside stops, and filterable with `ALL` / `BUSES` / `TRAINS` / `FERRY`
  chips. Selecting a stop polls its live arrivals; selecting an alert fetches its full
  text, affected stops and route polylines for the highlight. Static GTFS (stops/routes/trip
  lookup/shapes) is downloaded and cached lazily the first time a city is used and
  refreshed daily; live feeds are cached briefly (vehicles/trip updates ≥ 8 s, alerts
  ~60 s) so polling never hammers the agencies.

- **Accurate city water (Addenda 22–23)** — the manifest is requested only once the
  viewport width is ≤ ~220 km, never at boot; each city's fill/land/shore/rivers SMCG
  buffers are fetched in parallel only when its `map_bbox` intersects the view and the
  viewport is ≤ its `fade_from_m`, then cached for the session (a missing land endpoint or
  old manifest is tolerated gracefully, with no repeated retries). Once started, a city's
  overlay stays visible whenever its `map_bbox` intersects the view — zooming back out past
  `fade_from_m` keeps the accurate water/land colours instead of flipping to the coarse
  national base layer. The overlay is drawn after coastline/lake shores and before weather
  (`coastline → lake shores → cityWaterFill → cityWaterLand → cityWaterShore →
  cityWaterRiver → weather`), hidden when `LAKES` is off, and uses the same origin-relative
  LCC map-space vertices as every other layer so it stays aligned at any zoom up to the
  deeper maximum. The only intentional polygon omission is fill-only: Montréal (623 tiny
  ponds/waterbodies of 899) and Ottawa (681 of 1046) omit the smallest polygons from
  `fill.bin` to stay within its br budget (manifest `buffers.fill_only_omissions`);
  `land.bin`, `shore.bin` and `rivers.bin` cover all official polygons, rings and lines
  (e.g. shore ring counts equal each city's `counts.water_rings`).

## Repository layout and data files

This repository holds the application source, preparation/runtime code, contracts and
documentation **only — no data**. Prepared datasets, runtime caches, third-party data
and private API keys are **never committed** (`backend/data/` and `frontend/dist/` are
git-ignored): the data belongs to its respective owners and is used under their licences
(see [NOTICE.md](NOTICE.md)). On a fresh clone, prepare the data (see
[Regenerating prepared data](#regenerating-prepared-data)) or copy your local
`backend/data/` tree in, install frontend dependencies, then run `./run.sh`. Keep API keys
out of version control (environment variables or `backend/data/transit/keys.json`, which
is git-ignored).

## Run it

One-time setup / rebuild after frontend changes:

```sh
cd frontend && npm install && npm run build && cd ..
```

Build and run the Blood backend (it serves `frontend/dist` itself):

```sh
./run.sh                 # builds the backend and runs it on http://127.0.0.1:8787
```

or manually:

```sh
cd backend
blood build -o situation-monitor   # needs the Blood compiler (0.0.25) and Clang 16+
./situation-monitor                # http://127.0.0.1:8787  (PORT=9000 overrides the port)
```

Environment variables: `PORT` (default `8787`), `BIND` (default `127.0.0.1`;
set `0.0.0.0` to listen on all interfaces, e.g. inside a container),
`FRONTEND_DIST` (default `../frontend/dist`, relative to the backend working
directory). Blood 0.0.25 is pinned in `backend/package.lock`.

Optional transit API keys (free registration; a city is listed and loaded only when its
live source is available, so without these the key-gated cities are simply absent):

| City | Agency | Variable | Sign up / terms |
| --- | --- | --- | --- |
| Vancouver | TransLink | `SMC_TRANSLINK_API_KEY` | <https://www.translink.ca/about-us/doing-business-with-translink/app-developer-resources> |
| Ottawa | OC Transpo | `SMC_OCTRANSPO_KEY` | <https://www.octranspo.com/en/plan-your-trip/travel-tools/developers> |
| Montréal | STM | `SMC_STM_API_KEY` | <https://stm.info/en/about/developers> |

Keys can alternatively be placed in `backend/data/transit/keys.json`
(`{"translink":"…","octranspo":"…","stm":"…"}`, keep it private — environment variables
take precedence). Toronto, Victoria, Calgary, Edmonton and Kitchener–Waterloo need no
keys. Quebec City's RTC does not publish real-time data as open data, so it is not
included.

Frontend development with hot reload (optional): run the backend on 8787 and
`cd frontend && npm run dev` → http://localhost:5173 (Vite proxies `/api` to the backend;
this proxy is a dev convenience only).

## API (summary — full contract in [CONTRACT.md](CONTRACT.md))

Elections are addressed by year id `<eid>` = `2025` or `2021`.

| Endpoint | Description |
| --- | --- |
| `GET /api/status` | server time + data-source registry: each source has `id,name,provider,url,ready,updated,detail` plus `kind` (`election`/`weather`/`basemap`), `map` (selectable as a map layer), `label` and `eid` — drives the right-panel MAP selector, the credits page rows and the active-map URL state |
| `GET /api/tiles/catalog` | tiled data-plane catalog: `version`, `generated_at`, `map_extent`, level grids (`country` tile `0_0`, `region` 4×4 grid, `city` origin/tile_m/coverage boxes) and `layers` metadata (`label`, `kind`/`ext`, available `levels`, `url` template) for base/elections/weather/temperature/census layers; stored in GCS `smc-db/tiles/v1/catalog.json` in the deployed reader |
| `GET /api/tiles/<layer>/<level>/<tileId>` | one SMCG buffer tile (`.bin`, precompressed `.br`/`.gz` siblings) or JSON road-label tile (`.json`), e.g. `base/land-fill/city/c119_12`, `base/road-labels/country/0_0`, `elections/2025/ridings-fill/region/r2_1`, `census/2026/cd/borders/country/0_0`; cacheable; valid grid tiles with no features return 200 with an empty SMCG header or `{"labels":[]}` JSON (unknown/malformed tile paths remain 404) |
| `GET /api/elections/<eid>/meta` | election metadata, parties/seats/vote, ridings summaries, extent |
| `GET /api/elections/<eid>/ridings/<ed>` | riding detail: candidates, stats, rings, poll link |
| `GET /api/elections/<eid>/geometry/ridings/fill` / `borders` | legacy whole-country SMCG buffers (kind 1 / 2) kept for compatibility; the frontend streams `elections/<eid>/ridings-fill` / `ridings-borders` tiles instead |
| `GET /api/elections/<eid>/polls/<ed>` (+ `/fill`, `/borders`) | poll-winner summary, local-space buffers (kind 3 / 4), and the `polls` array powering hover: `n`, `name`, `winner`, `votes` (party → count), `electors`, `rejected`, poll-local `bbox` + `rings` |
| `GET /api/base/geometry/land/fill` / `land/fill-solid` | legacy whole-country land fill with lakes cut out (kind 7) / solid land incl. lakes (kind 7); frontend streams `base/land-fill` / `base/land-fill-solid` tiles |
| `GET /api/base/geometry/coastline` / `lake-shores` / `provinces/borders` | legacy whole-country coastline, lake outlines (kind 8), internal province borders (kind 9); frontend streams `base/coastline`, `base/lake-shores`, `base/province-borders` tiles |
| `GET /api/base/geometry/rivers` / `roads` | legacy whole-country NRCan Atlas 1:1M rivers (blue, kind 10) and Statistics Canada 2026 Road Network File (RNF) roads (grey, kind 11); frontend streams `base/rivers` / `base/roads` tiles |
| `GET /api/base/road-labels` | legacy whole-country JSON label anchors (`text`, map-space `x`/`y`, `angle`, `length`); frontend merges visible `base/road-labels` JSON tiles instead |
| `GET /api/base/city-water` | manifest for the accurate city hydrography overlay: per-city `map_bbox`, `suggested_zoom_m` / `fade_from_m`, buffer metadata (`fill`/`land`/`shore`/`rivers`), fill-only omission metadata (`fill_only_omissions`), per-city official provincial `source` (name, dataset URL, attribution, licence/licence URL) and aggregate provincial attribution/licence list |
| `GET /api/base/city-water/<city>/fill` / `land` / `shore` / `rivers` | SMCG binary buffers: water-fill triangles kind 13 (`#f4f3ee`), island land-fill triangles kind 16 (`#e8e4d8`, triangulated from the water polygons' hole rings), shoreline lines kind 14 (`#6f7c76`), river lines kind 15 (blue) — precompressed `.br`/`.gz` siblings, cacheable for ~1 h |
| `GET /api/weather/alerts` (`?refresh=1`) | active alerts **summary list** (id, type, names, region, province, status, issued/expires, bbox/center, colour, `detail_url` — no full text/rings); refreshes live when older than 10 min |
| `GET /api/weather/alerts/<id>` | full single alert: summary fields + `text_en`, `text_fr` and projected `rings` (fetched lazily when an alert is selected; 404 unknown id) |
| `GET /api/weather/geometry/fill` / `borders` | legacy whole-country SMCG buffers for active alerts (kind 5 / 6); frontend streams `weather/fill` / `weather/borders` tiles |
| `GET /api/temperature` (`?refresh=1`) | current temperature **summary** doc: stats, fixed colour-scale stops, grid info (incl. `low_cols`/`low_rows`), providers, `stale`, `fill_url`, `fill_low_url`, `stations_url` — no station array; plain GETs are stale-while-revalidate (live refresh only via `?refresh=1` or no cache), TTL 5 min |
| `GET /api/temperature/stations` | temperature stations (id, name, temp, observed UTC, x, y, `source` MSC/QC/MB), sorted hottest first; served from cache |
| `GET /api/temperature/geometry/fill-low` | legacy whole-country coarse 45×45-cell SMCG kind 12 temperature grid; frontend streams `temperature/fill-low` tiles first for the first paint |
| `GET /api/temperature/geometry/fill` | legacy whole-country full 180×180-cell SMCG kind 12 temperature grid; frontend streams `temperature/fill` tiles on top (vertex-coloured from the black→white −60…+50 °C ramp, clipped to land) |
| `GET /api/transit/cities` | live transit city registry (only cities with a live source configured): id, name, agency, modes, map-space center/bbox, `metro_m` / `street_m` zoom thresholds, timezone, attribution |
| `GET /api/transit/<city>/summary` | city metadata + static GTFS readiness/counts + live feed state |
| `GET /api/transit/<city>/vehicles` (`?refresh=1`) | live vehicle positions (route, mode, x/y, bearing, vehicle, trip, headsign, next stop/ETA; TTC includes estimated subway trains derived from subway predictions) + counts by mode |
| `GET /api/transit/<city>/alerts` (`?refresh=1`) | service-alert summary list with markers, route/stop ids, effect, active state, `detail_url`; `supported:false` where the agency has no alert feed |
| `GET /api/transit/<city>/alerts/<id>` | full alert detail: plain text, url, active periods, affected stops + simplified route polylines for the map highlight |
| `GET /api/transit/<city>/stops` | every stop for the city (id, code, name, x, y) — fetched lazily at street zoom |
| `GET /api/transit/<city>/routes` | **all** routes (bus, streetcar, subway, rail/LRT, ferry) with label/name, colour, mode, route_type and simplified map-space polylines — fetched lazily at street zoom |
| `GET /api/transit/<city>/stops/<stop_id>/arrivals` (`?refresh=1`) | live arrival predictions at that stop from all trip updates, sorted by time (`route`, `headsign`, `time`, `minutes`, `vehicle`, …) |
| `GET /api/census/2026/meta` | 2026 Census boundary manifest: Statistics Canada source/licence/dataset URLs, level list (id, name, group, count, description, border bytes/points) and geometry metadata (SMCG kind 17) |
| `GET /api/census/2026/geometry/<level>/borders` | legacy whole-country SMCG kind 17 boundary lines for one level (kept for compatibility); the frontend streams non-DB levels via `census/2026/<level>/borders` tiles instead |
| `GET /api/census/2026/features/<level>` | per-level feature attribute list (`features.json`: uid, dguid, name, name_fr, type, province, land_area_m2) used for the left-panel search; attributes only |
| `GET /api/census/2026/pick?level=&x=&y=` | map-space point → `{ level, index, feature }` or `feature: null` for that level's boundary polygons |
| `GET /api/census/2026/feature/<level>/<index>` | full selected feature: attributes + map-space `rings` for the topmost outline and fit-to-feature |
| `GET /api/census/2026/tiles/<level>` | tiled-level manifest (dissemination blocks, or DA when tiled): grid `tile_m`, tile count / feature count and per-tile `{id, bbox, features, border/features/pick bytes}` |
| `GET /api/census/2026/tile/<level>/<tile_id>/borders` | SMCG kind 17 indigo boundary lines for one tile (precompressed `.br`/`.gz`, cacheable); fetched only for visible tiles at ≤ ~90 km viewport width |
| `GET /api/census/2026/tile/<level>/<tile_id>/pick?x=&y=` | map-space point → `{ level, tile, index, feature }` or `feature: null` within that tile |
| `GET /api/census/2026/tile/<level>/<tile_id>/feature/<index>` | tiled selected feature: attributes + map-space `rings` for the topmost outline |
| `GET /api/pick?x=&y=&election=<eid>` | map-space point → riding `ed` (for that election) and containing alert ids (most severe first) |
| `GET /` + static paths | built frontend from `frontend/dist` (SPA fallback serves `/credits` etc.) |

Legacy 2025 aliases (`/api/election/...`, `/api/pick` without `election`) still work.
The legacy whole-country `/api/base/geometry/*`, `/api/elections/<eid>/geometry/ridings/*`,
`/api/weather/geometry/*`, `/api/temperature/geometry/*`, `/api/base/road-labels` and
`/api/census/2026/geometry/<level>/borders` endpoints remain compatible but are no longer
called by the frontend; all streamed map layers use `/api/tiles/...` tiles. In the
two-service Cloud Run deployment the reader serves these routes from the GCS tile DB
(`smc-db/tiles/v1/...` + `smc-db/data/...`), while the writer builds/refreshes the tiles
and catalog (see CONTRACT.md Addendum 31).

Binary buffers are little-endian: 16-byte header (`SMCG`, version 1, kind, vertex count)
followed by 12-byte vertices `f32 x, f32 y, u8 r, u8 g, u8 b, u8 a`. Coordinates are
origin-relative metres in the Elections Canada 2025 Lambert Conformal Conic projection
(GRS80); the 2021 boundaries use the same projection, and weather alert polygons and the
NRCan Atlas 1:1M base map are projected into the same space by the backend tooling.

## Data sources and credits

- **Election results & boundaries** — Elections Canada (<https://www.elections.ca/>):
  - 45th General Election (2025): Official Voting Results (tables 11/12, poll-by-poll) and
    2025 federal electoral district / polling division boundary files.
  - 44th General Election (2021): Official Voting Results (tables 11/12), poll-by-poll
    results and 2021 FED / PD boundary files (open.canada.ca / Elections Canada), prepared
    by `backend/scripts/prepare_election_2021_raw.py`.
  - Open Government Licence – Canada. Advance-poll and special-vote-by-return / SVR
    geographies are not drawn (they are vote-mode slices, not geographies); their votes
    are included in the official riding totals. This matters most for 2021, where advance
    polls were a large share of all ballots cast.
- **Canada base map** — land, lakes, coastlines and internal provincial/territorial
  borders from Natural Resources Canada, *Atlas of Canada National Scale Data
  1:1,000,000* (2017 release: Landmass, Waterbodies, Islands, BoundaryLines;
  Open Government Licence – Canada). Waterbodies use the official "sparse" Atlas
  selection with a 50 km² area floor; coastline, lake shores and borders are simplified
  ~600 m / ~250 m in map space. Geometry is served as country / region / city tiles from
  the backend tile catalog (GCS-backed tile DB in the deployed reader).
- **Rivers** — Natural Resources Canada, *Atlas of Canada National Scale Data 1:1,000,000 —
  Rivers* (Open Government Licence – Canada), reprojected from NAD83 Canada Atlas Lambert
  into the map space. Where a river forms an electoral-district boundary (e.g. the Bow
  River along Calgary Confederation), the river line is aligned to that boundary so the two
  coincide at city zoom. Streamed as `base/rivers` tiles on demand.
- **Roads & highway labels** — Statistics Canada, *2026 Census Road Network File (RNF)*
  (official ArcGIS REST services
  <https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer> and
  <https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_Road_Network_File/MapServer>,
  Open Government Licence – Canada). Credit “Statistics Canada, 2026 Road Network File”.
  RNF replaces the older National Road Network GeoPackages for the base-map ROADS/ROAD
  LABELS layers: 2,225,125 road arcs across RANK 1–5 (22,526 / 40,644 / 95,143 / 247,670 /
  1,839,142), projected from Statistics Canada Lambert (EPSG:3347) into the app map space.
  Streamed as `base/roads` tiles (`country` tiles keep major ranks only for legibility,
  `region` tiles add more ranks, `city` tiles include street-level RANK 1–5 detail where
  covered); labels are RNF NAME/TYPE/DIR-derived anchors for major roads, assigned to
  visible `base/road-labels` JSON tiles and decluttered/deduped in the browser.
  Lakes, rivers, roads and road labels can be toggled from the right panel.
- **Weather alerts** — Environment and Climate Change Canada, `https://weather.gc.ca/`
  public weather alerts via the MSC GeoMet API
  (`https://api.weather.gc.ca/collections/weather-alerts/items`). Active = status not
  `ended` and not expired.
- **Current temperatures** — merged from official federal and provincial station networks:
  - **Federal** — Environment and Climate Change Canada, Meteorological Service of Canada
    (MSC) GeoMet SWOB real-time surface observations
    (`https://api.weather.gc.ca/collections/swob-realtime/items`), latest valid `air_temp`
    per station from the last 75 minutes (Open Government Licence – Canada);
  - **Québec** — MELCCFP, Réseau de surveillance du climat du Québec (RSCQ), hourly
    observations last 24 h (`donneesquebec.ca`, `Horaire_GROUPER_24h.csv`), ~255 stations;
  - **Manitoba** — Manitoba Agriculture, AgriMaps current weather conditions
    (`mbagweather.ca/partners/agol/hourly-data.csv`), ~110–120 stations (the host is
    TLS 1.2-only, so the Blood backend tries HTTPS first and falls back to the same
    public feed over HTTP).

  Provincial stations within 2 km of an MSC station are skipped. The backend then blends a
  180×180 grid over the map extent with a Voronoi-style nearest-station scheme (3 nearest
  stations, weights 1/d³, no global-mean fallback), coloured on a fixed −60…+50 °C scale:
  black, purple, blue, green, yellow, red, white (≥ 50 °C). Refreshed live at most every
  5 minutes; only the backend calls the feeds. (Alberta ACIS, BC WFWX, Saskatchewan SRC
  and Ontario/Atlantic networks had no reachable/clean public real-time feed at build
  time — the provider structure makes adding them straightforward.) Grid buffers are
  precompressed (.br/.gz) and the siblings are regenerated after every live refresh so
  Brotli clients always get the compressed grid.
- **Live transit** — official agency GTFS static schedules (stops, routes, trips, shapes)
  and GTFS-Realtime feeds (vehicles, trip updates, alerts), fetched and projected by the
  backend; only displayed for cities with a live source:
  - **Toronto** — Toronto Transit Commission (TTC): GTFS-RT buses/streetcars via
    `bustime.ttc.ca/gtfsrt/vehicles`, `/trips`, subway trip updates via
    `gtfsrt.ttc.ca/trips/subway`, alerts via `gtfsrt.ttc.ca/alerts/all`; static GTFS from
    Toronto Open Data (`OpenData_TTC_Schedules.zip`, Open Government Licence – Toronto).
    Subway trains have no GPS in the feed — their markers are estimated along the line
    from the subway arrival predictions and labelled as estimated.
  - **Victoria** — BC Transit, Victoria Regional Transit System (`bct.tmix.se`, operator 48;
    GTFS + GTFS-RT; BC Transit Open Data Terms of Use).
  - **Calgary** — Calgary Transit GTFS + GTFS-RT on the City of Calgary Open Data Portal
    (`data.calgary.ca`; Open Government Licence – City of Calgary).
  - **Edmonton** — Edmonton Transit Service GTFS + GTFS-RT (`gtfs.edmonton.ca`; Open
    Government Licence – City of Edmonton).
  - **Kitchener–Waterloo** — Grand River Transit bus + ION LRT GTFS + GTFS-RT
    (`webapps.regionofwaterloo.ca`; Region of Waterloo open data).
  - **Vancouver** — TransLink GTFS + GTFS-RT (`gtfs-static.translink.ca`,
    `gtfsapi.translink.ca`, requires the free `SMC_TRANSLINK_API_KEY`; TransLink Open API
    terms).
  - **Ottawa** — OC Transpo GTFS + GTFS-RT (`nextrip-public-api.azure-api.net`, requires
    the free `SMC_OCTRANSPO_KEY`; vehicle positions and trip updates; OC Transpo publishes
    no GTFS-RT alerts).
  - **Montréal** — STM GTFS + GTFS-RT (`stm.info`, `api.stm.info`, requires the free
    `SMC_STM_API_KEY`; vehicle positions and trip updates; STM's service status is a
    separate API with no GTFS-RT alerts feed).
  - **Quebec City** — RTC publishes only static GTFS (no public real-time data), so it is
    intentionally omitted.
- **City shorelines & water bodies** — official provincial hydrography, water polygons
  (island holes triangulated as accurate land fill) and waterway lines extracted from
  official open-data services and pre-triangulated offline by the backend for Toronto,
  Vancouver, Victoria, Montréal, Ottawa, Calgary, Edmonton and Kitchener–Waterloo:
  - **Ontario** — Ontario Hydro Network (OHN), Land Information Ontario / Geospatial
    Ontario, Government of Ontario (`geohub.lio.gov.on.ca`): Toronto, Kitchener–Waterloo
    and the Ontario side of Ottawa; Open Government Licence – Ontario.
  - **British Columbia** — BC Freshwater Atlas (lakes, rivers, manmade waterbodies,
    stream network, bays & channels) + TRIM Enhanced Base Map Ocean (GeoBC / DataBC,
    Government of British Columbia, `catalogue.data.gov.bc.ca`): Vancouver and Victoria;
    Open Government Licence – British Columbia. TRIM EBM Ocean covers Canadian and
    US waters, so US-side land is clipped out using the US Census TIGERweb Washington
    State polygon (public domain) and cross-border US waters are omitted (outside-Canada
    background).
  - **Alberta** — Alberta Base Features Hydrography, Base Waterbody Polygon (20K) +
    Stream (20K) (Alberta Environment and Protected Areas, Government of Alberta,
    `geospatial.alberta.ca`): Calgary and Edmonton; Open Government Licence – Alberta.
  - **Québec** — Géobase du réseau hydrographique du Québec (GRHQ), surfaces et réseau
    linéaire (MRNF / MELCCFP, Gouvernement du Québec, `donneesquebec.ca`): Montréal and
    the Québec side of Ottawa; CC-BY 4.0.
  - **Ottawa** merges the Ontario Hydro Network (Ontario side) with Québec GRHQ (Québec
    side). US-side waters are omitted/outside-Canada background throughout. The browser
    only fetches the backend's manifest and pre-built buffers, lazily when zoomed into a
    covered city. Per-source attribution, licences and links are listed on `/credits`.
- **2026 Census boundary files** — Statistics Canada, *2026 Census Boundary Files*
  (Generalized cartographic boundary files; credit “Statistics Canada, 2026 Census
  Boundary Files”), Open Government Licence – Canada:
  <https://www12.statcan.gc.ca/census-recensement/2026/geo/sip-pis/boundary-limites/index2026-eng.cfm?year=26>
  (open data: <https://open.canada.ca/data/en/dataset/edf21f3a-33c2-4602-9694-d6e1361692a9>).
  Official Esri REST layers on `geo.statcan.gc.ca` (NAD83 Statistics Canada Lambert,
  EPSG:3347) are projected offline into the shared map space; all 10 released levels are
  included: provinces/territories, census divisions, census subdivisions, economic
  regions, census agricultural regions, census consolidated subdivisions, aggregate
  dissemination areas, dissemination areas, dissemination blocks and federal electoral
  districts (2023 representation order). Dissemination areas are a full standard level
  (`da/` with `borders.bin`, `pick.bin`, `features.json`; 59,604 features). Dissemination
  blocks are a tiled level (30 km map-space grid, 11,904 non-empty tiles, 508,248
  features; `db/manifest.json` + `db/tiles/<tileId>/…` in
  `backend/data/derived/census/2026/db/`) so only visible map tiles are fetched at deep
  zoom; a manifest can mark any level tiled. Non-DB boundary geometry is built into the
  unified tile catalog (`census/2026/<level>/borders`, country/region/city tiles) and
  streamed by the frontend; DB keeps its manifest + per-tile borders/pick/feature
  endpoints. Boundary lines are simplified indigo SMCG kind-17 buffers; data is not
  stored in the repository. Listed on `/credits`.
- Official sources are stored/prepared with the backend: derived rivers/roads/labels, city
  water, census boundaries and all election/base layers live in `backend/data/derived/`
  and are built into the tiled store (`backend/data/tiled/tiles/v1/`; uploaded to the GCS
  tile DB in the deployed writer/reader architecture); the running app never fetches
  Natural Resources Canada, Statistics Canada, Elections Canada or the provincial
  hydrography services at runtime.
- **Triangulation** — election/base-map prep uses vendored
  [Mapbox earcut](https://github.com/mapbox/earcut) (ISC, `backend/scripts/vendor/`); the
  runtime weather triangulator is Blood code implementing ear clipping.
- **Font** — Share Tech Mono via `@fontsource/share-tech-mono` (bundled, SIL OFL).
- The in-app `/credits` page lists all of the above with links.

## Regenerating prepared data

```sh
cd backend
python3 scripts/prepare_election_2021_raw.py                  # 2021 raw JSON (downloads once)
node scripts/prepare_election.mjs data/raw/election-2025 data/derived/elections/2025
node scripts/prepare_election.mjs data/raw/election-2021 data/derived/elections/2021
uv run --with shapely --with pyproj python scripts/prepare_land.py   # base map + rivers/roads/labels
node scripts/weather_reference.mjs                            # optional: re-seed weather cache
node scripts/compress_assets.mjs --force                      # refresh .br/.gz siblings for derived + dist
```

`./run.sh` runs `compress_assets.mjs` incrementally on every start, so after rebuilding
the frontend or regenerating derived files you can just start the app; the first ever run
takes ~2.5 minutes (Brotli q11 over ~380 MB of derived data), later runs are sub-second.

`prepare_election.mjs` reads `<raw dir>/info.json` (`id`, `title`, `short_title`, `date`,
`source`, `source_url`) and writes `meta.json`, riding/poll detail JSON and the SMCG
binaries for that election. The base-map script needs `uv` (shapely + pyproj) and network
access on first run for the NRCan rivers zip; the 2026 Census Road Network File is
prepared separately with `backend/scripts/prepare_rnf_2026.py` from Statistics Canada's
2026 RNF ArcGIS REST service (raw page cache under `/tmp/opencode/rnf2026/`, not
committed), and tiles are built with `backend/scripts/build_tiles.mjs`; the election
scripts need Node (earcut is vendored).

## Docker / Cloud Run (reader + writer, GCS tile DB)

One multi-stage `Dockerfile` builds the frontend (Node 24 + Vite, precompressed
`.br`/`.gz`), compiles the Blood backend with the prebuilt Blood 0.0.25 release
compiler, and produces a **data-free** runtime image with Node, the Blood binary,
the writer/tile scripts and `frontend/dist`. The same image runs both Cloud Run
services selected by `SMC_SERVICE_ROLE`:

- **Reader** (`SMC_SERVICE_ROLE=reader`, default): Blood server + frontend dist.
  It **never downloads or extracts the data archive** and answers immediately on
  cold start. All data reads come from the GCS object DB
  (`gs://situation-monitor-canada-bucket/smc-db/`, configurable via
  `SMC_GCS_BUCKET`/`SMC_GCS_PREFIX`/`SMC_GCS_BASE_URL`) through a bounded
  in-memory LRU cache, including the tile catalog/tiles, static API artifacts and
  live snapshots. Reader env:
  `SMC_SERVICE_ROLE=reader`, `SMC_GCS_ENABLED=1`, `SMC_GCS_BUCKET`,
  `SMC_GCS_PREFIX=smc-db`, `SMC_WRITER_URL=https://<writer-url>`,
  `SMC_WRITER_SECRET` (secret), optional `SMC_CACHE_MAX_BYTES` (default
  256 MiB). On startup it sends a fire-and-forget **“update this”** signal
  (`POST {SMC_WRITER_URL}/internal/update` with `X-SMC-Writer-Secret`), with
  retry/backoff and no blocking of responses.
- **Writer** (`SMC_SERVICE_ROLE=writer`): Node `writer_server.mjs` with
  `/internal/update` (secret-required; synchronously runs the full update:
  download `SMC_SOURCE_URL`, refresh live weather/temperature/transit snapshots,
  run `build_tiles.mjs` for all 3-level tiles + RNF, upload derived artifacts,
  live snapshots, tiles and **catalog last** to `smc-db/`, write
  `writer/status.json` + `generation.json`) and `/healthz`; concurrent updates
  return 409. Writer env: `SMC_SERVICE_ROLE=writer`, `SMC_WRITER_SECRET`,
  `SMC_GCS_BUCKET`, `SMC_GCS_PREFIX=smc-db`,
  `SMC_SOURCE_URL=https://storage.googleapis.com/situation-monitor-canada-bucket/smc-data.tar.gz`
  (optional `SMC_SOURCE_SHA256`), live API keys
  (`SMC_TRANSLINK_API_KEY`, `SMC_OCTRANSPO_KEY`, optional `SMC_STM_API_KEY`).
  The runtime service account needs `roles/storage.objectAdmin` on the bucket.
  Local testing supports `SMC_DB_DIR=<dir>` and `SMC_GCS_UPLOAD_MOCK=1`.

Both Cloud Run services run with **`--min-instances=0 --max-instances=1
--no-cpu-throttling --cpu-boost`**: the reader uses 2 CPU / 2 GiB (cache
headroom), the writer 4 CPU / 8 GiB with `--timeout=3600` for the full build +
upload (subsequent runs skip unchanged GCS objects). Neither has min-instances
set to 1. On a cold reader start the server answers immediately from the DB; the
trigger wakes the writer which updates the DB asynchronously in the background.
`?refresh=1` requests received by the reader write a refresh marker forwarded by
the trigger watcher to the writer. In DB mode the reader runs no upstream
fetchers; writer refreshes live feeds on its update runs.

**Prepare/upload the canonical source archive** (data is never committed to the
repo or baked into the image). The archive contains the prepared derived data
(including RNF rank buffers/labels and census), fallback weather/temperature
caches and extracted static GTFS caches; no API keys or live ready snapshots:

```sh
backend/scripts/pack_data.sh /tmp/smc-data.tar.gz
gcloud storage cp /tmp/smc-data.tar.gz \
  gs://situation-monitor-canada-bucket/smc-data.tar.gz
```

On the first writer run (or after resetting the DB prefix) it populates
`smc-db/tiles/v1/...`, `smc-db/data/derived/...`, `smc-db/data/derived/live/...`
and catalog/status objects. The local tile store can be built/validated with:

```sh
node backend/scripts/build_tiles.mjs --source backend/data --out backend/data/tiled --validate
node backend/scripts/validate_tiles.mjs --source backend/data --out backend/data/tiled --deep
```

**GitHub Actions:** `.github/workflows/docker.yml` builds the image on every
push to `main` (and version tags / manual dispatch) and publishes it to GitHub
Container Registry as `ghcr.io/sanjaycal/situationmonitorcanada:latest` plus
`main`, tag and `sha-<commit>` tags. Pull requests build without pushing. The
post-push smoke test starts the reader role with no archive and verifies
instant `/api/status` + frontend shell, runs the trigger self-test, and starts
the writer role to verify `/healthz` and that `/internal/update` rejects
unauthorized requests (401) without GCS credentials.

Example Cloud Run deployment (project `polinodes`, region
`northamerica-northeast2`; deploy the reader first or writer first, then point
the reader at the writer URL; both min-instances 0):

```sh
gcloud run deploy situationmonitorcanada-writer \
  --image ghcr.io/sanjaycal/situationmonitorcanada:latest \
  --region northamerica-northeast2 --allow-unauthenticated \
  --min-instances=0 --max-instances=1 --no-cpu-throttling --cpu-boost \
  --cpu=4 --memory=8Gi --timeout=3600 \
  --set-env-vars SMC_SERVICE_ROLE=writer,SMC_GCS_BUCKET=situation-monitor-canada-bucket,SMC_GCS_PREFIX=smc-db,SMC_SOURCE_URL=https://storage.googleapis.com/situation-monitor-canada-bucket/smc-data.tar.gz,SMC_UPLOAD_CONCURRENCY=32 \
  --set-secrets SMC_WRITER_SECRET=SMC_WRITER_SECRET:latest,SMC_TRANSLINK_API_KEY=SMC_TRANSLINK_API_KEY:latest,SMC_OCTRANSPO_KEY=SMC_OCTRANSPO_KEY:latest

gcloud run services update situationmonitorcanada \
  --region northamerica-northeast2 \
  --min-instances=0 --max-instances=1 --no-cpu-throttling --cpu-boost \
  --cpu=2 --memory=2Gi \
  --set-env-vars SMC_SERVICE_ROLE=reader,SMC_GCS_ENABLED=1,SMC_GCS_BUCKET=situation-monitor-canada-bucket,SMC_GCS_PREFIX=smc-db,SMC_WRITER_URL=https://<writer-url> \
  --set-secrets SMC_WRITER_SECRET=SMC_WRITER_SECRET:latest
```

The writer endpoint is protected by the shared secret header; the Cloud Run
service allows unauthenticated invocation only so the reader's startup signal
can wake it without an ID token (use Cloud Run IAM/ID tokens if you prefer).
Local development still works without GCS:
`./run.sh` (legacy filesystem mode: starts worker supervisors and serves local
`backend/data` plus `backend/data/tiled` tiles); set `SMC_DB_DIR=<dir>` or
`SMC_GCS_ENABLED=1` to run the reader in DB mode locally and
`SMC_SERVICE_ROLE=writer` to run the writer server. API keys can be passed as
`SMC_TRANSLINK_API_KEY`, `SMC_OCTRANSPO_KEY`, `SMC_STM_API_KEY` or via
`backend/data/transit/keys.json` in local dev. Without data the reader still
starts instantly and reports missing sources; the writer fills the DB when
signalled. `SMC_WRITER_URL` empty disables the trigger.

## Deployment

This is meant to be hosted at **`situationMonitorCanada.12344man.dev`** (once it's in a
good spot). Nothing is hardcoded for that host: the built frontend only uses same-origin
relative paths (`/api/...`, `/assets/...`, `/credits`), and the Blood backend serves both
`frontend/dist` and the API on one loopback port (`127.0.0.1:8787`, `PORT` overridable).
Put a TLS-terminating reverse proxy in front of it for that hostname:

```
situationMonitorCanada.12344man.dev  ->  http://127.0.0.1:8787   (proxy all paths)
```

The same backend can run from the published Docker image (above), binding
`0.0.0.0:8787` inside the container with the prepared `backend/data` volume
mounted; point the proxy at the published container port instead of the host
process.

Build the frontend (`npm run build`) and the backend (`blood build -o situation-monitor`),
then run **`./run.sh`** (it builds, compresses, launches the artifact server plus the
detached transit/refresh workers and their supervisors) and point the proxy at
`127.0.0.1:8787`. Running `./situation-monitor` alone starts only the serving process
(useful for serving existing artifacts without live updates); start it through `run.sh`
or launch the `SMC_ROLE=worker` / `SMC_ROLE=refresh` roles yourself for live data. No CORS
or absolute origin configuration is needed; `/credits` and other extension-less paths are
handled by the backend's SPA fallback. Outbound HTTPS from the worker processes is needed
for the live datasets: `api.weather.gc.ca` (weather alerts, SWOB temperatures), the Québec/Manitoba
temperature feeds, and the transit feeds/static schedules listed above (only for cities
you zoom into). Set `SMC_TRANSLINK_API_KEY`, `SMC_OCTRANSPO_KEY` / `SMC_STM_API_KEY` in
the service environment if you want Vancouver / Ottawa / Montréal. The first use of a
transit city downloads its static GTFS (10–75 MB) into `backend/data/transit/<city>/`;
allow disk space for that cache.

## Notes

- Blood is early pre-alpha (0.0.25) and its TLS stack is unaudited — this is a local
  dashboard, not an internet-facing service. The backend binds `127.0.0.1` by default
  (`BIND=0.0.0.0` only inside a container / behind a reverse proxy).
- Weather data is cached in `backend/data/weather/` (`alerts.json`, `fill.bin`,
  `borders.bin`), temperatures in `backend/data/temperature/` (`doc.json`, `fill.bin`,
  `fill_low.bin`), transit static GTFS + live snapshots in `backend/data/transit/`; workers
  publish ready-to-serve generations under `backend/data/ready/` (`weather/`,
  `temperature/`, `transit/<city>/`) with `current.json` pointers that the serving
  process reads. City hydrography buffers live under `backend/data/derived/city_water/`.
- Election ridings are clipped to the land mask (`land_fill.bin`, built from NRCan Atlas
  1:1M) in the WebGL2 stencil buffer, so riding fills never cover lakes or ocean even
  though electoral-district polygons do.


### Serve / worker split (Addendum 17–20)

- **Server (`./situation-monitor`, no `SMC_ROLE`)**: pure artifact server; never calls
  upstream hosts, never downloads/extracts static GTFS, never parses protobuf/CSV or
  gzips large JSON on request. Warm API generation is well under the 10 ms budget
  (`Server-Timing: gen;dur=<ms>` on every `/api/*` response). Missing/cold artifacts
  return immediate `503 {error, loading}` (or transit `loading:true` payloads) and
  write a refresh marker for the workers.
- **Transit worker (`SMC_ROLE=worker`)**: loads static GTFS caches (downloading them
  if absent through the Node helpers), starts `scripts/transit_prefetch.mjs` (private
  mode-600 config with keys; keep-alive, parallel fetches; snapshots every ~10 s for
  vehicles/trips and ~50 s for alerts), parses changed raw snapshots in Blood, and
  publishes ready transit JSON / pre-encoded `.gz`/`.br` / binary arrivals stores +
  precomputed gzip slices into a new `g<generation>/` directory, then atomically
  flips `current.json` so the very next request serves the new generation (previous
  generations stay for a grace period for in-flight readers; old raw/compressed
  siblings are never overwritten in place). Failed fetches keep the last successful
  snapshot (stale + notices). Arrivals requests use per-generation cached indexes and
  pread only the requested stop/arrival slice (never the multi-MB blob).
- **Refresh worker (`SMC_ROLE=refresh`)**: schedules weather alerts (600 s) and
  temperature (300 s) refresh and reacts immediately to refresh markers; publishes
  complete versioned `data/ready/weather/g<gen>/` and
  `data/ready/temperature/g<gen>/` artifacts (`.br`/`.gz` written before the atomic
  pointer flip) and recovers failure state from the pointer on restart. Failed
  refreshes keep the last-good data but republish it with `stale: true`,
  `error` + `notices` (details/stations marked too) and update the pointer/heartbeat;
  `/api/status` surfaces source `stale`/`error`/`last_failure_epoch` and
  `worker.roles.transit/refresh` `last_error`/`last_failure_epoch`/`stale`.
  `?refresh=1` returns the current artifact immediately with `X-Refreshing: 1`;
  clients poll until `X-Data-Generation` changes. Refresh stages checkpoints the
  server pid between provider requests, processing and compression steps; `run.sh`
  supervisors also terminate a worker promptly when the server exits, so shutdown
  mid-refresh finishes in ~1 s.
- **Lifecycle**: `run.sh` launches supervisor loops for both worker roles as children
  of the server process; each role has a pid file, claims a single instance, exits
  when the server pid disappears (including mid-refresh), and is restarted if it
  crashes. `/api/status` includes a `worker` object (`running`, per-role `pid`,
  `last_error`, `last_failure_epoch`, `stale`) and the serving process keeps working
  from existing `data/ready` artifacts even if workers are down.
- **Frontend refresh & cold loading (implemented)**: refresh buttons for transit /
  weather / temperature and the temperature stale-while-revalidate flow call
  `?refresh=1`, keep their refreshing state while polling the normal endpoint every
  ~600 ms (up to 30 s) until `X-Data-Generation` changes (or data `updated`/`fetched_at`
  changes), then reload all dependent stages (weather list + geometry + selected detail;
  temperature summary + stations + fills; transit summary/vehicles/alerts + selected
  arrivals/alert detail). A timeout keeps the old data with an inline error and `↻ retry`.
  Cold caches (`503` with `loading`, weather/temperature `cache unavailable`, or transit
  `loading: true` docs) auto-retry every ~1 s for up to 55 s with a muted
  `preparing live data…` state before showing the existing error/retry. `api.js` exposes
  `X-Data-Generation`, `X-Refreshing` and `Server-Timing` via `*Meta` helpers alongside
  the existing doc/data methods. `/api/status` worker state (`worker.running`,
  `worker.roles.transit/refresh`) is shown as a small line on `/credits`.
- **Deeper zoom / city water**: see Addenda 21–23 notes above; `MAX_SCALE_FACTOR = 3200`
  and the lazy official-provincial city-water overlay live in `frontend/src/lib/map.js` +
  `App.svelte`.

## Licence

- **Source code:** licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0) — see [LICENSE](LICENSE).
- **Data is not ours and is not redistributed here.** No datasets are included in this
  repository (they belong to their respective owners — Elections Canada, Natural
  Resources Canada, Statistics Canada, Environment and Climate Change Canada, provincial
  hydrography and temperature agencies, transit agencies, etc. — and are used under
  their own licences/terms). The AGPL applies to this project's code only. See
  [NOTICE.md](NOTICE.md) for the ownership/licence overview and the in-app `/credits`
  page / [Data sources and credits](#data-sources-and-credits) for the full list.
