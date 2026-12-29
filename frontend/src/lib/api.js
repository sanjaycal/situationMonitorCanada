// Every runtime request goes to the backend on the same origin. URLs come
// either from the fixed /api/... contract paths or from fill_url / borders_url
// fields in API responses, which are accepted only when they are root-relative
// /api/ paths (never another host).
//
// Addenda 18–20: responses carry `X-Data-Generation` / `X-Refreshing` (and
// `Server-Timing`); `?refresh=1` is non-blocking (returns the current payload,
// `X-Refreshing: 1`). Meta helpers expose these headers so callers can poll
// normal GETs until a new generation lands. Doc/data helpers keep the older
// signatures used by most callers and tests.

function apiPath(url, fallback) {
  if (typeof url === 'string' && url.startsWith('/api/') && !url.startsWith('//')) return url
  return fallback
}

async function readError(res) {
  let body = null
  let msg = ''
  try {
    body = await res.json()
    if (body && typeof body.error === 'string' && body.error) msg = body.error
  } catch {
    // body was not JSON
  }
  if (!msg) msg = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
  const err = new Error(msg)
  err.name = 'ApiError'
  err.status = res.status
  err.body = body
  err.loading = body?.loading === true || body?.loading === 'true'
  err.generation = res.headers.get('X-Data-Generation') || null
  err.refreshing = res.headers.get('X-Refreshing') === '1'
  err.serverTiming = res.headers.get('Server-Timing') || null
  return err
}

function metaFrom(res, extra = {}) {
  return {
    status: res.status,
    generation: res.headers.get('X-Data-Generation') || null,
    refreshing: res.headers.get('X-Refreshing') === '1',
    serverTiming: res.headers.get('Server-Timing') || null,
    ...extra
  }
}

// `cache` follows the backend's Cache-Control policy: disk-derived data
// (elections meta/ridings/polls/geometry, base geometry, road labels) uses the
// browser's default cache so `public, max-age=3600` works; dynamic endpoints
// (status, weather alerts + geometry, temperature, transit, pick) stay
// `no-store`.
async function getJSONMeta(url, cache = 'no-store') {
  const res = await fetch(url, {
    cache,
    headers: { Accept: 'application/json' }
  })
  if (!res.ok) throw await readError(res)
  const doc = await res.json()
  return metaFrom(res, { doc })
}

async function getBinaryMeta(url, cache = 'no-store') {
  const res = await fetch(url, {
    cache,
    headers: { Accept: 'application/octet-stream' }
  })
  if (!res.ok) throw await readError(res)
  const data = await res.arrayBuffer()
  return metaFrom(res, { data })
}

async function getJSON(url, cache = 'no-store') {
  return (await getJSONMeta(url, cache)).doc
}

async function getBinary(url, cache = 'default') {
  return (await getBinaryMeta(url, cache)).data
}

const enc = encodeURIComponent
const jsonMeta = (url, refresh = false, cache = 'no-store') =>
  getJSONMeta(`${url}${refresh ? '?refresh=1' : ''}`, cache)

