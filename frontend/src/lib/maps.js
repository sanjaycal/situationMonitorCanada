// Layer registry + URL state for the multi-layer map.
//
// Enabled layers are /api/status source ids in enable order (oldest → newest);
// the last entry is the most recently enabled layer and drives the left panel.
// Per-kind behaviour:
//   kind === 'election'    -> /api/elections/<eid>/... (id is `election-<eid>`)
//   kind === 'weather'     -> weather endpoints (id is `weather-alerts`; the
//                             legacy alias `weather` is accepted in URLs)
//   kind === 'temperature' -> /api/temperature (id is `temperature`)
// `base-map` is the shared land base and never an enabled layer (the backend
// serves it with map:false).

export const WEATHER_ID = 'weather-alerts'
export const WEATHER_URL_ALIAS = 'weather'
export const TEMPERATURE_ID = 'temperature'
export const TRANSIT_ID = 'transit'
export const CENSUS_ID = 'census-2026'
export const BASE_MAP_ID = 'base-map'
export const DEFAULT_MAP_ID = 'election-2025'
export const DEFAULT_LAYER = DEFAULT_MAP_ID

// Origin-relative Elections Canada LCC extent shared by every map
// (CONTRACT.md "Map coordinate system"). Used at boot before any election
// meta document has been loaded.
export const MAP_EXTENT = [-2680477.51, -2712066.03, 2680477.61, 2712065.85]

/** 'election' | 'weather' | 'temperature' | 'basemap' | 'unknown' from an id. */
export function kindOfMap(id) {
  if (id === WEATHER_ID || id === WEATHER_URL_ALIAS) return 'weather'
  if (id === TEMPERATURE_ID) return 'temperature'
  if (id === TRANSIT_ID) return 'transit'
  if (id === CENSUS_ID || id === 'census') return 'census'
  if (id === BASE_MAP_ID) return 'basemap'
  if (typeof id === 'string' && id.startsWith('election-') && id.length > 'election-'.length) {
    return 'election'
  }
  return 'unknown'
}

/** Election id ("2025" / "2021") for an `election-<eid>` map id, else null. */
export function eidOfMap(id) {
  return kindOfMap(id) === 'election' ? id.slice('election-'.length) : null
}

export function mapIdForEid(eid) {
  return `election-${String(eid).trim()}`
}

/** Canonical layer id for a URL token, or null when it is not an enableable
 *  layer (base-map / map-only / unknown ids are ignored quietly). */
export function canonicalLayerId(token) {
  const v = String(token ?? '').trim()
  if (!v) return null
  if (v === WEATHER_URL_ALIAS || v === WEATHER_ID) return WEATHER_ID
  if (v === TEMPERATURE_ID) return TEMPERATURE_ID
  if (v === TRANSIT_ID) return TRANSIT_ID
  if (v === CENSUS_ID || v === 'census') return CENSUS_ID
  if (v === 'election-2025' || v === 'election') return 'election-2025'
  if (v === 'election-2021') return 'election-2021'
  return null
}

/** Canonical URL token for an enabled layer id. */
export function layerUrlValue(id) {
  return id
}

/** Normalise an ordered layer list: drop unknown/duplicate ids and keep at
 *  most one election layer (the first one listed; order is preserved). */
export function normalizeLayers(tokens) {
  const out = []
  let election = null
  for (const token of tokens ?? []) {
    const id = canonicalLayerId(token)
    if (!id || out.includes(id)) continue
    if (kindOfMap(id) === 'election') {
      if (election) continue
      election = id
    }
    out.push(id)
  }
  return out
}

/**
 * Parse a query string into { layers, ed, alert, station }.
 *   ?layers=<ids oldest→newest>   canonical enabled-layer list
 * Legacy params (used only when `layers` is absent):
 *   ?map=<id or comma list>       `weather` → weather-alerts; base-map /
 *                                 map-only / unknown → ignored
 *   ?ed=<ed>                      implies election-2025 when no election listed
 *   ?election=2021                implies election-2021 (overrides map election)
 *   ?alert=<id>                   implies weather-alerts (appended)
 *   ?station=<id>                 implies temperature (appended)
 * With no state at all the default layer is ['election-2025']; an explicit
 * empty list (e.g. ?layers= or ?map=base-map) means no layers (base map only).
 * Selection params are returned as-is; callers apply them only when their
 * layer is enabled and after its data loads.
 */
export function parseLayerState(params) {
  const transitCity = params.get('city')
  const transitStop = params.get('stop')
  const transitAlert = params.get('transit_alert')
  const transitVehicle = params.get('vehicle')
  const transitRoute = params.get('route')
  const hasTransitParam = [transitCity, transitStop, transitAlert, transitVehicle, transitRoute].some(
    (v) => v != null && v !== ''
  )
  const censusLevel = params.get('census_level')
  const censusUid = params.get('census')
  const hasCensusParam = [censusLevel, censusUid].some((v) => v != null && v !== '')
  const hasLayersParam = params.has('layers')
  let layers
  if (hasLayersParam) {
    layers = normalizeLayers(String(params.get('layers') ?? '').split(','))
  } else {
    const hasAny =
      ['map', 'ed', 'alert', 'election', 'station'].some((k) => params.has(k)) ||
      hasTransitParam ||
      hasCensusParam
    const raw = []
    if (hasTransitParam) raw.push(TRANSIT_ID)
    if (hasCensusParam) raw.push(CENSUS_ID)
    const mapParam = params.get('map')
    if (mapParam != null && mapParam !== '') {
      for (const part of String(mapParam).split(',')) {
        const id = canonicalLayerId(part)
        if (id) raw.push(id)
      }
    }
    const ed = params.get('ed')
    if (ed != null && ed !== '' && !raw.some((id) => kindOfMap(id) === 'election')) {
      raw.push('election-2025')
    }
    const election = params.get('election')
    if (election != null && election !== '') {
      const e = String(election).trim()
      const eid =
        e === '2021' || e === 'election-2021'
          ? 'election-2021'
          : e === '2025' || e === 'election-2025'
            ? 'election-2025'
            : null
      if (eid) {
        for (let i = raw.length - 1; i >= 0; i--) {
          if (kindOfMap(raw[i]) === 'election' && raw[i] !== eid) raw.splice(i, 1)
        }
        raw.push(eid)
      }
    }
    const alert = params.get('alert')
    if (alert != null && alert !== '' && !raw.includes(WEATHER_ID)) raw.push(WEATHER_ID)
    const station = params.get('station')
    if (station != null && station !== '' && !raw.includes(TEMPERATURE_ID)) raw.push(TEMPERATURE_ID)
    layers = normalizeLayers(raw)
    if (!hasAny) layers = [DEFAULT_LAYER]
  }
  return {
    layers,
    ed: params.get('ed') || null,
    alert: params.get('alert') || null,
    station: params.get('station') || null,
    city: transitCity || null,
    stop: transitStop || null,
    transit_alert: transitAlert || null,
    vehicle: transitVehicle || null,
    route: transitRoute || null,
    census_level: censusLevel || null,
    census: censusUid || null
  }
}