export const api = {
  status: () => getJSON('/api/status'),

  // Multi-election API (eid = "2025" | "2021"). No legacy /api/election paths.
  electionMeta: (eid) => getJSON(`/api/elections/${enc(eid)}/meta`, 'default'),
  riding: (eid, ed) => getJSON(`/api/elections/${enc(eid)}/ridings/${enc(ed)}`, 'default'),
  ridingFill: (eid, url) =>
    getBinary(apiPath(url, `/api/elections/${enc(eid)}/geometry/ridings/fill`)),
  ridingBorders: (eid, url) =>
    getBinary(apiPath(url, `/api/elections/${enc(eid)}/geometry/ridings/borders`)),

  polls: (eid, ed) => getJSON(`/api/elections/${enc(eid)}/polls/${enc(ed)}`, 'default'),
  pollFill: (eid, ed, url) =>
    getBinary(apiPath(url, `/api/elections/${enc(eid)}/polls/${enc(ed)}/fill`)),
  pollBorders: (eid, ed, url) =>
    getBinary(apiPath(url, `/api/elections/${enc(eid)}/polls/${enc(ed)}/borders`)),

  // Tiled data plane (Addenda 30–31): `/api/tiles/catalog` once at boot and
  // `/api/tiles/<layer>/<level>/<tile>` tile buffers/JSON for all streamed
  // map layers. The catalog is small and fetched no-store; tile requests use
  // the browser cache (refresh appends a version query to bust it).
  tilesCatalog: ({ bust = null } = {}) => {
    const q = bust != null ? `?t=${enc(String(bust))}` : ''
    return getJSONMeta(`/api/tiles/catalog${q}`, 'no-store')
  },
  tileBinary: (url) => getBinary(apiPath(url, '/api/tiles/missing'), 'default'),
  tileJSON: (url) => getJSON(apiPath(url, '/api/tiles/missing'), 'default'),

  // Legacy whole-country geometry endpoints (kept for compatibility with old
  // callers/tests; the app streams the matching tiles instead and never calls
  // these at runtime).
  landFill: (url) => getBinary(apiPath(url, '/api/base/geometry/land/fill')),
  landFillSolid: (url) => getBinary(apiPath(url, '/api/base/geometry/land/fill-solid')),
  coastline: (url) => getBinary(apiPath(url, '/api/base/geometry/coastline')),
  lakeShores: (url) => getBinary(apiPath(url, '/api/base/geometry/lake-shores')),
  provinceBorders: (url) => getBinary(apiPath(url, '/api/base/geometry/provinces/borders')),
  rivers: (url) => getBinary(apiPath(url, '/api/base/geometry/rivers')),
  roads: (url) => getBinary(apiPath(url, '/api/base/geometry/roads')),
  // Optional highway/major-road label anchors (JSON: { count, labels: [...] }).
  roadLabels: (url) => getJSON(apiPath(url, '/api/base/road-labels'), 'default'),

  // Accurate city shorelines / hydrography (official provincial sources): manifest +
  // per-city SMCG buffers (kind 13 water fill, 14 shoreline, 15 rivers).
  // Derived artifacts with long cache headers: browser default cache.
  cityWaterManifest: () => getJSON('/api/base/city-water', 'default'),
  cityWaterBuffer: (url, city, layer) =>
    getBinary(
      apiPath(url, `/api/base/city-water/${enc(city)}/${enc(layer)}`),
      'default'
    ),

  // Weather alerts: summary list + per-alert detail (full text + rings).
  alertsMeta: (refresh = false) => jsonMeta('/api/weather/alerts', refresh),
  alerts: (refresh = false) => jsonMeta('/api/weather/alerts', refresh).then((r) => r.doc),
  alertDetailMeta: (url) => getJSONMeta(apiPath(url, '/api/weather/alerts'), 'no-store'),
  alertDetail: (url) => getJSON(apiPath(url, '/api/weather/alerts'), 'no-store'),
  weatherFillMeta: (url) =>
    getBinaryMeta(apiPath(url, '/api/weather/geometry/fill'), 'no-store'),
  weatherFill: (url) => getBinary(apiPath(url, '/api/weather/geometry/fill'), 'no-store'),
  weatherBordersMeta: (url) =>
    getBinaryMeta(apiPath(url, '/api/weather/geometry/borders'), 'no-store'),
  weatherBorders: (url) =>
    getBinary(apiPath(url, '/api/weather/geometry/borders'), 'no-store'),

  // Current station temperatures (MSC SWOB + provincial networks): staged
  // summary doc → stations list + coarse fill-low → full-res kind-12 fill.
  temperatureMeta: (refresh = false) => jsonMeta('/api/temperature', refresh),
  temperature: (refresh = false) =>
    jsonMeta('/api/temperature', refresh).then((r) => r.doc),
  temperatureStationsMeta: (url) =>
    getJSONMeta(apiPath(url, '/api/temperature/stations'), 'no-store'),
  temperatureStations: (url) =>
    getJSONMeta(apiPath(url, '/api/temperature/stations'), 'no-store').then((r) => r.doc),
  temperatureFillLowMeta: (url) =>
    getBinaryMeta(apiPath(url, '/api/temperature/geometry/fill-low'), 'no-store'),
  temperatureFillLow: (url) =>
    getBinaryMeta(apiPath(url, '/api/temperature/geometry/fill-low'), 'no-store').then(
      (r) => r.data
    ),
  temperatureFillMeta: (url) =>
    getBinaryMeta(apiPath(url, '/api/temperature/geometry/fill'), 'no-store'),
  temperatureFill: (url) =>
    getBinaryMeta(apiPath(url, '/api/temperature/geometry/fill'), 'no-store').then(
      (r) => r.data
    ),

  // Live transit (Addendum 13): city registry + per-city staged data/cards.
  transitCities: () => getJSON('/api/transit/cities'),
  transitSummaryMeta: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/summary`, refresh),
  transitSummary: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/summary`, refresh).then((r) => r.doc),
  transitVehiclesMeta: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/vehicles`, refresh),
  transitVehicles: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/vehicles`, refresh).then((r) => r.doc),
  transitAlertsMeta: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/alerts`, refresh),
  transitAlerts: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/alerts`, refresh).then((r) => r.doc),
  transitAlertDetailMeta: (city, url, refresh = false) => {
    const base = apiPath(url, `/api/transit/${enc(city)}/alerts`)
    const target = refresh
      ? base + (base.includes('?') ? '&refresh=1' : '?refresh=1')
      : base
    return getJSONMeta(target, 'no-store')
  },
  transitAlertDetail: (city, url) =>
    getJSONMeta(apiPath(url, `/api/transit/${enc(city)}/alerts`), 'no-store').then((r) => r.doc),
  transitStopsMeta: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/stops`, refresh),
  transitStops: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/stops`, refresh).then((r) => r.doc),
  transitRoutesMeta: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/routes`, refresh),
  transitRoutes: (city, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/routes`, refresh).then((r) => r.doc),
  transitArrivalsMeta: (city, stopId, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/stops/${enc(stopId)}/arrivals`, refresh),
  transitArrivals: (city, stopId, refresh = false) =>
    jsonMeta(`/api/transit/${enc(city)}/stops/${enc(stopId)}/arrivals`, refresh).then(
      (r) => r.doc
    ),

  // 2026 Census boundary files (Addendum 27): manifest, per-level SMCG
  // kind-17 border lines, feature attributes list, map-space pick, and full
  // feature detail (attributes + rings for the selection outline).
  censusMeta: () => getJSON('/api/census/2026/meta', 'default'),
  censusBorders: (level, url) =>
    getBinary(
      apiPath(url, `/api/census/2026/geometry/${enc(level)}/borders`),
      'default'
    ),
  censusFeatures: (level, url) =>
    getJSON(apiPath(url, `/api/census/2026/features/${enc(level)}`), 'default'),
  censusFeature: (level, index) =>
    getJSON(
      `/api/census/2026/feature/${enc(level)}/${enc(String(index))}`,
      'default'
    ),
  censusPick: (level, x, y) =>
    getJSON(
      `/api/census/2026/pick?level=${enc(level)}&x=${enc(Number(x))}&y=${enc(Number(y))}`
    ),
  // Tiled 2026 Census levels (e.g. dissemination blocks): tile manifest and
  // per-tile borders / pick / feature detail (Addendum 28).
  censusTiles: (level) => getJSON(`/api/census/2026/tiles/${enc(level)}`, 'default'),
  censusTileBorders: (level, tileId) =>
    getBinary(
      `/api/census/2026/tile/${enc(level)}/${enc(String(tileId))}/borders`,
      'default'
    ),
  censusTilePick: (level, tileId, x, y) =>
    getJSON(
      `/api/census/2026/tile/${enc(level)}/${enc(String(tileId))}/pick?x=${enc(
        Number(x)
      )}&y=${enc(Number(y))}`
    ),
  censusTileFeature: (level, tileId, index) =>
    getJSON(
      `/api/census/2026/tile/${enc(level)}/${enc(String(tileId))}/feature/${enc(
        String(index)
      )}`,
      'default'
    ),

  // eid omitted → alerts-only pick (weather layer without an election layer).
  pick: (x, y, eid = null) =>
    getJSON(
      `/api/pick?x=${enc(Number(x))}&y=${enc(Number(y))}${
        eid ? `&election=${enc(eid)}` : ''
      }`
    )
}

// Alias kept alongside electionMeta(eid), as named in CONTRACT.md.
api.electionsMeta = api.electionMeta
