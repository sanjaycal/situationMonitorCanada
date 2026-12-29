<script>
  import { onDestroy, onMount, tick } from 'svelte'
  import { ElectionMap } from './lib/map.js'
  import { visibleMapBounds, worldToScreen } from './lib/geo.js'
  import { api } from './lib/api.js'
  import { formatNumber } from './lib/format.js'
  import { pollAt } from './lib/polls.js'
  import { LandMaskRenderer } from './lib/landMask.js'
  import {
    BASE_MAP_ID,
    MAP_EXTENT,
    CENSUS_ID,
    TEMPERATURE_ID,
    TRANSIT_ID,
    WEATHER_ID,
    eidOfMap,
    kindOfMap,
    parseLayerState
  } from './lib/maps.js'
  import LeftPanel from './lib/components/LeftPanel.svelte'
  import WeatherPanel from './lib/components/WeatherPanel.svelte'
  import RightPanel from './lib/components/RightPanel.svelte'
  import CreditsPage from './lib/components/CreditsPage.svelte'
  import PollTooltip from './lib/components/PollTooltip.svelte'
  import BaseMapPanel from './lib/components/BaseMapPanel.svelte'
  import SourcePanel from './lib/components/SourcePanel.svelte'
  import TemperaturePanel from './lib/components/TemperaturePanel.svelte'
  import TemperatureTooltip from './lib/components/TemperatureTooltip.svelte'
  import TransitPanel from './lib/components/TransitPanel.svelte'
  import TransitTooltip from './lib/components/TransitTooltip.svelte'
  import CensusPanel from './lib/components/CensusPanel.svelte'
  import CensusTooltip from './lib/components/CensusTooltip.svelte'
  import {
    CENSUS_DEFAULT_LEVEL,
    censusLevelIsTiled,
    censusLevelName,
    featureDisplayName,
    ringsBbox
  } from './lib/census.js'
  import { TileManager, tileLayerSpec } from './lib/tiles.js'
  import {
    isRailish,
    modeColour,
    modeMatchesFilter,
    routeBbox,
    routeColour,
    routeVehicleCount,
    sanitizeColour
  } from './lib/transit.js'

  // Panel widths (CSS px). Below NARROW_BREAKPOINT the panels narrow a little
  // so the uncovered map strip stays usable on 1024-wide screens.
  const LEFT_W = 360
  const RIGHT_W = 380
  const NARROW_LEFT_W = 330
  const NARROW_RIGHT_W = 350
  const NARROW_BREAKPOINT = 1120
  // Narrow / drawer layout (below 960 px: phones and small tablets): panels
  // become slide-in drawers overlaying the map (width viewport - 56 px so a
  // sliver of map stays visible), they start closed, only one drawer is open
  // at a time, and the map always fits the full viewport (no panel insets ->
  // never a negative strip). 1024/1280/1600 keep the side-panel layout.
  const DRAWER_BREAKPOINT = 960
  const DRAWER_MIN = 240
  const DRAWER_MAX = 340
  const DRAWER_GAP = 56

  const isCreditsPage =
    typeof window !== 'undefined' && /\/credits\/?$/.test(window.location.pathname)
  const initialParams =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams()
  const initialLayerState = parseLayerState(initialParams)

  let canvasEl = $state(null)
  let viewportW = $state(typeof window !== 'undefined' ? window.innerWidth : 1600)
  const panelNarrow = $derived(viewportW < NARROW_BREAKPOINT)
  const drawerLayout = $derived(viewportW < DRAWER_BREAKPOINT)
  const initialDrawer = typeof window !== 'undefined' && window.innerWidth < DRAWER_BREAKPOINT
  const drawerW = $derived(
    Math.max(DRAWER_MIN, Math.min(DRAWER_MAX, viewportW - DRAWER_GAP))
  )
  const leftW = $derived(drawerLayout ? drawerW : panelNarrow ? NARROW_LEFT_W : LEFT_W)
  const rightW = $derived(drawerLayout ? drawerW : panelNarrow ? NARROW_RIGHT_W : RIGHT_W)

  // --- map / boot state
  let map = null // ElectionMap instance (plain, not reactive)
  let mapInit = null // shared init promise
  let mapUp = $state(false)
  let baseReady = $state(false)
  let mapRotationDeg = $state(0)
  let mapError = $state('')
  let booting = $state(true)
  let bootError = $state('')
  let notice = $state('')
  let noticeTimer = null

  // --- enabled data layers: /api/status source ids in enable order (oldest →
  //     newest). The last entry is the most recently enabled and drives the
  //     left panel; layers can combine (at most one election layer).
  let enabledLayers = $state(initialLayerState.layers)
  let leftOpen = $state(!initialDrawer)
  let rightOpen = $state(!initialDrawer)

  // --- base-map layer toggles (apply in every map mode; persisted locally).
  // Only land/fill is critical at boot; land/fill-solid, rivers, roads and the
  // road-label anchors are fetched lazily on first use (or after the first
  // paint for toggles persisted ON).
  let baseLayers = $state(readBasePrefs())
  let landSolidReady = $state(false)
  let landSolidLoading = $state(false)
  let landSolidFailed = $state(false)
  let riversReady = $state(false)
  let riversLoading = $state(false)
  let riversFailed = $state(false)
  let roadsReady = $state(false)
  let roadsLoading = $state(false)
  let roadsFailed = $state(false)
  let labelsLoading = $state(false)
  let labelsFailed = $state(false)
  let labelsReady = $state(false)
  let landSolidPromise = null
  let riversPromise = null
  let roadsPromise = null
  let labelsPromise = null
  let deferredStarted = false
  // Unified tiled data plane (Addenda 30–31): one catalog + tile manager
  // shared by the base map, elections, weather, temperature and census
  // boundaries. `tileStatus` mirrors the manager's aggregate status for a
  // subtle loading/error indicator; `tileCaps` is the set of layer names the
  // catalog advertises.
  let tileMan = null
  let tileCatalogReady = $state(false)
  let tileCatalogError = $state('')
  let tileCaps = $state({})
  let tileStatus = $state({
    ready: false,
    catalogError: '',
    generatedAt: null,
    active: 0,
    loading: 0,
    failed: 0,
    loaded: 0,
    error: '',
    layers: {}
  })
  let tileSyncTimer = null
  let tileSyncLastRun = 0
  // Highway label anchors sorted by road length desc (plain, non-reactive).
  let roadLabels = []
  let labelCanvasEl = $state(null)
  let labelCtx = null
  // NOTE: the overlay 2D context is created with { willReadFrequently: true }
  // (CPU-backed canvas). The GPU-accelerated 2D canvas in headless
  // Chrome/SwiftShader could rasterise earlier paint ops after a clearRect that
  // had no subsequent draw, leaving a stale transit overlay after disabling
  // the layer; the CPU canvas also makes the canvas readbacks in QA/tests cheap
  // and keeps clearing deterministic.
  let labelFontPx = 0
  const labelWidths = new Map()
  // Offscreen WebGL2 land mask + 2D scratch canvas used to clip the overlay
  // riding/poll outlines to land (raw SMCG upload at boot; no Path2D build).
  let landMask = null
  let clippedCanvas = null
  let clippedCtx = null

  // --- election state (meta docs cached per election id; geometry buffers in
  //     a plain Map). `meta` belongs to the election currently uploaded to the
  //     renderer (`loadedEid`).
  let metas = $state.raw({}) // eid -> meta document
  let loadedEid = $state(null)
  let electionLoading = $state(false)
  let electionError = $state('')
  const metaPromises = new Map() // eid -> Promise<meta>
  let electionSeq = 0
  let electionTileEid = null // eid whose riding tile layers are active

  let selectedEd = $state(null)
  let detail = $state(null)
  let detailLoading = $state(false)
  let detailError = $state('')
  let pollInfo = $state(null)
  let pollsLoading = $state(false)
  let pollsError = $state('')
  // Poll hover data for the selected riding (plain; only valid while pollsDrawn)
  let hoverPolls = []
  let hoverCenter = null
  let pollsDrawn = false
  let hoveredPoll = null // object identity of the highlighted poll
  let hoverPoll = $state(null) // poll shown in the tooltip
  let hoverPos = $state({ x: 0, y: 0 })

  // --- weather state (Addendum 11: summary list + lazy per-alert detail; the
  //     list renders as soon as the summary doc arrives, geometry loads in
  //     parallel and never blocks it)
  let alertsDoc = $state(null)
  let weatherLoading = $state(false)
  let weatherRefreshing = $state(false)
  let weatherPreparing = $state(false) // cold cache: retrying 503/loading responses
  let weatherError = $state('')
  let weatherGeneration = null // X-Data-Generation seen for the current alerts doc
  let alertId = $state(null)
  let alertDetail = $state(null) // { id, loading, error, data } for the selected alert
  const alertDetailCache = new Map() // id -> full alert (text + rings)
  const alertDetailPromises = new Map() // id -> pending detail request
  let alertDetailSeq = 0

  // --- temperature state (Addendum 12: staged load — summary + coarse fill →
  //     stations → full fill; SWR client; lazy, cached per session)
  let tempDoc = $state(null) // summary doc (stations live separately)
  let tempStations = $state(null) // station list (null until stations stage lands)
  let tempStationsLoading = $state(false)
  let tempStationsError = $state('')
  let tempStationsDone = false // plain flag for pending deep links / retries
  let tempLoading = $state(false) // initial staged load in progress
  let tempRefreshing = $state(false) // explicit REFRESH button spinner
  let tempPreparing = $state(false) // cold cache: retrying 503 loading responses
  let tempError = $state('') // summary failure (existing error/retry)
  let tempRefreshError = $state('') // refresh timed out / failed (old data kept)
  let tempGeneration = null // X-Data-Generation seen for the current summary
  let tempFieldNotice = $state('') // full-fill failure / field notice (+ retry)
  let tempFieldLoading = $state(false) // coarse fill failed, full fill still pending
  let tempSelectedId = $state(null)
  let tempHover = $state(null) // station shown in the tooltip
  let tempHoverPos = $state({ x: 0, y: 0 })
  let tempSeq = 0
  // Temperature tile layers (coarse fill-low then full fill, tiled like all
  // other streamed geometry; cached server-side and in the tile manager LRU).
  const TEMP_LOW_TILE = 'temperature/fill-low'
  const TEMP_FULL_TILE = 'temperature/fill'
  let tempLowLoaded = false
  let tempFullLoaded = false
  let tempAppliedKind = '' // 'low' | 'full' currently available (for field notices)
  let tempAppliedSeq = -1
  let tempRefreshInflight = null // shared ?refresh=1 pipeline promise (SWR + explicit)

  // --- live transit state (Addendum 13; lazy on layer enable, zoom-staged)
  let transitCitiesDoc = $state(null)
  let transitCitiesLoading = $state(false)
  let transitCitiesError = $state('')
  let transitCitiesSeq = 0
  let transitCitiesPromise = null
  let transitState = $state({}) // cityId -> staged/live state
  let transitCityId = $state(null) // focused active city
  let transitSel = $state(null) // { cityId, kind: 'stop' | 'vehicle' | 'alert', id }
  let transitHover = $state(null) // { kind, data, x, y }
  let transitRefreshing = $state(false)
  let transitRefreshError = $state('') // refresh timed out / failed (old data kept)
  let transitArrivals = $state(null) // { cityId, stopId, loading, preparing, error, data, at }
  let transitAlertDetail = $state(null) // { cityId, id, loading, preparing, error, data }
  const transitGenerations = new Map() // cityId -> last X-Data-Generation seen
  let transitModeFilter = $state('all') // 'all' | 'buses' | 'trains' | 'ferry'
  let transitPending = null // deep-link { city, stop, transit_alert, vehicle, route, started }
  const transitSeqs = new Map() // `${cityId}:${feed}` -> seq
  const transitRouteIndex = new Map() // cityId -> Map(routeId -> route)
  const transitRouteBboxes = new Map() // cityId -> Map(routeId -> bbox)
  const transitPathCache = new Map() // cityId -> { key, items: [{ route, path, bbox }] }
  const transitAlertDetailCache = new Map() // `${cityId}:${alertId}` -> full detail
  let transitLastViewKey = ''
  let transitTimer = null
  let transitStopSeq = 0
  let transitAlertDetailSeq = 0
  let transitRefreshSeq = 0

  // --- 2026 Census boundaries state (Addendum 27; lazy on layer enable,
  //     manifest + per-level borders/features cached for the session)
  let censusMeta = $state(null)
  let censusMetaLoading = $state(false)
  let censusMetaError = $state('')
  let censusMetaPromise = null
  let censusLevel = $state(initialLayerState.census_level || CENSUS_DEFAULT_LEVEL)
  let censusBordersLevel = $state(null)
  let censusBordersLoading = $state(false)
  let censusBordersError = $state('')
  let censusBordersSeq = 0
  let censusTileLayerActive = null // non-DB census border tile layer current name
  let censusFeatures = $state(null)
  let censusFeaturesLevel = $state(null)
  let censusFeaturesLoading = $state(false)
  let censusFeaturesError = $state('')
  const censusFeaturesCache = new Map() // level -> feature[]
  const censusFeaturesPromises = new Map() // level -> Promise<feature[]>
  let censusSel = $state(null) // { level, index, uid, feature }
  let censusDetail = $state(null) // { level, index, loading, error, feature, rings, bbox }
  const censusFeatureCache = new Map() // `${level}:${index}` -> { feature, rings, bbox }
  const censusFeaturePromises = new Map()
  let censusDetailSeq = 0
  let censusHover = $state(null) // { level, index, feature, x, y }
  let censusHoverDue = null // latest map coords waiting for the throttled pick
  let censusHoverTimer = null
  let censusHoverBusy = false
  let censusHoverSeq = 0
  let censusPending =
    initialLayerState.census && initialLayerState.layers.includes(CENSUS_ID)
      ? { level: initialLayerState.census_level || null, uid: initialLayerState.census }
      : null
  // Auto-switch to the deepest census level when a user zoom gesture reaches
  // max zoom (Addendum 29); re-armed only after zooming back below the top.
  let autoCensusArmed = true
  // Tiled census levels (DB, or DA when tiled): tile manifest fetched on level
  // selection; individual tile buffers only when viewport ≤ ~90 km.
  const CENSUS_TILE_MAX_VIEW_M = 90000
  const CENSUS_TILE_VIEW_LIMIT = 24
  const CENSUS_TILE_PARALLEL = 4
  const CENSUS_TILE_CACHE_MAX = 48
  const CENSUS_TILE_CACHE_BYTES_MAX = 40 * 1024 * 1024
  let censusTileCacheBytes = 0
  let censusTiled = $state(false)
  let censusTileManifest = $state(null)
  let censusTileManifestLoading = $state(false)
  let censusTileManifestError = $state('')
  let censusTileTooWide = $state(false)
  let censusTileWantedCount = $state(0)
  let censusTileLoadingCount = $state(0)
  let censusTileErrorCount = $state(0)
  let censusTileErrorText = $state('')
  const censusTileManifestCache = new Map() // level -> tile manifest doc
  const censusTileManifestPromises = new Map()
  const censusTileCache = new Map() // `${level}:${tileId}` -> ArrayBuffer (bounded LRU)
  const censusTileInflight = new Set() // keys currently fetching
  const censusTileUploaded = new Set() // keys uploaded to the WebGL map for the active level
  const censusTileState = new Map() // tileId -> { status: 'loading'|'error', error? } (active level)
  let censusTileWanted = new Set() // tileIds intersecting the current view (active level)
  let censusTileWantedKeys = new Set()
  let censusTileQueue = []
  const censusTileFetching = new Set() // key-qualified `${level}:${tileId}` currently fetching
  let censusTileTimer = null
  let censusTileLastRun = 0

  // --- system / data-source status (drives the MAP selector + DATA SOURCES)
  let statusDoc = $state(null)
  let statusLoading = $state(false)
  let statusError = $state('')

  // --- plain bookkeeping
  let ridingSeq = 0
  let weatherSeq = 0
  let pickSeq = 0
  let statusSeq = 0
  let pendingLink = null
  // What the view is fitted to: { kind: 'extent' | 'riding' | 'alert' | 'station', bbox }
  let target = null

  const hasElectionLayer = $derived(enabledLayers.some((id) => kindOfMap(id) === 'election'))
  const electionLayerId = $derived(enabledLayers.find((id) => kindOfMap(id) === 'election') ?? null)
  const activeEid = $derived(eidOfMap(electionLayerId))
  const hasWeatherLayer = $derived(enabledLayers.includes(WEATHER_ID))
  const hasTempLayer = $derived(enabledLayers.includes(TEMPERATURE_ID))
  const hasTransitLayer = $derived(enabledLayers.includes(TRANSIT_ID))
  const hasCensusLayer = $derived(enabledLayers.includes(CENSUS_ID))
  const newestLayer = $derived(enabledLayers.length ? enabledLayers[enabledLayers.length - 1] : null)
  const newestKind = $derived(newestLayer ? kindOfMap(newestLayer) : 'none')
  const layerModes = $derived({
    temperature: hasTempLayer,
    election: hasElectionLayer,
    weather: hasWeatherLayer
  })
  const meta = $derived(loadedEid && activeEid === loadedEid ? metas[loadedEid] ?? null : null)
  const ridingByEd = $derived(meta ? new Map(meta.ridings.map((r) => [r.ed, r])) : new Map())
  const summary = $derived(selectedEd != null ? ridingByEd.get(selectedEd) ?? null : null)
  // Desktop / tablet: the map fits the strip left uncovered by the open
  // panels. Phone: the drawers overlay the map, so the map uses the full
  // viewport (insets stay 0 and can never exceed the viewport width).
  const insets = $derived({
    left: leftOpen && !drawerLayout ? leftW : 0,
    right: rightOpen && !drawerLayout ? rightW : 0
  })
  const mapRotated = $derived(Math.min(mapRotationDeg, 360 - mapRotationDeg) > 0.4)
  // Lazy layers are "available" until a fetch actually fails (disabled n/a);
  // baseLoading marks in-flight fetches so toggles show a loading state.
  // Tiled layers are only available when the catalog advertises them.
  const baseAvailability = $derived({
    lakes: baseReady,
    rivers:
      tileCatalogReady &&
      !!tileCaps['base/rivers'] &&
      (riversReady || !riversFailed),
    roads:
      tileCatalogReady &&
      !!tileCaps['base/roads'] &&
      (roadsReady || !roadsFailed),
    labels:
      tileCatalogReady &&
      !!tileCaps['base/road-labels'] &&
      (labelsReady || !labelsFailed)
  })
  const baseLoading = $derived({
    lakes: landSolidLoading || (baseLayers.lakes === false && !landSolidReady && !landSolidFailed),
    rivers: riversLoading,
    roads: roadsLoading,
    labels: labelsLoading
  })
  // Effective (drawn) layers. With LAKES off but land/fill-solid still on its
  // way, the lakes-on base stays drawn until the solid mask arrives.
  const effectiveBaseLayers = $derived({
    lakes: baseReady && (baseLayers.lakes || !landSolidReady),
    rivers: baseLayers.rivers && riversReady,
    roads: baseLayers.roads && roadsReady,
    labels: baseLayers.labels && labelsReady && baseLayers.roads && roadsReady
  })
  const baseTileStatus = $derived.by(() => {
    const st = tileStatus
    if (!st?.ready) return null
    let loading = 0
    let failed = 0
    let loaded = 0
    let wanted = 0
    let error = ''
    const names = [
      'base/land-fill',
      'base/land-fill-solid',
      'base/coastline',
      'base/lake-shores',
      'base/province-borders',
      'base/rivers',
      'base/roads',
      'base/road-labels'
    ]
    for (const n of names) {
      const l = st.layers?.[n]
      if (!l) continue
      loading += l.loading || 0
      failed += l.failed || 0
      loaded += l.loaded || 0
      wanted += l.wanted || 0
      if (l.error && !error) error = l.error
    }
    return { loading, failed, loaded, wanted, error }
  })
  // Rings for the top overlay outlines (map space). The hovered-poll rings are
  // plain state (null when no poll is hovered) and are offset by hoverCenter.
  const ridingOutlineRings = $derived(
    hasElectionLayer && selectedEd != null ? (detail?.rings ?? null) : null
  )
  const alertOutlineRings = $derived(
    hasWeatherLayer && alertId != null && alertDetail && alertDetail.id === alertId
      ? (alertDetail.data?.rings ?? null)
      : null
  )
  const tempSelectedStation = $derived(
    hasTempLayer && tempSelectedId != null && Array.isArray(tempStations)
      ? (tempStations.find((s) => s.id === tempSelectedId) ?? null)
      : null
  )
  const transitCities = $derived(transitCitiesDoc?.cities ?? [])
  const transitPanelCity = $derived.by(() => {
    if (!hasTransitLayer) return null
    const cities = transitCitiesDoc?.cities ?? []
    if (transitCityId) {
      const st = transitState[transitCityId]
      if (st?.active) return cities.find((c) => c.id === transitCityId) ?? null
    }
    for (const c of cities) if (transitState[c.id]?.active) return c
    return null
  })
  const transitPanelState = $derived(
    transitPanelCity ? (transitState[transitPanelCity.id] ?? null) : null
  )

  // The MAP toggle list is generated from /api/status `sources.filter(s => s.map)`
  // in backend order (base-map is never a layer); labels come from s.label and
  // sublines from the loaded meta / alerts / temperature docs (falling back to
  // s.detail until they arrive). Options carry `group` (source.group or a
  // sensible fallback) for the grouped toggle lists.
  function fallbackGroup(kind) {
    if (kind === 'election') return 'POLITICAL'
    if (kind === 'weather' || kind === 'temperature') return 'WEATHER'
    if (kind === 'transit') return 'TRANSIT'
    if (kind === 'census') return 'CENSUS'
    return 'OTHER'
  }
  const mapOptions = $derived.by(() => {
    const sources = statusDoc?.sources ?? []
    return sources
      .filter((s) => s && s.map && s.kind !== 'basemap' && s.id !== BASE_MAP_ID)
      .map((s) => {
        const kind = s.kind ?? kindOfMap(s.id)
        let sub = ''
        if (kind === 'election') {
          const eid = String(s.eid ?? eidOfMap(s.id) ?? '')
          const m = metas[eid]
          if (m) {
            sub = `${s.provider ?? 'Elections Canada'} · ${formatNumber(
              m.totals?.ridings ?? m.ridings?.length ?? 0
            )} ridings`
          } else if (s.detail) {
            sub = s.detail
          } else {
            sub = `${s.provider ?? 'Elections Canada'} · loading ridings…`
          }
        } else if (kind === 'weather') {
          if (alertsDoc) {
            sub = `Environment Canada · ${formatNumber(
              alertsDoc.total ?? alertsDoc.alerts?.length ?? 0
            )} active alerts`
          } else if (s.detail) {
            sub = `Environment Canada · ${s.detail}`
          } else if (weatherLoading || weatherRefreshing) {
            sub = 'Environment Canada · loading alerts…'
          } else if (weatherError) {
            sub = 'Environment Canada · alerts unavailable'
          } else {
            sub = 'Environment Canada · weather alerts'
          }
        } else if (kind === 'temperature') {
          if (tempDoc) {
            sub = `Environment Canada · ${formatNumber(
              tempDoc.count ?? tempDoc.stations?.length ?? 0
            )} station temperatures`
          } else if (s.detail) {
            sub = `Environment Canada · ${s.detail}`
          } else if (tempLoading || tempRefreshing) {
            sub = 'Environment Canada · loading temperatures…'
          } else if (tempError) {
            sub = 'Environment Canada · temperatures unavailable'
          } else {
            sub = 'Environment Canada · current temperatures'
          }
        } else if (kind === 'transit') {
          if (transitCitiesDoc) {
            const n = transitCitiesDoc.count ?? transitCitiesDoc.cities?.length ?? 0
            const names = (transitCitiesDoc.cities ?? []).map((c) => c.name).join(', ')
            sub = `Live GTFS-RT · ${formatNumber(n)} ${n === 1 ? 'city' : 'cities'}${names ? ' · ' + names : ''}`
          } else if (transitCitiesLoading) {
            sub = 'Live GTFS-RT · loading cities…'
          } else if (transitCitiesError) {
            sub = 'Live GTFS-RT · unavailable'
          } else if (s.detail) {
            sub = `Live GTFS-RT · ${s.detail}`
          } else {
            sub = 'Live GTFS-RT · live transit'
          }
        } else if (kind === 'census') {
          if (censusMeta) {
            const n = Array.isArray(censusMeta.levels) ? censusMeta.levels.length : 0
            sub = `Statistics Canada · ${formatNumber(n)} boundary levels`
          } else if (s.detail) {
            sub = `Statistics Canada · ${s.detail}`
          } else if (censusMetaLoading) {
            sub = 'Statistics Canada · loading boundaries…'
          } else if (censusMetaError) {
            sub = 'Statistics Canada · boundaries unavailable'
          } else {
            sub = 'Statistics Canada · 2026 Census boundary files'
          }
        } else if (kind === 'basemap') {
          sub = 'Natural Resources Canada · Atlas 1:1M — no dataset'
        } else {
          sub = s.detail ? `${s.provider ?? ''} · ${s.detail}` : (s.provider ?? '')
        }
        const group = String(s.group || fallbackGroup(kind)).trim() || fallbackGroup(kind)
        return { id: s.id, title: s.label || s.name || s.id, sub, kind, group }
      })
  })

  // Grouped toggle lists in order of first appearance of each group.
  const mapGroups = $derived.by(() => {
    const groups = []
    for (const opt of mapOptions) {
      let g = groups.find((x) => x.name === opt.group)
      if (!g) {
        g = { name: opt.group, options: [] }
        groups.push(g)
      }
      g.options.push(opt)
    }
    return groups
  })
  const layerCapabilities = $derived({
    election: hasElectionLayer,
    weather: hasWeatherLayer,
    temperature: hasTempLayer,
    transit: hasTransitLayer,
    census: hasCensusLayer
  })

  const banner = $derived.by(() => {
    if (mapError) return { kind: 'error', text: mapError, retry: null }
    if (bootError) return { kind: 'error', text: `could not load the map — ${bootError}`, retry: 'boot' }
    if (electionError) {
      return {
        kind: 'error',
        text: `could not load the ${activeEid ?? ''} election — ${electionError}`,
        retry: 'election'
      }
    }
    if (notice) return { kind: 'error', text: notice, retry: null }
    if (booting) return { kind: 'loading', text: 'loading national map…', retry: null }
    if (hasElectionLayer && electionLoading) {
      return { kind: 'loading', text: `loading ${activeEid ?? ''} election map…`, retry: null }
    }
    return null
  })

  const leftTabLabel = $derived(
    newestKind === 'weather'
      ? 'WEATHER ▸'
      : newestKind === 'temperature'
        ? 'TEMP ▸'
        : newestKind === 'transit'
          ? 'TRANSIT ▸'
          : newestKind === 'census'
            ? 'CENSUS ▸'
            : newestKind === 'election'
              ? 'ELECTION ▸'
              : 'MAP ▸'
  )
  const leftPanelLabel = $derived(
    newestKind === 'weather'
      ? 'Open weather panel'
      : newestKind === 'temperature'
        ? 'Open temperature panel'
        : newestKind === 'transit'
          ? 'Open transit panel'
          : newestKind === 'census'
            ? 'Open census panel'
            : newestKind === 'election'
              ? 'Open election panel'
              : 'Open map panel'
  )
  const mapAriaLabel = $derived.by(() => {
    const parts = []
    if (hasElectionLayer) parts.push(`${activeEid} federal election results by riding`)
    if (hasTempLayer) parts.push('current station temperatures')
    if (hasWeatherLayer) parts.push('Environment Canada weather alerts')
    if (hasTransitLayer) parts.push('live transit vehicles, stops and service alerts')
    if (hasCensusLayer) parts.push('Statistics Canada 2026 Census boundary lines')
    return parts.length
      ? `Map of Canada: ${parts.join(' + ')} over the NRCan Atlas of Canada 1:1M land base map`
      : 'Map of Canada: NRCan Atlas of Canada 1:1M land base map, no dataset layer'
  })
  const BASE_MAP_URL = 'https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520'
  const baseSourceUrl = $derived(BASE_MAP_URL)
  const pageTitle = $derived(
    isCreditsPage ? 'Credits & Sources — Situation Monitor Canada' : 'Situation Monitor Canada'
  )

  function errorText(err) {
    return err?.message ? String(err.message) : String(err)
  }

  // Addenda 18-20: non-blocking refreshes (poll normal GETs until a new
  // X-Data-Generation lands) and cold-cache loading retries.
  const LOADING_RETRY_TIMEOUT_MS = 55000
  const LOADING_RETRY_INTERVAL_MS = 1000
  const REFRESH_TIMEOUT_MS = 30000
  const REFRESH_POLL_MS = 600
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  function cancelError() {
    const e = new Error('cancelled')
    e.cancelled = true
    return e
  }
  function isLoadingApiError(err) {
    return !!err && (err.loading === true || err.body?.loading === true || err.body?.loading === 'true')
  }
  /** Retry `fetcher` every ~1 s while the backend is preparing a cold cache.
   *  `retry503` also treats plain 503s (weather/temperature cache unavailable)
   *  as loading; transit only retries 503s that carry loading:true. */
  async function withLoadingRetry(
    fetcher,
    {
      retry503 = false,
      timeout = LOADING_RETRY_TIMEOUT_MS,
      interval = LOADING_RETRY_INTERVAL_MS,
      cancelled = () => false,
      onPreparing = () => {}
    } = {}
  ) {
    const start = Date.now()
    let preparing = false
    for (;;) {
      if (cancelled()) throw cancelError()
      try {
        const res = await fetcher()
        if (cancelled()) throw cancelError()
        if (preparing) onPreparing(false)
        return res
      } catch (err) {
        if (err?.cancelled) throw err
        const retryable = isLoadingApiError(err) || (retry503 && err?.status === 503)
        if (!retryable || Date.now() - start >= timeout) {
          if (preparing) onPreparing(false)
          throw err
        }
        if (!preparing) {
          preparing = true
          onPreparing(true)
        }
        await sleepMs(interval)
      }
    }
  }

  function setNotice(text) {
    notice = text
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      notice = ''
      noticeTimer = null
    }, 6000)
  }

  // --------------------------------------------------- tiled data plane

  function ensureLandMask() {
    if (!landMask) landMask = new LandMaskRenderer()
    return landMask
  }

  let tileTargetObj = null
  function tileTargetAdapter() {
    if (tileTargetObj) return tileTargetObj
    tileTargetObj = {
      setTileBuffer(group, key, buf, kind, mode) {
        if (!map) throw new Error('map is not ready')
        map.setTileBuffer(group, key, buf, kind, mode)
        if (group === 'landFill' || group === 'landSolid') {
          try {
            ensureLandMask().setTileBuffer(group === 'landFill' ? 'fill' : 'solid', key, buf)
          } catch {
            // outline clipping mask is optional
          }
        }
      },
      removeTileBuffer(group, key) {
        map?.removeTileBuffer(group, key)
        if (group === 'landFill' || group === 'landSolid') {
          try {
            landMask?.removeTileBuffer(group === 'landFill' ? 'fill' : 'solid', key)
          } catch {
            // ignore
          }
        }
      },
      clearTileBuffers(group) {
        map?.clearTileBuffers(group)
        if (group === 'landFill' || group === 'landSolid') {
          try {
            landMask?.clearTileBuffers(group === 'landFill' ? 'fill' : 'solid')
          } catch {
            // ignore
          }
        }
      }
    }
    return tileTargetObj
  }

  function handleTileCatalog(cat) {
    tileCatalogReady = true
    tileCatalogError = ''
    const caps = {}
    for (const name of Object.keys(cat?.layers ?? {})) caps[name] = true
    tileCaps = caps
  }

  function handleTileStatus(st) {
    tileStatus = st
    if (st?.catalogError) tileCatalogError = st.catalogError
    if (st?.ready) tileCatalogReady = true
    // Mirror the active non-DB census tile layer status into the census
    // panel's loading/error fields (DB tiled levels keep their own flow).
    if (hasCensusLayer && !censusTiled && censusTileLayerActive) {
      const ls = st?.layers?.[censusTileLayerActive]
      if (ls) {
        if (ls.missing) {
          censusBordersLoading = false
          censusBordersError = ls.error || 'tile layer unavailable'
        } else {
          censusBordersLoading = ls.loading > 0
          if (ls.failed > 0) {
            censusBordersError =
              ls.error || `${ls.failed} ${ls.failed === 1 ? 'tile' : 'tiles'} failed`
          } else if (ls.loading === 0 && ls.settled) {
            censusBordersError = ''
            censusBordersLevel = censusLevel
          }
        }
      }
    }
  }

  function handleTileLabels(layerName, labels) {
    if (layerName !== 'base/road-labels') return
    const raw = Array.isArray(labels) ? labels : []
    const seen = new Set()
    const next = []
    for (const l of raw) {
      if (!l || typeof l.text !== 'string' || !l.text.trim()) continue
      const x = Number(l.x)
      const y = Number(l.y)
      const angle = Number(l.angle)
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(angle)) continue
      const text = l.text.trim().toUpperCase()
      const length = Number(l.length) || 0
      const dedupe = `${text}|${x.toFixed(1)}|${y.toFixed(1)}|${angle.toFixed(2)}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      next.push({ text, x, y, angle, length })
    }
    next.sort((a, b) => b.length - a.length)
    roadLabels = next
    labelWidths.clear()
    drawOverlay()
  }

  function ensureTileManager() {
    if (tileMan) return tileMan
    tileMan = new TileManager({
      getTarget: () => (map && mapUp ? tileTargetAdapter() : null),
      onLabels: handleTileLabels,
      onStatus: handleTileStatus,
      onCatalog: handleTileCatalog
    })
    return tileMan
  }

  async function ensureTileCatalog({ force = false } = {}) {
    const man = ensureTileManager()
    try {
      const cat = await man.ensureCatalog({ force })
      tileCatalogReady = true
      tileCatalogError = ''
      return cat
    } catch (err) {
      tileCatalogError = errorText(err)
      throw err
    }
  }

  function setTileActive(name, active) {
    const spec = tileLayerSpec(name)
    if (!spec) return false
    ensureTileManager().setLayerActive(name, active, spec)
    return true
  }

  function syncTilesNow() {
    if (!tileMan || !map || !mapUp) return
    const W = map.W
    const H = map.H
    const view = map.view
    if (!(W > 0) || !(H > 0) || !(view?.scale > 0)) return
    tileMan.sync(view, W, H)
  }

  function scheduleTiles() {
    if (!tileMan || !mapUp || !map) return
    if (tileSyncTimer) return
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const delay = Math.max(0, 110 - (now - tileSyncLastRun))
    tileSyncTimer = setTimeout(() => {
      tileSyncTimer = null
      tileSyncLastRun = typeof performance !== 'undefined' ? performance.now() : Date.now()
      syncTilesNow()
    }, delay)
  }

  function deactivateTileLayer(name) {
    const spec = tileLayerSpec(name)
    if (tileMan && spec) tileMan.setLayerActive(name, false, spec)
    if (name === 'base/road-labels') {
      labelsPromise = null
      labelsLoading = false
      labelsReady = false
      labelsFailed = false
      roadLabels = []
      labelWidths.clear()
      drawOverlay()
    } else if (name === 'base/rivers') {
      riversPromise = null
      riversReady = false
    } else if (name === 'base/roads') {
      roadsPromise = null
      roadsReady = false
    } else if (name === 'base/land-fill-solid') {
      landSolidPromise = null
      landSolidReady = false
    }
  }

  function retryBaseTiles() {
    if (!tileMan) return
    for (const name of [
      'base/land-fill',
      'base/land-fill-solid',
      'base/coastline',
      'base/lake-shores',
      'base/province-borders',
      'base/rivers',
      'base/roads',
      'base/road-labels'
    ]) {
      if (tileMan.isLayerActive(name)) tileMan.retryLayer(name)
    }
    syncTilesNow()
    drawOverlay()
  }

  // -------------------------------------------------------------- base prefs

  function readBasePrefs() {
    const defaults = { lakes: true, rivers: false, roads: false, labels: true }
    try {
      const raw = localStorage.getItem('smc.baseLayers')
      if (!raw) return defaults
      const parsed = JSON.parse(raw)
      return {
        lakes: typeof parsed?.lakes === 'boolean' ? parsed.lakes : true,
        rivers: typeof parsed?.rivers === 'boolean' ? parsed.rivers : false,
        roads: typeof parsed?.roads === 'boolean' ? parsed.roads : false,
        // ROAD LABELS default ON (also for prefs stored before labels existed)
        labels: typeof parsed?.labels === 'boolean' ? parsed.labels : true
      }
    } catch {
      return defaults
    }
  }

  function persistBasePrefs() {
    try {
      localStorage.setItem('smc.baseLayers', JSON.stringify(baseLayers))
    } catch {
      // storage may be unavailable (private mode); toggles still work
    }
  }

  function applyBaseLayers() {
    map?.setBaseLayers({
      lakes: effectiveBaseLayers.lakes,
      rivers: effectiveBaseLayers.rivers,
      roads: effectiveBaseLayers.roads
    })
    drawOverlay()
  }

  // ---- lazy base tile layers (first use / persisted ON after first paint) ----
  // At boot only land-fill + coastline/lake-shores/province-borders are
  // active; land-fill-solid, rivers, roads and road labels stay inactive
  // until toggled on (or a persisted preference schedules them after the
  // first paint). Road labels only load while ROADS and ROAD LABELS are both on.

  /** base/land-fill-solid — needed the first time LAKES is switched off. */
  function ensureLandSolid() {
    if (landSolidPromise) return landSolidPromise
    if (landSolidReady && tileMan?.isLayerActive('base/land-fill-solid')) {
      return Promise.resolve(true)
    }
    landSolidLoading = true
    landSolidFailed = false
    landSolidPromise = (async () => {
      try {
        await ensureTileCatalog()
        if (!mapUp || !map) throw new Error('map not ready')
        setTileActive('base/land-fill-solid', true)
        syncTilesNow()
        const res = await tileMan.waitForLayer('base/land-fill-solid')
        if (!mapUp || !map) return false
        if (!res.ok) throw new Error(res.error || 'solid land tiles unavailable')
        landSolidReady = true
        landSolidFailed = false
        applyBaseLayers()
        return true
      } catch {
        landSolidFailed = true
        // Keep the lakes-on base drawn and revert the preference.
        if (baseLayers.lakes === false) {
          baseLayers = { ...baseLayers, lakes: true }
          persistBasePrefs()
        }
        applyBaseLayers()
        return false
      } finally {
        landSolidLoading = false
        landSolidPromise = null
      }
    })()
    return landSolidPromise
  }

  /** Major rivers tile layer (lazy; loaded on first RIVERS-on). */
  function ensureRivers() {
    if (riversPromise) return riversPromise
    if (riversReady && tileMan?.isLayerActive('base/rivers')) return Promise.resolve(true)
    riversLoading = true
    riversFailed = false
    riversPromise = (async () => {
      try {
        await ensureTileCatalog()
        if (!mapUp || !map) throw new Error('map not ready')
        setTileActive('base/rivers', true)
        syncTilesNow()
        const res = await tileMan.waitForLayer('base/rivers')
        if (!res.ok) throw new Error(res.error || 'river tiles unavailable')
        riversReady = true
        riversFailed = false
        applyBaseLayers()
        return true
      } catch {
        riversFailed = true
        riversReady = false
        applyBaseLayers()
        return false
      } finally {
        riversLoading = false
        riversPromise = null
      }
    })()
    return riversPromise
  }

  /** 2026 RNF road-label tile layer (lazy; only while ROADS + LABELS on). */
  function ensureRoadLabels() {
    if (labelsPromise) return labelsPromise
    if (labelsReady && tileMan?.isLayerActive('base/road-labels')) {
      return Promise.resolve(true)
    }
    labelsLoading = true
    labelsFailed = false
    labelsPromise = (async () => {
      try {
        await ensureTileCatalog()
        if (!mapUp || !map) throw new Error('map not ready')
        if (!baseLayers.roads || !baseLayers.labels) throw new Error('labels inactive')
        if (!tileMan.hasCatalogLayer('base/road-labels')) {
          throw new Error('road labels tile layer unavailable')
        }
        setTileActive('base/road-labels', true)
        syncTilesNow()
        const res = await tileMan.waitForLayer('base/road-labels')
        if (
          !baseLayers.roads ||
          !baseLayers.labels ||
          !tileMan.isLayerActive('base/road-labels')
        ) {
          return false
        }
        if (!res.ok) throw new Error(res.error || 'road label tiles unavailable')
        labelsReady = true
        labelsFailed = false
        labelsLoading = false
        drawOverlay()
        return true
      } catch {
        const stillOn =
          baseLayers.roads && baseLayers.labels && tileMan?.isLayerActive('base/road-labels')
        labelsReady = false
        labelsFailed = !!stillOn
        labelsLoading = false
        if (!stillOn) {
          roadLabels = []
          labelWidths.clear()
        }
        drawOverlay()
        return false
      } finally {
        labelsPromise = null
      }
    })()
    return labelsPromise
  }

  /** 2026 RNF streets & highways tile layer (lazy; loaded on first ROADS-on,
   *  together with the road-label tiles when ROAD LABELS is on). */
  function ensureRoads() {
    if (roadsPromise) return roadsPromise
    if (roadsReady && tileMan?.isLayerActive('base/roads')) return Promise.resolve(true)
    roadsLoading = true
    roadsFailed = false
    const labelsP = baseLayers.labels ? ensureRoadLabels() : null
    if (labelsP) labelsP.catch(() => {})
    roadsPromise = (async () => {
      try {
        await ensureTileCatalog()
        if (!mapUp || !map) throw new Error('map not ready')
        setTileActive('base/roads', true)
        syncTilesNow()
        const res = await tileMan.waitForLayer('base/roads')
        if (!res.ok) throw new Error(res.error || 'road tiles unavailable')
        roadsReady = true
        roadsFailed = false
        applyBaseLayers()
        return true
      } catch {
        roadsFailed = true
        roadsReady = false
        applyBaseLayers()
        return false
      } finally {
        roadsLoading = false
        roadsPromise = null
      }
    })()
    return roadsPromise
  }

  /** Called after the first map paint: fetch layers whose toggles were
   *  persisted ON in localStorage (never part of the critical boot). */
  function scheduleDeferredPrefetches() {
    if (deferredStarted) return
    deferredStarted = true
    if (baseLayers.lakes === false) ensureLandSolid()
    if (baseLayers.rivers) ensureRivers()
    if (baseLayers.roads) ensureRoads()
  }

  /** Toggle LAKES / RIVERS / ROADS / ROAD LABELS. Persists the preference and
   *  marks the map dirty (no refit). Lazy tile layers start fetching on first
   *  use and show a loading state on the toggle; inactive layers are
   *  deactivated so they stop requesting tiles; unavailable layers ignore
   *  clicks. */
  function toggleBaseLayer(name) {
    if (name !== 'lakes' && name !== 'rivers' && name !== 'roads' && name !== 'labels') return
    if (baseLoading[name]) return
    if (name === 'lakes') {
      if (baseLayers.lakes) {
        // Turning lakes off needs the solid land mask (land/fill-solid).
        baseLayers = { ...baseLayers, lakes: false }
        persistBasePrefs()
        if (!landSolidReady) ensureLandSolid()
        applyBaseLayers()
      } else {
        baseLayers = { ...baseLayers, lakes: true }
        persistBasePrefs()
        deactivateTileLayer('base/land-fill-solid')
        applyBaseLayers()
      }
      return
    }
    if (baseAvailability[name] !== true) return
    const next = !baseLayers[name]
    baseLayers = { ...baseLayers, [name]: next }
    persistBasePrefs()
    if (name === 'rivers') {
      if (next) ensureRivers()
      else deactivateTileLayer('base/rivers')
    } else if (name === 'roads') {
      if (next) ensureRoads()
      else {
        deactivateTileLayer('base/roads')
        deactivateTileLayer('base/road-labels')
      }
    } else if (name === 'labels') {
      if (next) ensureRoadLabels()
      else deactivateTileLayer('base/road-labels')
    }
    applyBaseLayers()
  }

  // ------------------------------------------------------ top 2D overlay
  // One canvas paints both overlay layers, in this order:
  //   1. highway labels (when ROADS + ROAD LABELS are on)
  //   2. highlight outlines — selected riding, hovered poll, selected alert —
  //      so every outline sits on top of everything else on the map (party
  //      fills, rivers, roads, coastline, weather, even the label text).
  // Repainted synchronously from the WebGL render pass (map onRender) and on
  // toggle / selection / hover changes — there is no animation loop.

  const OUTLINE_INK = '#1b211d'
  const OUTLINE_HALO = 'rgba(244, 243, 238, 0.92)' // --bg
  const OUTLINE_STYLE = {
    riding: { ink: 2.4, halo: 4.6 },
    poll: { ink: 2.0, halo: 4.0 },
    alert: { ink: 2.5, halo: 5.0 },
    station: { ink: 2.4, halo: 4.6 },
    transit: { ink: 2.4, halo: 4.8 },
    census: { ink: 2.6, halo: 5.2 }
  }

  function clearOverlay() {
    const canvas = labelCanvasEl
    if (!canvas) return
    if (!labelCtx) labelCtx = canvas.getContext('2d', { willReadFrequently: true })
    if (!labelCtx) return
    labelCtx.setTransform(1, 0, 0, 1, 0, 0)
    labelCtx.clearRect(0, 0, canvas.width, canvas.height)
    canvas.dataset.placed = '0'
    canvas.dataset.outlines = ''
  }

  /** Repaint the whole top overlay (labels, then outlines) for the map's
   *  current view and selection / hover state. */
  function drawOverlay() {
    const canvas = labelCanvasEl
    if (!canvas) return
    if (!labelCtx) labelCtx = canvas.getContext('2d', { willReadFrequently: true })
    const ctx = labelCtx
    if (!ctx) return

    const W = map?.W ?? 0
    const H = map?.H ?? 0
    const dpr = map?.dpr ?? 1
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W
      canvas.height = H
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    canvas.dataset.placed = '0'
    canvas.dataset.outlines = ''
    if (!map || !mapUp || !baseReady || W < 2 || H < 2) return

    const view = map.view
    if (labelsReady && effectiveBaseLayers.labels && roadLabels.length) {
      paintRoadLabels(ctx, canvas, W, H, dpr, view)
    }
    if (hasTempLayer) {
      paintStations(ctx, W, H, dpr, view)
    }
    if (hasTransitLayer) {
      paintTransit(ctx, W, H, dpr, view)
    }
    paintOutlines(ctx, canvas, W, H, dpr, view)
  }

  /** Transit overlay: route lines + stops (street zoom only), vehicles
   *  (oriented triangles; estimated subway trains as hollow diamonds), alert
   *  markers, and the selected alert's highlighted routes/stops. Drawn above
   *  road labels and the other data layers; selection rings are stroked
   *  topmost in paintOutlines. */
  function paintTransit(ctx, W, H, dpr, view) {
    if (!hasTransitLayer || !transitCitiesDoc) return
    const { cx, cy, scale } = view
    if (!(scale > 0)) return
    const rot = Number.isFinite(view.rotation) ? view.rotation : 0
    const rc = Math.cos(rot)
    const rs = Math.sin(rot)
    const sxOf = (x, y) => W * 0.5 + ((x - cx) * rc + (y - cy) * rs) * scale
    const syOf = (x, y) => H * 0.5 + ((x - cx) * rs - (y - cy) * rc) * scale
    const inView = (x, y, pad) => x >= -pad && x <= W + pad && y >= -pad && y <= H + pad
    const activeCities = (transitCitiesDoc.cities || []).filter(
      (c) => transitState[c.id]?.active
    )
    if (!activeCities.length) return
    ctx.save()
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'

    // All loaded route lines (mode hierarchy: buses thin underneath,
    // streetcar/rail thicker on top; GTFS colours with mode fallback).
    // Paths are cached as Path2D in MAP SPACE (per city + filter), then
    // stroked under the current view transform, so they stay glued to the
    // ground and scale with the map on every pan/zoom (no stale screen-space
    // cache). Routes remain visible while the city is active once loaded.
    const fitScale = map?.fitScale || 1e-9
    const zoomK = Math.max(0.85, Math.min(1.4, Math.sqrt(scale / fitScale / 15)))
    const cacheKeyBase = String(transitModeFilter)
    for (const city of activeCities) {
      const st = transitState[city.id]
      if (!st?.active || !st.routes?.routes) continue
      let cached = transitPathCache.get(city.id)
      if (!cached || cached.key !== cacheKeyBase || cached.routesRef !== st.routes) {
        const items = []
        const hasPath2D = typeof Path2D !== 'undefined'
        for (const r of st.routes.routes) {
          if (!modeMatchesFilter(r.mode, transitModeFilter)) continue
          if (!Array.isArray(r.polylines) || !r.polylines.length) continue
          if (hasPath2D) {
            const path = new Path2D()
            let any = false
            for (const line of r.polylines) {
              if (!Array.isArray(line) || line.length < 2) continue
              let started = false
              for (let i = 0; i < line.length; i++) {
                const pt = line[i]
                if (!Array.isArray(pt)) continue
                const x = Number(pt[0])
                const y = Number(pt[1])
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue
                if (!started) {
                  path.moveTo(x, y)
                  started = true
                  any = true
                } else {
                  path.lineTo(x, y)
                }
              }
            }
            if (any) items.push({ route: r, path })
          } else {
            items.push({ route: r })
          }
        }
        cached = { key: cacheKeyBase, routesRef: st.routes, items }
        transitPathCache.set(city.id, cached)
      }
    }
    const routePasses = [
      {
        alpha: 0.68,
        width: 1.45,
        match: (m) => m !== 'subway' && m !== 'rail' && m !== 'streetcar' && m !== 'ferry'
      },
      { alpha: 0.85, width: 2.4, match: (m) => m === 'streetcar' },
      {
        alpha: 0.9,
        width: 2.8,
        match: (m) => m === 'subway' || m === 'rail' || m === 'ferry'
      }
    ]
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    for (const pass of routePasses) {
      ctx.save()
      ctx.globalAlpha = pass.alpha
      ctx.transform(
        scale * rc,
        scale * rs,
        scale * rs,
        -scale * rc,
        W * 0.5 - scale * (cx * rc + cy * rs),
        H * 0.5 - scale * (cx * rs - cy * rc)
      )
      ctx.lineWidth = (pass.width * zoomK * dpr) / scale
      for (const city of activeCities) {
        const st = transitState[city.id]
        if (!st?.active || !st.routes?.routes) continue
        const cached = transitPathCache.get(city.id)
        if (!cached) continue
        for (const item of cached.items) {
          const m = String(item.route.mode || '').toLowerCase()
          if (!pass.match(m)) continue
          ctx.strokeStyle = routeColour(item.route)
          if (item.path) {
            ctx.stroke(item.path)
          } else if (Array.isArray(item.route.polylines)) {
            ctx.beginPath()
            for (const line of item.route.polylines) {
              if (!Array.isArray(line) || line.length < 2) continue
              let started = false
              for (const pt of line) {
                if (!Array.isArray(pt)) continue
                const x = Number(pt[0])
                const y = Number(pt[1])
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue
                if (!started) {
                  ctx.moveTo(x, y)
                  started = true
                } else {
                  ctx.lineTo(x, y)
                }
              }
            }
            ctx.stroke()
          }
        }
      }
      ctx.restore()
    }
    ctx.globalAlpha = 1

    // Stops (street zoom only).
    for (const city of activeCities) {
      const st = transitState[city.id]
      if (!st?.street || !st.stops?.stops) continue
      const stops = st.stops.stops
      // Shrink stop dots a little when the street band is zoomed far out so
      // thousands of stops stay readable instead of forming a solid blob;
      // gently enlarge them at very deep zoom (Addendum 21, < ~6 km viewport).
      const vwWorld = W / scale
      const stopScale =
        vwWorld > 36000
          ? Math.max(0.62, 36000 / vwWorld)
          : vwWorld < 6000
            ? Math.min(1.35, 6000 / Math.max(vwWorld, 1))
            : 1
      const r = 2.1 * dpr * stopScale
      const halo = 0.8 * dpr * stopScale
      for (let i = 0; i < stops.length; i++) {
        const s = stops[i]
        if (!Number.isFinite(s?.x) || !Number.isFinite(s?.y)) continue
        const x = sxOf(s.x, s.y)
        const y = syOf(s.x, s.y)
        if (!inView(x, y, 5 * dpr)) continue
        ctx.fillStyle = 'rgba(244, 243, 238, 0.85)'
        ctx.fillRect(x - r - halo, y - r - halo, (r + halo) * 2, (r + halo) * 2)
        ctx.fillStyle = '#33413a'
        ctx.fillRect(x - r, y - r, r * 2, r * 2)
      }
    }

    // Vehicles (drawn at both metro and street zoom).
    const vr = 4.0 * dpr
    for (const city of activeCities) {
      const st = transitState[city.id]
      const vs = st?.vehicles?.vehicles
      if (!vs) continue
      const routeMap = transitRouteIndex.get(city.id)
      for (const v of vs) {
        if (!modeMatchesFilter(v?.mode, transitModeFilter)) continue
        if (!Number.isFinite(v?.x) || !Number.isFinite(v?.y)) continue
        const x = sxOf(v.x, v.y)
        const y = syOf(v.x, v.y)
        if (!inView(x, y, 20 * dpr)) continue
        const route = v.route_id != null ? routeMap?.get(String(v.route_id)) : null
        const col = sanitizeColour(route?.colour) || modeColour(v.mode)
        if (v.estimated) {
          // Estimated subway train: hollow diamond (distinct from triangles).
          ctx.save()
          ctx.translate(x, y)
          ctx.rotate(Math.PI / 4)
          ctx.fillStyle = 'rgba(244, 243, 238, 0.94)'
          ctx.fillRect(-vr - 1.6 * dpr, -vr - 1.6 * dpr, (vr + 1.6 * dpr) * 2, (vr + 1.6 * dpr) * 2)
          ctx.fillStyle = col
          ctx.fillRect(-vr, -vr, vr * 2, vr * 2)
          ctx.lineWidth = 0.9 * dpr
          ctx.strokeStyle = 'rgba(27, 33, 29, 0.8)'
          ctx.strokeRect(-vr, -vr, vr * 2, vr * 2)
          ctx.fillStyle = 'rgba(244, 243, 238, 0.96)'
          ctx.fillRect(-vr * 0.4, -vr * 0.4, vr * 0.8, vr * 0.8)
          ctx.restore()
        } else {
          const br = Number.isFinite(v.bearing) ? (v.bearing * Math.PI) / 180 : 0
          ctx.save()
          ctx.translate(x, y)
          // Bearing is clockwise from north; canvas +x points east, so map
          // north (0) is -π/2, plus the map's own view rotation.
          ctx.rotate(br + rot - Math.PI / 2)
          ctx.beginPath()
          ctx.moveTo(vr * 1.25, 0)
          ctx.lineTo(-vr * 0.85, vr * 0.8)
          ctx.lineTo(-vr * 0.85, -vr * 0.8)
          ctx.closePath()
          ctx.lineWidth = 3.0 * dpr
          ctx.strokeStyle = 'rgba(244, 243, 238, 0.92)'
          ctx.stroke()
          ctx.fillStyle = col
          ctx.fill()
          ctx.lineWidth = 0.8 * dpr
          ctx.strokeStyle = 'rgba(27, 33, 29, 0.75)'
          ctx.stroke()
          ctx.restore()
        }
      }
    }

    // Alert markers.
    for (const city of activeCities) {
      const st = transitState[city.id]
      const alerts = st?.alerts?.alerts
      if (!alerts) continue
      for (const a of alerts) {
        for (const m of a.markers || []) {
          if (!Array.isArray(m) || !Number.isFinite(m[0]) || !Number.isFinite(m[1])) continue
          const x = sxOf(m[0], m[1])
          const y = syOf(m[0], m[1])
          if (!inView(x, y, 14 * dpr)) continue
          drawTransitAlertMarker(ctx, x, y, dpr)
        }
      }
    }

    // Selected alert highlight: affected routes + stops above everything in
    // the transit overlay (still under the topmost selection rings).
    if (
      transitSel?.kind === 'alert' &&
      transitAlertDetail?.data &&
      transitAlertDetail.id === transitSel.id &&
      transitAlertDetail.cityId === transitSel.cityId
    ) {
      const det = transitAlertDetail.data
      const routes = Array.isArray(det.routes) ? det.routes : []
      const haloW = 6.0 * dpr
      const innerW = 2.8 * dpr
      const hi = '#c2410c'
      for (let pass = 0; pass < 2; pass++) {
        ctx.lineWidth = pass === 0 ? haloW : innerW
        ctx.strokeStyle = pass === 0 ? 'rgba(244, 243, 238, 0.9)' : hi
        ctx.globalAlpha = pass === 0 ? 1 : 0.95
        ctx.beginPath()
        for (const r of routes) {
          const lines = r.polylines
          if (!Array.isArray(lines)) continue
          for (const line of lines) {
            if (!Array.isArray(line) || line.length < 2) continue
            let started = false
            for (const pt of line) {
              if (!Array.isArray(pt)) continue
              const x = sxOf(pt[0], pt[1])
              const y = syOf(pt[0], pt[1])
              if (!started) {
                ctx.moveTo(x, y)
                started = true
              } else {
                ctx.lineTo(x, y)
              }
            }
          }
        }
        ctx.stroke()
      }
      ctx.globalAlpha = 1
      for (const s of det.stops || []) {
        if (!Number.isFinite(s?.x) || !Number.isFinite(s?.y)) continue
        const x = sxOf(s.x, s.y)
        const y = syOf(s.x, s.y)
        if (!inView(x, y, 14 * dpr)) continue
        ctx.beginPath()
        ctx.arc(x, y, 4.2 * dpr, 0, Math.PI * 2)
        ctx.lineWidth = 3.4 * dpr
        ctx.strokeStyle = 'rgba(244, 243, 238, 0.92)'
        ctx.stroke()
        ctx.fillStyle = hi
        ctx.fill()
        ctx.lineWidth = 0.9 * dpr
        ctx.strokeStyle = 'rgba(27, 33, 29, 0.8)'
        ctx.stroke()
      }
    }
    ctx.restore()
  }

  function drawTransitAlertMarker(ctx, x, y, dpr) {
    const r = 3.5 * dpr
    ctx.beginPath()
    ctx.moveTo(x, y - r * 1.35)
    ctx.lineTo(x + r * 1.3, y + r)
    ctx.lineTo(x - r * 1.3, y + r)
    ctx.closePath()
    ctx.lineWidth = 2.6 * dpr
    ctx.strokeStyle = 'rgba(244, 243, 238, 0.92)'
    ctx.lineJoin = 'round'
    ctx.stroke()
    ctx.fillStyle = '#b3261e'
    ctx.fill()
    ctx.lineWidth = 0.8 * dpr
    ctx.strokeStyle = 'rgba(27, 33, 29, 0.75)'
    ctx.stroke()
  }

  function drawStationDot(ctx, sx, sy, r, ringW, dpr, glow = false) {
    const tau = Math.PI * 2
    if (glow) {
      ctx.beginPath()
      ctx.arc(sx, sy, r + ringW + 2.2 * dpr, 0, tau)
      ctx.fillStyle = 'rgba(244, 243, 238, 0.85)'
      ctx.fill()
    }
    ctx.beginPath()
    ctx.arc(sx, sy, r, 0, tau)
    ctx.fillStyle = '#f4f3ee'
    ctx.fill()
    ctx.lineWidth = ringW
    ctx.strokeStyle = OUTLINE_INK
    ctx.stroke()
  }

  /** Temperature-mode station dots: ~2.5 px paper fill + 1.5 px dark ring so
   *  they read on black, purple, blue and red field areas. Hovered/selected
   *  dots are drawn larger on top. Culled offscreen. */
  function paintStations(ctx, W, H, dpr, view) {
    const stations = tempStations
    if (!Array.isArray(stations) || !stations.length) return
    const { cx, cy, scale } = view
    const r = 2.5 * dpr
    const hoverId = tempHover?.id ?? null
    const selId = tempSelectedId ?? null
    const cull = 14 * dpr
    let hovered = null
    let selected = null
    for (let i = 0; i < stations.length; i++) {
      const st = stations[i]
      if (!Number.isFinite(st?.x) || !Number.isFinite(st?.y)) continue
      const [sx, sy] = worldToScreen(st.x, st.y, view, W, H)
      if (sx < -cull || sx > W + cull || sy < -cull || sy > H + cull) continue
      if (st.id === hoverId) {
        hovered = [sx, sy]
      } else if (st.id === selId) {
        selected = [sx, sy]
      } else {
        drawStationDot(ctx, sx, sy, r, 1.5 * dpr, dpr)
      }
    }
    if (selected) drawStationDot(ctx, selected[0], selected[1], 3.6 * dpr, 1.7 * dpr, dpr, true)
    if (hovered) drawStationDot(ctx, hovered[0], hovered[1], 4.2 * dpr, 1.8 * dpr, dpr, true)
  }

  /** Highway labels: culled to the visible strip and greedily decluttered by
   *  road length (longest first): a label is skipped when its padded rotated
   *  box intersects an already placed one or leaves the uncovered strip, so
   *  country zoom shows only major highways and zooming in reveals more. */
  function paintRoadLabels(ctx, canvas, W, H, dpr, view) {
    const fontPx = 10 * dpr
    if (fontPx !== labelFontPx) {
      labelFontPx = fontPx
      labelWidths.clear()
    }
    ctx.font = `${fontPx}px "Share Tech Mono", "Courier New", monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'

    const padX = 3 * dpr
    const fontH = fontPx * 1.2
    const leftBound = leftOpen ? leftW * dpr : 0
    const rightBound = W - (rightOpen ? rightW * dpr : 0)
    const placed = []
    const halo = OUTLINE_HALO
    const ink = 'rgba(63, 70, 66, 0.88)' // #3f4642 at ~88%
    const stroke = 2.6 * dpr

    for (let li = 0; li < roadLabels.length; li++) {
      const label = roadLabels[li]
      const [sx, sy] = worldToScreen(label.x, label.y, view, W, H)
      // Anchors under an open panel or far outside the viewport are skipped.
      if (sx < leftBound || sx > rightBound) continue
      if (sx < -260 * dpr || sx > W + 260 * dpr || sy < -90 * dpr || sy > H + 90 * dpr) continue

      let tw = labelWidths.get(label.text)
      if (tw === undefined) {
        tw = ctx.measureText(label.text).width
        labelWidths.set(label.text, tw)
      }
      // Zoom-aware filter: only label a road whose arc is a meaningful length
      // on screen (at least ~5 CSS px and ~8% of the text width). At country
      // zoom that leaves only the longest highways; zooming in reveals shorter
      // and more local roads automatically.
      const arcPx = label.length * view.scale
      if (arcPx < Math.max(5 * dpr, tw * 0.08)) continue
      // Canvas rotate(-angle): map y is up, screen y is down; plus the map's
      // own view rotation (clockwise on screen).
      const rot = Number.isFinite(view.rotation) ? view.rotation : 0
      const rad = (-label.angle * Math.PI) / 180 + rot
      const cos = Math.abs(Math.cos(rad))
      const sin = Math.abs(Math.sin(rad))
      const halfW = (cos * (tw + stroke) + sin * fontH) * 0.5 + padX
      const halfH = (sin * (tw + stroke) + cos * fontH) * 0.5 + padX * 0.7
      const l = sx - halfW
      const r = sx + halfW
      const t = sy - halfH
      const b = sy + halfH
      // Keep labels fully inside the uncovered strip: nothing half-hidden
      // under an open panel or cut off by a viewport edge.
      if (l < leftBound || r > rightBound || t < 0 || b > H) continue
      let clash = false
      for (let pi = 0; pi < placed.length; pi++) {
        const o = placed[pi]
        if (l < o.r && r > o.l && t < o.b && b > o.t) {
          clash = true
          break
        }
      }
      if (clash) continue
      placed.push({ l, r, t, b })

      ctx.save()
      ctx.translate(sx, sy)
      ctx.rotate(rad)
      ctx.lineWidth = stroke
      ctx.strokeStyle = halo
      ctx.strokeText(label.text, 0, 0)
      ctx.lineWidth = 1
      ctx.fillStyle = ink
      ctx.fillText(label.text, 0, 0)
      ctx.restore()
    }
    canvas.dataset.placed = String(placed.length)
  }

  /** Stroke closed rings in device pixels: --bg halo first, dark ink on top.
   *  (ox, oy) is a map-space offset (poll centre for poll-local rings). */
  function strokeRings(ctx, rings, ox, oy, view, W, H, style, dpr) {
    if (!Array.isArray(rings) || !rings.length) return false
    const rot = Number.isFinite(view.rotation) ? view.rotation : 0
    const rc = Math.cos(rot)
    const rs = Math.sin(rot)
    const cx = view.cx
    const cy = view.cy
    const scale = view.scale
    let any = false
    ctx.beginPath()
    for (const ring of rings) {
      if (!Array.isArray(ring) || ring.length < 2) continue
      let started = false
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i]
        if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
          started = false
          continue
        }
        const dx = p[0] + ox - cx
        const dy = p[1] + oy - cy
        const sx = W * 0.5 + (dx * rc + dy * rs) * scale
        const sy = H * 0.5 + (dx * rs - dy * rc) * scale
        if (started) ctx.lineTo(sx, sy)
        else {
          ctx.moveTo(sx, sy)
          started = true
          any = true
        }
      }
      if (started) ctx.closePath()
    }
    if (!any) return false
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.lineWidth = style.halo * dpr
    ctx.strokeStyle = OUTLINE_HALO
    ctx.stroke()
    ctx.lineWidth = style.ink * dpr
    ctx.strokeStyle = OUTLINE_INK
    ctx.stroke()
    return true
  }

  /** Lazily created scratch 2D canvas (device-pixel size) for cut-out
   *  outlines; never attached to the DOM. */
  function scratchCanvas(W, H) {
    if (!clippedCanvas) {
      clippedCanvas = document.createElement('canvas')
      clippedCtx = clippedCanvas.getContext('2d')
    }
    if (!clippedCtx) return null
    if (clippedCanvas.width !== W || clippedCanvas.height !== H) {
      clippedCanvas.width = W
      clippedCanvas.height = H
    }
    return { canvas: clippedCanvas, ctx: clippedCtx }
  }

  /** Outline order (bottom → top): selected riding → hovered poll → selected
   *  alert. The riding and poll outlines are clipped to land with an offscreen
   *  WebGL2 land mask (land/fill while LAKES is on, land/fill-solid while
   *  LAKES is off): they are stroked on a scratch 2D canvas, cut with
   *  `destination-in` against the mask and composited over the labels. The
   *  alert outline is never land-clipped and is stroked last, directly on the
   *  main overlay canvas (topmost). When only an alert is active the mask and
   *  scratch canvas are skipped entirely. */
  function paintOutlines(ctx, canvas, W, H, dpr, view) {
    const drawn = []
    const rideRings = ridingOutlineRings
    const pollRings =
      hasElectionLayer &&
      selectedEd != null &&
      pollsDrawn &&
      hoveredPoll &&
      Array.isArray(hoverCenter) &&
      hoveredPoll.rings?.length
        ? hoveredPoll.rings
        : null
    const alertNow = alertOutlineRings

    const clipped = []
    if (rideRings?.length) {
      clipped.push({ name: 'riding', rings: rideRings, ox: 0, oy: 0, style: OUTLINE_STYLE.riding })
    }
    if (pollRings?.length) {
      clipped.push({
        name: 'poll',
        rings: pollRings,
        ox: hoverCenter[0],
        oy: hoverCenter[1],
        style: OUTLINE_STYLE.poll
      })
    }

    if (clipped.length) {
      // Render the land mask at the map's current view; missing mask → draw
      // the clipped outlines directly (still topmost).
      const maskCanvas = landMask ? landMask.render(view, W, H, effectiveBaseLayers.lakes) : null
      const scratch = maskCanvas ? scratchCanvas(W, H) : null
      if (scratch) {
        const sctx = scratch.ctx
        sctx.setTransform(1, 0, 0, 1, 0, 0)
        sctx.globalCompositeOperation = 'source-over'
        sctx.clearRect(0, 0, W, H)
        for (const item of clipped) {
          if (strokeRings(sctx, item.rings, item.ox, item.oy, view, W, H, item.style, dpr)) {
            drawn.push(item.name)
          }
        }
        // Keep only the pixels where the land mask is opaque.
        sctx.setTransform(1, 0, 0, 1, 0, 0)
        sctx.globalCompositeOperation = 'destination-in'
        sctx.drawImage(maskCanvas, 0, 0)
        sctx.globalCompositeOperation = 'source-over'
        ctx.drawImage(scratch.canvas, 0, 0)
      } else {
        for (const item of clipped) {
          if (strokeRings(ctx, item.rings, item.ox, item.oy, view, W, H, item.style, dpr)) {
            drawn.push(item.name)
          }
        }
      }
    }

    if (alertNow?.length) {
      if (strokeRings(ctx, alertNow, 0, 0, view, W, H, OUTLINE_STYLE.alert, dpr)) {
        drawn.push('alert')
      }
    }

    // Temperature mode: clear ring around the selected station (never
    // land-clipped, drawn last/topmost; constant ~11 CSS px screen radius).
    const stationNow = hasTempLayer ? tempSelectedStation : null
    if (stationNow && Number.isFinite(stationNow.x) && Number.isFinite(stationNow.y)) {
      const rad = (11 * dpr) / Math.max(view.scale, 1e-12)
      const ring = []
      for (let i = 0; i < 32; i++) {
        const a = (i / 32) * Math.PI * 2
        ring.push([stationNow.x + Math.cos(a) * rad, stationNow.y + Math.sin(a) * rad])
      }
      if (strokeRings(ctx, [ring], 0, 0, view, W, H, OUTLINE_STYLE.station, dpr)) {
        drawn.push('station')
      }
    }

    // Selected route highlight: bold outline along every polyline of the
    // selected route, topmost above road labels, route lines and all markers.
    if (hasTransitLayer && transitSel?.kind === 'route') {
      const st = transitState[transitSel.cityId]
      const route = st?.routes?.routes?.find((r) => String(r.id) === String(transitSel.id))
      if (route && drawSelectedRouteOutline(ctx, route, W, H, dpr, view)) {
        drawn.push('transit-route')
      }
    }

    // Transit selection ring (stop / vehicle / alert markers + affected stops),
    // never land-clipped, drawn absolutely last/topmost above road labels.
    if (hasTransitLayer && transitSel) {
      const pts = transitSelectionRingPoints(transitSel)
      if (pts.length) {
        const rings = []
        for (const pt of pts) {
          const rCss = pt.small ? 8 : 11
          const rad = (rCss * dpr) / Math.max(view.scale, 1e-12)
          const ring = []
          for (let i = 0; i < 28; i++) {
            const a = (i / 28) * Math.PI * 2
            ring.push([pt.x + Math.cos(a) * rad, pt.y + Math.sin(a) * rad])
          }
          rings.push(ring)
        }
        if (strokeRings(ctx, rings, 0, 0, view, W, H, OUTLINE_STYLE.transit, dpr)) {
          drawn.push(
            transitSel.kind === 'stop'
              ? 'transit-stop'
              : transitSel.kind === 'vehicle'
                ? 'transit-vehicle'
                : 'transit-alert'
          )
        }
      }
    }
    // Selected census boundary outline: stroked absolutely last (topmost,
    // above road labels, transit markers and all other outlines). Never
    // land-clipped; rings come from /api/census/2026/feature/<level>/<index>.
    if (
      hasCensusLayer &&
      censusSel &&
      censusDetail &&
      censusDetail.level === censusSel.level &&
      censusDetail.index === censusSel.index &&
      (censusDetail.tile ?? null) === (censusSel.tile ?? null) &&
      Array.isArray(censusDetail.rings) &&
      censusDetail.rings.length
    ) {
      if (strokeRings(ctx, censusDetail.rings, 0, 0, view, W, H, OUTLINE_STYLE.census, dpr)) {
        drawn.push('census')
      }
    }
    canvas.dataset.outlines = drawn.join(',')
  }

  /** Map-space points that get the topmost transit selection ring(s). */
  function transitSelectionRingPoints(sel) {
    const st = transitState[sel.cityId]
    if (!st) return []
    if (sel.kind === 'stop') {
      const stop = (st.stops?.stops || []).find((s) => s.id === sel.id)
      return stop && Number.isFinite(stop.x) && Number.isFinite(stop.y) ? [{ x: stop.x, y: stop.y, small: false }] : []
    }
    if (sel.kind === 'vehicle') {
      const v = (st.vehicles?.vehicles || []).find((x) => x.id === sel.id)
      return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? [{ x: v.x, y: v.y, small: false }] : []
    }
    if (sel.kind === 'alert') {
      const pts = []
      const detail =
        transitAlertDetail?.data &&
        transitAlertDetail.id === sel.id &&
        transitAlertDetail.cityId === sel.cityId
          ? transitAlertDetail.data
          : null
      if (detail) {
        for (const s of detail.stops || []) {
          if (Number.isFinite(s?.x) && Number.isFinite(s?.y)) pts.push({ x: s.x, y: s.y, small: true })
          if (pts.length >= 60) break
        }
      }
      const alert = (st.alerts?.alerts || []).find((a) => a.id === sel.id)
      for (const m of alert?.markers || []) {
        if (Array.isArray(m) && Number.isFinite(m[0]) && Number.isFinite(m[1])) pts.push({ x: m[0], y: m[1], small: false })
      }
      return pts
    }
    return []
  }

  function drawSelectedRouteOutline(ctx, route, W, H, dpr, view) {
    const lines = Array.isArray(route?.polylines) ? route.polylines : null
    if (!lines || !lines.length || !(view.scale > 0)) return false
    const { cx, cy, scale } = view
    const rot = Number.isFinite(view.rotation) ? view.rotation : 0
    const rc = Math.cos(rot)
    const rs = Math.sin(rot)
    const drawPath = () => {
      ctx.beginPath()
      let startedAny = false
      for (const line of lines) {
        if (!Array.isArray(line) || line.length < 2) continue
        let started = false
        for (const pt of line) {
          if (!Array.isArray(pt)) continue
          const dx = pt[0] - cx
          const dy = pt[1] - cy
          const x = W * 0.5 + (dx * rc + dy * rs) * scale
          const y = H * 0.5 + (dx * rs - dy * rc) * scale
          if (!started) {
            ctx.moveTo(x, y)
            started = true
            startedAny = true
          } else {
            ctx.lineTo(x, y)
          }
        }
      }
      return startedAny
    }
    ctx.save()
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    if (!drawPath()) {
      ctx.restore()
      return false
    }
    ctx.lineWidth = 8.2 * dpr
    ctx.strokeStyle = 'rgba(244, 243, 238, 0.95)'
    ctx.stroke()
    ctx.lineWidth = 4.0 * dpr
    ctx.strokeStyle = OUTLINE_INK
    ctx.stroke()
    ctx.lineWidth = 1.8 * dpr
    ctx.strokeStyle = routeColour(route)
    ctx.stroke()
    ctx.restore()
    return true
  }

  // ------------------------------------------------------------------- map

  /** Push the enabled-layer flags to the renderer and repaint the overlay. */
  function applyLayerModes() {
    map?.setActiveLayers({
      temperature: hasTempLayer,
      election: hasElectionLayer,
      weather: hasWeatherLayer,
      census: hasCensusLayer
    })
    drawOverlay()
  }

  // -------------------------------------- accurate city water (Addenda 22–23)
  const CITY_WATER_MANIFEST_VIEW_M = 220000
  let cityWaterManifest = $state(null)
  let cityWaterManifestLoading = $state(false)
  let cityWaterManifestError = $state('')
  let cityWaterLastViewKey = ''
  let cityWaterManifestPromise = null
  const cityWaterCache = new Map() // cityId -> { fill, land, shore, rivers, loading, skipped, started }

  function cityWaterLayerUrl(city, layer) {
    const cand =
      city?.[`${layer}_url`] ||
      city?.urls?.[layer] ||
      city?.buffers?.[layer]?.url ||
      (typeof city?.buffers?.[layer] === 'string' ? city.buffers[layer] : '')
    if (typeof cand === 'string' && cand.startsWith('/api/') && !cand.startsWith('//')) {
      return cand
    }
    return `/api/base/city-water/${encodeURIComponent(city.id)}/${layer}`
  }

  function ensureCityWaterManifest() {
    if (cityWaterManifest || cityWaterManifestPromise) return cityWaterManifestPromise
    cityWaterManifestLoading = true
    cityWaterManifestError = ''
    const p = api.cityWaterManifest().then(
      (doc) => {
        if (!doc || !Array.isArray(doc.cities)) throw new Error('unexpected city-water manifest')
        cityWaterManifest = doc
        cityWaterManifestLoading = false
        cityWaterManifestPromise = null
        cityWaterLastViewKey = ''
        syncCityWaterView(true)
        return doc
      },
      (err) => {
        cityWaterManifestLoading = false
        cityWaterManifestError = errorText(err)
        cityWaterManifestPromise = null
        return null
      }
    )
    cityWaterManifestPromise = p
    return p
  }

  function ensureCityWaterCity(city) {
    const id = String(city?.id ?? '')
    if (!id) return
    let entry = cityWaterCache.get(id)
    if (!entry) {
      entry = {
        fill: null,
        land: null,
        shore: null,
        rivers: null,
        loading: {},
        skipped: {},
        started: true
      }
      cityWaterCache.set(id, entry)
    }
    for (const layer of ['fill', 'land', 'shore', 'rivers']) {
      if (entry.skipped[layer] || entry[layer] || entry.loading[layer]) continue
      entry.loading[layer] = true
      api.cityWaterBuffer(cityWaterLayerUrl(city, layer), id, layer).then(
        (buf) => {
          entry.loading[layer] = false
          if (!(buf instanceof ArrayBuffer) || !map || !mapUp) return
          try {
            map.setCityWaterGeometry(id, { [layer]: buf })
            entry[layer] = buf
          } catch {
            entry.failed = (entry.failed || 0) + 1
            // Never loop on a layer the backend cannot serve (e.g. old build).
            entry.skipped[layer] = true
          }
        },
        (err) => {
          entry.loading[layer] = false
          entry.failed = (entry.failed || 0) + 1
          if (err?.status === 404 || err?.status === 400) {
            // Endpoint absent (older manifest / backend build without the
            // Addendum 23 land route): tolerate gracefully and never retry on
            // every pan/zoom. fill/shore/rivers still render.
            entry.skipped[layer] = true
          }
        }
      )
    }
  }

  /** Zoom-gated city water (Addenda 22–23): the manifest is requested only
   *  once the viewport width is ≤ ~200 km (never at boot/country zoom); each
   *  city lazily fetches fill/land/shore/rivers buffers in parallel once its
   *  map_bbox intersects the view and the viewport is ≤ fade_from_m. Results
   *  are cached for the session; once a city's overlay has started loading it
   *  stays visible whenever its map_bbox intersects the view — including when
   *  zooming back out past fade_from_m — so the background/land colours keep
   *  matching the actual shoreline across zoom levels. Only intersecting
   *  loaded cities are drawn. */
  function syncCityWaterView(force = false) {
    if (!map || !mapUp) return
    const view = map.view
    const W = map.W
    const H = map.H
    if (!(W > 0) || !(H > 0) || !(view?.scale > 0)) return
    const rotation = Number.isFinite(view.rotation) ? view.rotation : 0
    const key = `${view.cx.toFixed(1)},${view.cy.toFixed(1)},${view.scale.toExponential(8)},${rotation.toFixed(5)},${W},${H}`
    if (!force && key === cityWaterLastViewKey) return
    cityWaterLastViewKey = key
    const vw = W / view.scale
    const manifest = cityWaterManifest
    if (!manifest) {
      map.setCityWaterVisible([])
      if (vw <= CITY_WATER_MANIFEST_VIEW_M) ensureCityWaterManifest()
      return
    }
    const [vx0, vy0, vx1, vy1] = visibleMapBounds(view, W, H)
    const wanted = []
    for (const city of manifest.cities || []) {
      const bb = city?.map_bbox
      if (!city?.id || !Array.isArray(bb) || bb.length < 4) continue
      if (!(bb[0] <= vx1 && bb[2] >= vx0 && bb[1] <= vy1 && bb[3] >= vy0)) continue
      const id = String(city.id)
      const started = !!cityWaterCache.get(id)?.started
      const fade = Number.isFinite(city.fade_from_m) ? city.fade_from_m : 161000
      if (!started && vw > fade) continue
      wanted.push(id)
      ensureCityWaterCity(city)
    }
    map.setCityWaterVisible(wanted)
  }

  // ---------------------------------------------- 2026 Census boundaries
  let censusStartSeq = 0

  function censusLevelsList(meta = censusMeta) {
    return Array.isArray(meta?.levels) ? meta.levels : []
  }

  function censusLevelValid(level, meta = censusMeta) {
    return censusLevelsList(meta).some((l) => l && l.id === level)
  }

  function loadCensusMeta() {
    if (censusMeta) return Promise.resolve(censusMeta)
    if (censusMetaPromise) return censusMetaPromise
    censusMetaLoading = true
    censusMetaError = ''
    const p = api.censusMeta().then(
      (doc) => {
        if (!doc || !Array.isArray(doc.levels) || !doc.levels.length) {
          throw new Error('unexpected census manifest')
        }
        censusMeta = doc
        censusMetaLoading = false
        censusMetaError = ''
        censusMetaPromise = null
        return doc
      },
      (err) => {
        censusMetaLoading = false
        censusMetaError = errorText(err)
        censusMetaPromise = null
        return null
      }
    )
    censusMetaPromise = p
    return p
  }

  function deepestCensusLevelId() {
    const levels = censusLevelsList()
    if (!levels.length) return ''
    const db = levels.find((l) => l && l.id === 'db')
    return db?.id || levels[levels.length - 1]?.id || ''
  }

  /** Auto-switch to the deepest census level when a user zoom gesture reaches
   *  max zoom (scale within 0.5% of the ceiling). Re-arms only after zooming
   *  back below that threshold; programmatic fits never call this. */
  function maybeAutoDeepCensus() {
    if (!hasCensusLayer || !mapUp || !map || !censusMeta) return false
    const scale = Number(map.view?.scale)
    const maxScale = Number(map.maxScale)
    if (!(scale > 0) || !(maxScale > 0)) return false
    if (scale < maxScale * 0.995) {
      autoCensusArmed = true
      return false
    }
    if (!autoCensusArmed) return false
    const deepest = deepestCensusLevelId()
    if (!deepest || !censusLevelValid(deepest)) return false
    autoCensusArmed = false
    if (censusLevel === deepest) return false
    setCensusLevel(deepest)
    return true
  }

  function handleUserZoom(info) {
    if (!hasCensusLayer || !mapUp || !map) return
    const scale = Number(info?.scale)
    const maxScale = Number(info?.maxScale)
    if (!(scale > 0) || !(maxScale > 0)) return
    if (scale < maxScale * 0.995) {
      autoCensusArmed = true
      return
    }
    // Only a crossing into max zoom counts: two-finger rotation at max zoom
    // can jitter scale slightly and must not re-trigger the level switch.
    const prevScale = Number(info?.prevScale)
    if (Number.isFinite(prevScale) && prevScale >= maxScale * 0.995) return
    maybeAutoDeepCensus()
  }

  function resetCensusLevelData(level) {
    censusBordersSeq++
    if (censusTileLayerActive) {
      const spec = tileLayerSpec(censusTileLayerActive)
      if (tileMan && spec) tileMan.setLayerActive(censusTileLayerActive, false, spec)
      map?.clearTileBuffers('censusBorder')
      censusTileLayerActive = null
    }
    censusBordersLevel = null
    censusBordersLoading = false
    censusBordersError = ''
    censusFeatures = null
    censusFeaturesLevel = null
    censusFeaturesLoading = false
    censusFeaturesError = ''
    censusTiled = censusLevelIsTiled(level, censusLevelsList())
    censusTileManifest = null
    censusTileManifestLoading = false
    censusTileManifestError = ''
    censusTileTooWide = false
    censusTileWantedCount = 0
    censusTileLoadingCount = 0
    censusTileErrorCount = 0
    censusTileErrorText = ''
    censusTileWanted = new Set()
    censusTileWantedKeys = new Set()
    censusTileQueue = []
    censusTileFetching.clear()
    censusTileUploaded.clear()
    censusTileState.clear()
    if (censusTileTimer) {
      clearTimeout(censusTileTimer)
      censusTileTimer = null
    }
    map?.clearCensusBorders()
    map?.clearCensusTiles()
    void level
  }

  // ------------------------------------------------- tiled census levels
  function censusTileKey(level, tileId) {
    return `${level}:${tileId}`
  }

  function uploadCensusTile(level, tileId, buf) {
    const key = censusTileKey(level, tileId)
    if (!hasCensusLayer || !censusTiled || !map || !mapUp || censusLevel !== level) return false
    try {
      map.setCensusTileBuffer(key, buf)
      censusTileUploaded.add(key)
      return true
    } catch (err) {
      censusTileState.set(tileId, { status: 'error', error: errorText(err) })
      return false
    }
  }

  function cacheCensusTileBuffer(key, buf) {
    const prev = censusTileCache.get(key)
    if (prev) censusTileCacheBytes -= Number(prev.byteLength) || 0
    censusTileCache.delete(key)
    censusTileCache.set(key, buf)
    censusTileCacheBytes += Number(buf?.byteLength) || 0
    // Bounded LRU: cap by tile count and decoded bytes, preferring to evict
    // tiles outside the current view; never evict a wanted tile (max 24).
    const over = () =>
      censusTileCache.size > CENSUS_TILE_CACHE_MAX ||
      censusTileCacheBytes > CENSUS_TILE_CACHE_BYTES_MAX
    while (over()) {
      let evicted = null
      for (const k of censusTileCache.keys()) {
        if (!censusTileWantedKeys.has(k)) {
          evicted = k
          break
        }
      }
      if (!evicted) break
      const old = censusTileCache.get(evicted)
      censusTileCacheBytes -= Number(old?.byteLength) || 0
      censusTileCache.delete(evicted)
      if (censusTileUploaded.has(evicted)) {
        censusTileUploaded.delete(evicted)
        map?.removeCensusTileBuffer(evicted)
      }
    }
  }

  function updateCensusTileCounts() {
    censusTileWantedCount = censusTileWanted.size
    if (!censusTiled || !censusTileManifest) {
      censusTileLoadingCount = 0
      censusTileErrorCount = 0
      censusTileErrorText = ''
      return
    }
    let loading = 0
    let err = 0
    let errMsg = ''
    for (const id of censusTileWanted) {
      const key = censusTileKey(censusLevel, id)
      if (censusTileCache.has(key)) {
        if (!censusTileUploaded.has(key) && censusTileState.get(id)?.status === 'error') {
          // upload failed / state flagged by uploadCensusTile
        } else continue
      }
      const st = censusTileState.get(id)
      if (st?.status === 'error') {
        err++
        if (!errMsg) errMsg = st.error || 'tile load failed'
      } else if (
        st?.status === 'loading' ||
        censusTileInflight.has(key) ||
        censusTileQueue.includes(id) ||
        censusTileFetching.has(key)
      ) {
        loading++
      }
    }
    censusTileLoadingCount = loading
    censusTileErrorCount = err
    censusTileErrorText = err ? (err === 1 ? errMsg : `${err} tiles failed — ${errMsg}`) : ''
  }

  function pumpCensusTileQueue() {
    if (!hasCensusLayer || !censusTiled || !censusTileManifest || censusTileTooWide) return
    while (censusTileFetching.size < CENSUS_TILE_PARALLEL && censusTileQueue.length) {
      const tileId = censusTileQueue.shift()
      if (!censusTileWanted.has(tileId)) continue
      const level = censusLevel
      const key = censusTileKey(level, tileId)
      if (censusTileCache.has(key) || censusTileInflight.has(key) || censusTileFetching.has(key)) continue
      startCensusTileFetch(level, tileId)
    }
    updateCensusTileCounts()
  }

  function startCensusTileFetch(level, tileId) {
    const key = censusTileKey(level, tileId)
    censusTileInflight.add(key)
    censusTileFetching.add(key)
    censusTileState.set(tileId, { status: 'loading' })
    updateCensusTileCounts()
    api.censusTileBorders(level, tileId).then(
      (buf) => {
        censusTileInflight.delete(key)
        if (level === censusLevel) censusTileFetching.delete(key)
        cacheCensusTileBuffer(key, buf)
        if (hasCensusLayer && censusTiled && censusLevel === level) {
          if (censusTileWanted.has(tileId)) {
            const ok = uploadCensusTile(level, tileId, buf)
            if (ok) censusTileState.delete(tileId)
          }
          updateCensusTileCounts()
          pumpCensusTileQueue()
        }
      },
      (err) => {
        censusTileInflight.delete(key)
        if (level === censusLevel) {
          censusTileFetching.delete(key)
          if (censusTileWanted.has(tileId)) {
            censusTileState.set(tileId, { status: 'error', error: errorText(err) })
          }
          updateCensusTileCounts()
          pumpCensusTileQueue()
        }
      }
    )
  }

  function applyCensusTileManifest(level, doc) {
    if (!hasCensusLayer || !censusTiled || censusLevel !== level) return
    censusTileManifest = doc
    censusTileManifestLoading = false
    censusTileManifestError = ''
    censusTileState.clear()
    censusTileWanted = new Set()
    censusTileWantedKeys = new Set()
    censusTileQueue = []
    if (censusTileUploaded.size) {
      map?.clearCensusTiles()
      censusTileUploaded.clear()
    }
    if (censusTileTimer) {
      clearTimeout(censusTileTimer)
      censusTileTimer = null
    }
    syncCensusTilesNow()
  }

  function loadCensusTileManifest(level) {
    if (!hasCensusLayer || !level) return
    const cached = censusTileManifestCache.get(level)
    if (cached) {
      applyCensusTileManifest(level, cached)
      return
    }
    if (censusLevel === level) {
      censusTileManifestLoading = true
      censusTileManifestError = ''
    }
    let p = censusTileManifestPromises.get(level)
    if (!p) {
      p = api.censusTiles(level).then((doc) => {
        if (!doc || !Array.isArray(doc.tiles)) throw new Error('unexpected census tile manifest')
        censusTileManifestCache.set(level, doc)
        return doc
      })
      censusTileManifestPromises.set(level, p)
      p.then(
        () => censusTileManifestPromises.delete(level),
        () => censusTileManifestPromises.delete(level)
      )
    }
    p.then(
      (doc) => {
        if (!hasCensusLayer || !censusTiled || censusLevel !== level) return
        applyCensusTileManifest(level, doc)
      },
      (err) => {
        if (!hasCensusLayer || !censusTiled || censusLevel !== level) return
        censusTileManifestLoading = false
        censusTileManifestError = errorText(err)
      }
    )
  }

  function retryCensusTileManifest() {
    if (!hasCensusLayer || !censusTiled) return
    censusTileManifestPromises.delete(censusLevel)
    censusTileManifestError = ''
    censusTileManifestLoading = true
    loadCensusTileManifest(censusLevel)
  }

  function retryCensusTiles() {
    if (!hasCensusLayer || !censusTiled) return
    for (const [id, st] of [...censusTileState]) {
      if (st.status === 'error') censusTileState.delete(id)
    }
    censusTileQueue = []
    syncCensusTilesNow()
  }

  function scheduleCensusTiles() {
    if (!hasCensusLayer || !censusTiled || !censusTileManifest || !mapUp || !map) return
    if (censusTileTimer) return
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const delay = Math.max(0, 110 - (now - censusTileLastRun))
    censusTileTimer = setTimeout(() => {
      censusTileTimer = null
      syncCensusTilesNow()
    }, delay)
  }

  /** Load the tiles intersecting the current viewport (only at ≤ ~90 km
   *  viewport width; capped at 24 nearest tiles, 4 parallel fetches). Loaded
   *  tile buffers are cached (bounded LRU) and uploaded into the WebGL
   *  censusBorder step. */
  function syncCensusTilesNow() {
    censusTileLastRun = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (!hasCensusLayer || !censusTiled || !map || !mapUp) {
      updateCensusTileCounts()
      return
    }
    if (!censusTileManifest) {
      updateCensusTileCounts()
      return
    }
    const view = map.view
    const W = map.W
    const H = map.H
    if (!(W > 0) || !(H > 0) || !(view?.scale > 0)) return
    const vw = W / view.scale
    if (vw > CENSUS_TILE_MAX_VIEW_M) {
      censusTileTooWide = true
      censusTileWanted = new Set()
      censusTileWantedKeys = new Set()
      censusTileQueue = []
      censusTileFetching.clear()
      censusTileState.clear()
      if (censusTileUploaded.size) {
        map.clearCensusTiles()
        censusTileUploaded.clear()
      }
      updateCensusTileCounts()
      return
    }
    censusTileTooWide = false
    const tiles = Array.isArray(censusTileManifest.tiles) ? censusTileManifest.tiles : []
    const tileM = Number(censusTileManifest.grid?.tile_m) || 30000
    const margin = Math.max(2000, Math.min(tileM, vw * 0.08))
    const [bx0, by0, bx1, by1] = visibleMapBounds(view, W, H)
    const vx0 = bx0 - margin
    const vx1 = bx1 + margin
    const vy0 = by0 - margin
    const vy1 = by1 + margin
    const cand = []
    for (const t of tiles) {
      if (!t || !t.id || !Array.isArray(t.bbox) || t.bbox.length < 4) continue
      const b = t.bbox
      if (!(b[0] <= vx1 && b[2] >= vx0 && b[1] <= vy1 && b[3] >= vy0)) continue
      const dx = (Number(b[0]) + Number(b[2])) / 2 - view.cx
      const dy = (Number(b[1]) + Number(b[3])) / 2 - view.cy
      cand.push({ id: String(t.id), d: dx * dx + dy * dy })
    }
    cand.sort((a, b) => a.d - b.d)
    const wantedIds = cand.slice(0, CENSUS_TILE_VIEW_LIMIT).map((x) => x.id)
    const level = censusLevel
    const wanted = new Set()
    const wantedKeys = new Set()
    for (const id of wantedIds) {
      wanted.add(id)
      wantedKeys.add(censusTileKey(level, id))
    }
    censusTileWanted = wanted
    censusTileWantedKeys = wantedKeys
    // Keep only the visible tile buffers uploaded to WebGL (at most the
    // per-view cap); tiles leaving the viewport stay in the bounded JS cache
    // and are re-uploaded from it when they come back.
    for (const key of [...censusTileUploaded]) {
      if (!wantedKeys.has(key)) {
        map.removeCensusTileBuffer(key)
        censusTileUploaded.delete(key)
      }
    }
    censusTileQueue = censusTileQueue.filter((id) => wanted.has(id))
    for (const id of [...censusTileState.keys()]) {
      if (!wanted.has(id) && censusTileState.get(id)?.status !== 'error') censusTileState.delete(id)
    }
    for (const id of wantedIds) {
      const key = censusTileKey(level, id)
      const cached = censusTileCache.get(key)
      if (cached) {
        // refresh LRU order
        censusTileCache.delete(key)
        censusTileCache.set(key, cached)
        if (!censusTileUploaded.has(key)) {
          const ok = uploadCensusTile(level, id, cached)
          if (ok) censusTileState.delete(id)
        } else {
          censusTileState.delete(id)
        }
        continue
      }
      if (censusTileUploaded.has(key)) {
        censusTileState.delete(id)
        continue
      }
      if (censusTileInflight.has(key)) {
        if (!censusTileState.has(id)) censusTileState.set(id, { status: 'loading' })
        continue
      }
      const st = censusTileState.get(id)
      if (st?.status === 'error') continue
      if (!censusTileQueue.includes(id) && !censusTileFetching.has(key)) censusTileQueue.push(id)
      if (!censusTileState.has(id)) censusTileState.set(id, { status: 'loading' })
    }
    updateCensusTileCounts()
    pumpCensusTileQueue()
  }

  function censusTileAtPoint(level, wx, wy) {
    const manifest =
      (censusLevel === level && censusTileManifest) || censusTileManifestCache.get(level) || null
    if (!manifest || !Array.isArray(manifest.tiles)) return null
    let containing = null
    for (const t of manifest.tiles) {
      if (!t || !t.id || !Array.isArray(t.bbox) || t.bbox.length < 4) continue
      const b = t.bbox
      if (wx >= b[0] && wx <= b[2] && wy >= b[1] && wy <= b[3]) {
        const id = String(t.id)
        if (censusTileCache.has(censusTileKey(level, id))) return id
        if (!containing) containing = id
      }
    }
    return containing
  }

  function censusLevelEntry(level) {
    return censusLevelsList().find((l) => l && l.id === level) ?? null
  }

  function censusFeaturesUrl(level) {
    const lv = censusLevelEntry(level)
    return lv?.features_url || null
  }

  function censusBorderTileLayer(level) {
    return `census/2026/${level}/borders`
  }

  /** Load a non-DB census boundary level from the unified tile plane
   *  (`census/2026/<level>/borders`). The active layer is replaced/cleared on
   *  level switch; visible tiles reload on pan/zoom/rotation through the tile
   *  manager, and fetched tiles are cached per level in its bounded LRU. */
  async function loadCensusBorders(level) {
    if (!hasCensusLayer || !level) return
    const seq = ++censusBordersSeq
    const layerName = censusBorderTileLayer(level)
    if (censusLevel === level) {
      censusBordersLoading = true
      censusBordersError = ''
    }
    try {
      await ensureTileCatalog()
      if (seq !== censusBordersSeq || !hasCensusLayer || censusLevel !== level) return
      const man = ensureTileManager()
      if (censusTileLayerActive && censusTileLayerActive !== layerName) {
        const oldSpec = tileLayerSpec(censusTileLayerActive)
        if (oldSpec) man.setLayerActive(censusTileLayerActive, false, oldSpec)
        map?.clearTileBuffers('censusBorder')
      }
      map?.clearCensusBorders()
      setTileActive(layerName, true)
      censusTileLayerActive = layerName
      if (tileStatus.layers?.[layerName]?.failed > 0) man.retryLayer(layerName)
      syncTilesNow()
      const res = await man.waitForLayer(layerName)
      if (seq !== censusBordersSeq || !hasCensusLayer || censusLevel !== level || censusTiled) return
      if (res.ok) {
        censusBordersLevel = level
        censusBordersLoading = false
        censusBordersError = ''
      } else {
        censusBordersLoading = false
        censusBordersError = res.error || 'tiles unavailable'
      }
    } catch (err) {
      if (seq !== censusBordersSeq || censusLevel !== level) return
      censusBordersLoading = false
      censusBordersError = errorText(err)
    }
  }

  function normalizeCensusFeatures(doc) {
    if (Array.isArray(doc)) return doc
    return Array.isArray(doc?.features) ? doc.features : []
  }

  function applyCensusFeatures(level, features) {
    if (!hasCensusLayer || censusLevel !== level) return
    censusFeatures = features
    censusFeaturesLevel = level
    censusFeaturesLoading = false
    censusFeaturesError = ''
    maybeResolveCensusPending()
  }

  function loadCensusFeatures(level) {
    if (!hasCensusLayer || !level) return
    const cached = censusFeaturesCache.get(level)
    if (cached) {
      applyCensusFeatures(level, cached)
      return
    }
    if (censusLevel === level) {
      censusFeaturesLoading = true
      censusFeaturesError = ''
      if (censusFeaturesLevel !== level) {
        censusFeatures = null
        censusFeaturesLevel = null
      }
    }
    let p = censusFeaturesPromises.get(level)
    if (!p) {
      p = api.censusFeatures(level, censusFeaturesUrl(level) || undefined).then((doc) => {
        const features = normalizeCensusFeatures(doc)
        censusFeaturesCache.set(level, features)
        return features
      })
      censusFeaturesPromises.set(level, p)
      p.then(
        () => censusFeaturesPromises.delete(level),
        () => censusFeaturesPromises.delete(level)
      )
    }
    p.then(
      (features) => {
        if (censusLevel !== level || !hasCensusLayer) return
        applyCensusFeatures(level, features)
      },
      (err) => {
        if (censusLevel !== level || !hasCensusLayer) return
        censusFeaturesLoading = false
        censusFeaturesError = errorText(err)
      }
    )
  }

  function loadCensusLevelData(level) {
    const tiled = censusLevelIsTiled(level, censusLevelsList())
    censusTiled = tiled
    if (tiled) {
      censusTileTooWide = false
      censusTileState.clear()
      loadCensusTileManifest(level)
      return
    }
    loadCensusBorders(level)
    loadCensusFeatures(level)
  }

  /** Enable / boot entry: load the manifest once, validate the active level
   *  (or the deep-linked census_level), then load borders + features for it. */
  async function startCensusLayer() {
    if (!hasCensusLayer) return
    const seq = ++censusStartSeq
    const meta = await loadCensusMeta()
    if (seq !== censusStartSeq || !hasCensusLayer) return
    if (!meta) return
    const levels = censusLevelsList(meta)
    let level = censusLevel
    if (censusPending?.level && levels.some((l) => l && l.id === censusPending.level)) {
      level = censusPending.level
    }
    if (!levels.some((l) => l && l.id === level)) {
      level = levels.some((l) => l && l.id === CENSUS_DEFAULT_LEVEL)
        ? CENSUS_DEFAULT_LEVEL
        : levels[0]?.id || CENSUS_DEFAULT_LEVEL
    }
    if (level !== censusLevel) {
      dropCensusState({ keepPending: true })
      censusLevel = level
      resetCensusLevelData(level)
    }
    loadCensusLevelData(level)
    // Tiled levels cannot restore a deep-linked feature uid: keep the level,
    // drop census=<uid> quietly and canonicalise the URL.
    if (censusTiled && censusPending) censusPending = null
    if (!censusPending) maybeAutoDeepCensus()
    maybeResolveCensusPending()
    syncUrl()
  }

  function retryCensusMeta() {
    if (!hasCensusLayer) return
    censusMetaPromise = null
    censusMetaError = ''
    startCensusLayer()
  }

  function retryCensusBorders() {
    if (!hasCensusLayer || censusTiled) return
    censusBordersError = ''
    const layerName = censusTileLayerActive || censusBorderTileLayer(censusLevel)
    if (tileMan) tileMan.retryLayer(layerName)
    loadCensusBorders(censusLevel)
  }

  function retryCensusFeatures() {
    if (!hasCensusLayer) return
    censusFeaturesPromises.delete(censusLevel)
    censusFeaturesError = ''
    loadCensusFeatures(censusLevel)
  }

  function setCensusLevel(level) {
    if (!hasCensusLayer || !level || level === censusLevel) return
    if (censusMeta && !censusLevelValid(level)) return
    dropCensusState()
    clearCensusHover()
    censusLevel = level
    resetCensusLevelData(level)
    if (target?.kind === 'census') target = { kind: 'extent', bbox: null }
    loadCensusLevelData(level)
    syncUrl()
    drawOverlay()
  }

  /** Resolve a pending deep-link `census=<uid>` once the level's feature list
   *  is available (uid or DGUID match → feature index). */
  function maybeResolveCensusPending() {
    if (!censusPending || !hasCensusLayer || !censusMeta) return
    // Tiled levels have no global uid lookup: keep census_level and drop the
    // deep-linked census uid.
    if (censusLevelIsTiled(censusLevel, censusLevelsList())) {
      censusPending = null
      syncUrl()
      return
    }
    // Deep-linked census features fit (and open the panel) only after the
    // boot extent fit, mirroring riding/alert/station deep links.
    if (!mapUp || !baseReady) return
    const levels = censusLevelsList()
    const wantedLevel =
      censusPending.level && levels.some((l) => l && l.id === censusPending.level)
        ? censusPending.level
        : censusLevel
    if (wantedLevel !== censusLevel) {
      dropCensusState({ keepPending: true })
      censusLevel = wantedLevel
      resetCensusLevelData(wantedLevel)
      loadCensusLevelData(wantedLevel)
      syncUrl()
      return
    }
    if (censusFeaturesLevel !== censusLevel || !Array.isArray(censusFeatures)) return
    if (censusFeaturesError) return
    const uid = String(censusPending.uid)
    const idx = censusFeatures.findIndex(
      (f) => f && (String(f.uid) === uid || String(f.dguid) === uid)
    )
    censusPending = null
    if (idx >= 0) {
      selectCensusFeature(idx, { feature: censusFeatures[idx], fit: true, open: true })
    } else {
      syncUrl()
    }
  }

  function applyCensusDetail(level, index, data, { fit = false, tile = null } = {}) {
    const tileId = tile != null ? String(tile) : null
    if (
      !hasCensusLayer ||
      censusSel?.level !== level ||
      censusSel?.index !== index ||
      (censusSel?.tile ?? null) !== tileId
    ) {
      return
    }
    const feature = data.feature || censusSel.feature || null
    censusDetail = {
      level,
      tile: tileId,
      index,
      loading: false,
      error: '',
      feature,
      rings: data.rings,
      bbox: data.bbox
    }
    if (feature) {
      censusSel = {
        ...censusSel,
        uid: feature.uid != null ? String(feature.uid) : censusSel.uid,
        feature
      }
    }
    if (fit && data.bbox) {
      target = { kind: 'census', bbox: data.bbox }
      fitTarget('census', data.bbox)
    }
    syncUrl()
    drawOverlay()
  }

  async function loadCensusFeatureDetail(level, index, { force = false, fit = false, tile = null } = {}) {
    if (!hasCensusLayer) return
    const tileId = tile != null ? String(tile) : null
    const key = tileId != null ? `${level}:${tileId}:${index}` : `${level}:${index}`
    const seq = ++censusDetailSeq
    const alive = () =>
      seq === censusDetailSeq &&
      hasCensusLayer &&
      censusLevel === level &&
      censusSel?.level === level &&
      censusSel?.index === index &&
      (censusSel?.tile ?? null) === tileId
    if (!force) {
      const cached = censusFeatureCache.get(key)
      if (cached) {
        applyCensusDetail(level, index, cached, { fit, tile: tileId })
        return
      }
    }
    censusDetail = {
      level,
      tile: tileId,
      index,
      loading: true,
      error: '',
      feature: censusSel?.feature ?? null,
      rings: null,
      bbox: null
    }
    drawOverlay()
    let p = !force ? censusFeaturePromises.get(key) : null
    if (!p) {
      const req =
        tileId != null
          ? api.censusTileFeature(level, tileId, index)
          : api.censusFeature(level, index)
      p = req.then((doc) => {
        const feature = doc?.feature ?? null
        const rings = Array.isArray(doc?.rings)
          ? doc.rings
          : Array.isArray(feature?.rings)
            ? feature.rings
            : []
        const bbox = ringsBbox(rings) ?? (Array.isArray(feature?.bbox) ? feature.bbox : null)
        const data = { feature, rings, bbox, tile: tileId }
        censusFeatureCache.set(key, data)
        return data
      })
      censusFeaturePromises.set(key, p)
      p.then(
        () => censusFeaturePromises.delete(key),
        () => censusFeaturePromises.delete(key)
      )
    }
    try {
      const data = await p
      if (!alive()) return
      applyCensusDetail(level, index, data, { fit, tile: tileId })
    } catch (err) {
      if (!alive()) return
      censusDetail = {
        level,
        tile: tileId,
        index,
        loading: false,
        error: errorText(err),
        feature: censusSel?.feature ?? null,
        rings: null,
        bbox: null
      }
      drawOverlay()
    }
  }

  function selectCensusFeature(
    index,
    { feature = null, fit = false, open = true, tile = null } = {}
  ) {
    if (!hasCensusLayer) return false
    const idx = Number(index)
    if (!Number.isFinite(idx) || idx < 0) return false
    const level = censusLevel
    const tiled = censusTiled
    const tileId = tiled ? (tile != null && tile !== '' ? String(tile) : null) : null
    if (tiled && tileId == null) return false
    transitPending = null
    // Single selection focus across layers: clear riding/alert/station/transit.
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (alertId != null) dropAlertState()
    if (tempSelectedId != null) dropTempState()
    if (transitSel != null || transitPending) dropTransitState()
    clearPollHover()
    clearTempHover()
    transitHover = null
    clearCensusHover()
    const listFeature = !tiled && Array.isArray(censusFeatures) && censusFeaturesLevel === level
      ? censusFeatures[idx]
      : null
    const same =
      censusSel?.level === level &&
      censusSel?.index === idx &&
      (censusSel?.tile ?? null) === tileId
    const f = feature || listFeature || (same ? censusSel?.feature ?? null : null)
    const uid = f?.uid != null ? String(f.uid) : same ? (censusSel?.uid ?? null) : null
    const cacheKey = tileId != null ? `${level}:${tileId}:${idx}` : `${level}:${idx}`
    if (same) {
      if (f) censusSel = { ...censusSel, feature: f, uid }
      if (open) openLeftPanel()
      if (fit) {
        let bbox =
          censusDetail?.level === level &&
          censusDetail?.index === idx &&
          (censusDetail?.tile ?? null) === tileId
            ? censusDetail.bbox
            : null
        const cached = censusFeatureCache.get(cacheKey)
        if (!bbox && cached) bbox = cached.bbox
        if (bbox) {
          target = { kind: 'census', bbox }
          fitTarget('census', bbox)
        } else {
          loadCensusFeatureDetail(level, idx, { fit: true, tile: tileId })
          return true
        }
      }
      syncUrl()
      drawOverlay()
      return true
    }
    censusSel = { level, tile: tileId, index: idx, uid, feature: f }
    censusDetail = {
      level,
      tile: tileId,
      index: idx,
      loading: true,
      error: '',
      feature: f,
      rings: null,
      bbox: null
    }
    if (open) openLeftPanel()
    drawOverlay()
    syncUrl()
    loadCensusFeatureDetail(level, idx, { fit, tile: tileId })
    return true
  }

  function dropCensusState({ keepPending = false } = {}) {
    censusDetailSeq++
    censusSel = null
    censusDetail = null
    clearCensusHover()
    if (!keepPending) censusPending = null
    drawOverlay()
  }

  function clearCensusSelection({ refit = true } = {}) {
    if (!censusSel && !censusDetail && !censusPending) return
    dropCensusState()
    if (refit) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
    drawOverlay()
  }

  function clearCensusHover() {
    if (censusHoverTimer) {
      clearTimeout(censusHoverTimer)
      censusHoverTimer = null
    }
    censusHoverDue = null
    censusHoverSeq++
    if (censusHover) censusHover = null
  }

  function queueCensusHover(wx, wy, clientX, clientY) {
    if (!hasCensusLayer) {
      clearCensusHover()
      return
    }
    censusHoverDue = { wx, wy, x: clientX, y: clientY }
    if (censusHoverTimer || censusHoverBusy) return
    censusHoverTimer = setTimeout(runCensusHover, 110)
  }

  async function runCensusHover() {
    censusHoverTimer = null
    const req = censusHoverDue
    censusHoverDue = null
    if (!req || !hasCensusLayer) return
    if (censusHoverBusy) {
      censusHoverDue = req
      censusHoverTimer = setTimeout(runCensusHover, 110)
      return
    }
    const level = censusLevel
    const tiled = censusTiled
    censusHoverBusy = true
    const seq = ++censusHoverSeq
    try {
      if (tiled) {
        if (!censusTileManifest || censusTileTooWide) {
          if (seq === censusHoverSeq && censusHover) censusHover = null
          return
        }
        const tileId = censusTileAtPoint(level, req.wx, req.wy)
        if (!tileId) {
          if (seq === censusHoverSeq && censusHover) censusHover = null
          return
        }
        const hit = await api.censusTilePick(level, tileId, req.wx, req.wy)
        if (
          seq !== censusHoverSeq ||
          !hasCensusLayer ||
          censusLevel !== level ||
          !censusTiled
        ) {
          return
        }
        if (hit && hit.feature && Number.isFinite(Number(hit.index))) {
          const idx = Number(hit.index)
          const hid = String(hit.tile || tileId)
          const same =
            censusHover &&
            censusHover.level === level &&
            censusHover.tile === hid &&
            censusHover.index === idx &&
            censusHover.feature?.uid === hit.feature.uid
          censusHover = same
            ? { ...censusHover, x: req.x, y: req.y }
            : { level, tile: hid, index: idx, feature: hit.feature, x: req.x, y: req.y }
        } else if (censusHover) {
          censusHover = null
        }
        return
      }
      const hit = await api.censusPick(level, req.wx, req.wy)
      if (seq !== censusHoverSeq || !hasCensusLayer || censusLevel !== level) return
      if (hit && hit.feature && Number.isFinite(Number(hit.index))) {
        const idx = Number(hit.index)
        const same =
          censusHover &&
          censusHover.level === level &&
          censusHover.index === idx &&
          censusHover.feature?.uid === hit.feature.uid
        censusHover = same
          ? { ...censusHover, x: req.x, y: req.y }
          : { level, index: idx, feature: hit.feature, x: req.x, y: req.y }
      } else if (censusHover) {
        censusHover = null
      }
    } catch {
      if (seq === censusHoverSeq && censusHover) censusHover = null
    } finally {
      censusHoverBusy = false
      if (censusHoverDue && hasCensusLayer && !censusHoverTimer) {
        censusHoverTimer = setTimeout(runCensusHover, 110)
      }
    }
  }

  function pickCensusAt(wx, wy, { seq = null, fit = false, open = true } = {}) {
    const mySeq = seq ?? ++pickSeq
    const level = censusLevel
    if (censusTiled) {
      if (!censusTileManifest) {
        if (mySeq === pickSeq) {
          if (censusTileManifestError) {
            setNotice(`census tiles unavailable — ${censusTileManifestError}`)
          } else if (censusSel || censusDetail) {
            notice = ''
            clearAllSelections(true)
          }
        }
        return
      }
      if (censusTileTooWide) {
        // Tiles are not drawn when zoomed out past the threshold; treat the
        // click as empty so selections clear instead of picking hidden blocks.
        if (mySeq === pickSeq) {
          notice = ''
          clearAllSelections(true)
        }
        return
      }
      const tileId = censusTileAtPoint(level, wx, wy)
      if (!tileId) {
        if (mySeq === pickSeq) {
          notice = ''
          clearAllSelections(true)
        }
        return
      }
      api
        .censusTilePick(level, tileId, wx, wy)
        .then(
          (hit) => {
            if (
              mySeq !== pickSeq ||
              !hasCensusLayer ||
              censusLevel !== level ||
              !censusTiled
            ) {
              return
            }
            notice = ''
            if (hit && hit.feature && Number.isFinite(Number(hit.index))) {
              selectCensusFeature(Number(hit.index), {
                feature: hit.feature,
                fit,
                open,
                tile: String(hit.tile || tileId)
              })
            } else {
              clearAllSelections(true)
            }
          },
          (err) => {
            if (
              mySeq !== pickSeq ||
              !hasCensusLayer ||
              censusLevel !== level ||
              !censusTiled
            ) {
              return
            }
            setNotice(`could not pick census boundary — ${errorText(err)}`)
          }
        )
      return
    }
    api
      .censusPick(level, wx, wy)
      .then(
        (hit) => {
          if (mySeq !== pickSeq || !hasCensusLayer || censusLevel !== level || censusTiled) return
          notice = ''
          if (hit && hit.feature && Number.isFinite(Number(hit.index))) {
            selectCensusFeature(Number(hit.index), { feature: hit.feature, fit, open })
          } else {
            clearAllSelections(true)
          }
        },
        (err) => {
          if (mySeq !== pickSeq || !hasCensusLayer || censusLevel !== level) return
          setNotice(`could not pick census boundary — ${errorText(err)}`)
        }
      )
  }

  function initMap() {
    if (mapUp) return Promise.resolve(map)
    if (!mapInit) {
      if (!map) {
        map = new ElectionMap(canvasEl, {
          onPick: handlePick,
          onHover: handleHover,
          onUserZoom: handleUserZoom,
          onRender: () => {
            const rot = Number.isFinite(map?.view?.rotation) ? map.view.rotation : 0
            const deg = Math.round(((((rot * 180) / Math.PI) % 360 + 360) % 360) * 10) / 10
            if (deg !== mapRotationDeg) mapRotationDeg = deg
            syncTransitView()
            syncCityWaterView()
            scheduleCensusTiles()
            scheduleTiles()
            drawOverlay()
          },
          onError: (message) => {
            mapError = message || ''
            if (message) clearOverlay()
          }
        })
      }
      mapInit = map
        .init()
        .then(() => {
          mapUp = true
          mapError = ''
          applyLayerModes()
          applyBaseLayers()
          return map
        })
        .catch((err) => {
          mapInit = null
          map = null
          throw err
        })
    }
    return mapInit
  }

  async function boot() {
    booting = true
    bootError = ''
    try {
      await initMap()
      applyLayerModes()
      // Shared origin-relative LCC extent (also the basis for zoom clamps).
      map.setExtent(MAP_EXTENT)
      // Fit the initial country view before selecting tile levels so boot
      // requests country tiles only.
      map.fitExtent(currentInsets())

      // The tile catalog is fetched once at boot; land-fill + coastline/lake
      // shores/province borders are the always-on base tile layers. Elections,
      // weather, temperature, transit, census, land-fill-solid, rivers, roads
      // and road labels load only when enabled (or after first paint for
      // persisted base toggles).
      await ensureTileCatalog()
      const man = ensureTileManager()
      const bootBase = [
        'base/land-fill',
        'base/coastline',
        'base/lake-shores',
        'base/province-borders'
      ]
      for (const name of bootBase) {
        setTileActive(name, true)
        if (tileStatus.layers?.[name]?.failed > 0) man.retryLayer(name)
      }
      syncTilesNow()

      if (hasElectionLayer) loadActiveElection()
      if (hasTempLayer) loadTemperature()
      if (hasWeatherLayer) loadWeather({ initial: true })
      if (hasTransitLayer) loadTransitCities()
      if (hasCensusLayer) startCensusLayer()

      // Paint as soon as the visible land-fill tiles are in (the remaining
      // core base layers stream in progressively; their failures never block
      // the map).
      const landRes = await man.waitForLayer('base/land-fill', { timeoutMs: 20000 })
      if (!landRes.ok && (landRes.loaded || 0) === 0) {
        throw new Error(landRes.error || 'land fill tiles unavailable')
      }
      baseReady = true
      applyBaseLayers()
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
      maybeResolveDeepLink()
      maybeApplyTransitPending()
      maybeResolveCensusPending()
      // Non-election views have nothing else critical to paint: persisted-on
      // base toggles may fetch after the first frame. (The election loader
      // triggers this once the ridings fill is painted.)
      if (!hasElectionLayer) {
        requestAnimationFrame(() => scheduleDeferredPrefetches())
      }
    } catch (err) {
      bootError = errorText(err)
    } finally {
      booting = false
    }
  }

  function currentInsets() {
    if (drawerLayout) return { left: 0, right: 0 }
    return { left: leftOpen ? leftW : 0, right: rightOpen ? rightW : 0 }
  }

  /** Fit the uncovered strip (between the open panels) to the given target. */
  function fitTarget(kind, bbox) {
    clearPollHover()
    if (!map || !mapUp) return
    const ins = currentInsets()
    if (kind === 'riding' && bbox) map.fitRiding(bbox, ins)
    else if (kind === 'alert' && bbox) map.fitAlert(bbox, ins)
    else if (kind === 'station' && bbox) map.fitStation(bbox, ins)
    else if (kind === 'census' && bbox) map.fitBbox(bbox, ins, 36)
    else if (kind === 'transit-city' && bbox) map.fitBbox(bbox, ins, 36)
    else if (kind === 'transit-stop' && bbox) map.fitBbox(bbox, ins, 36)
    else if (kind === 'transit-route' && bbox) {
      const city = transitCityById(target?.cityId)
      map.fitBboxMax(bbox, ins, 36, transitFocusWidth(city) * 0.94)
    }
    else if (map.extent) map.fitExtent(ins)
  }

  function refitCurrent() {
    if (!target) return
    fitTarget(target.kind, target.bbox)
  }

  function openLeftPanel() {
    leftOpen = true
    if (drawerLayout) rightOpen = false
  }

  function toggleLeft() {
    leftOpen = !leftOpen
    if (leftOpen && drawerLayout) rightOpen = false
    refitCurrent()
  }

  function toggleRight() {
    rightOpen = !rightOpen
    if (rightOpen && drawerLayout) leftOpen = false
    refitCurrent()
  }

  // --------------------------------------------------------------- elections

  function electionTileNames(eid) {
    return {
      fill: `elections/${eid}/ridings-fill`,
      borders: `elections/${eid}/ridings-borders`
    }
  }

  function deactivateElectionTiles(eid = electionTileEid) {
    if (eid && tileMan) {
      const { fill, borders } = electionTileNames(eid)
      const sf = tileLayerSpec(fill)
      const sb = tileLayerSpec(borders)
      if (sf) tileMan.setLayerActive(fill, false, sf)
      if (sb) tileMan.setLayerActive(borders, false, sb)
    }
    if (!eid || electionTileEid === eid) electionTileEid = null
    map?.clearRidingGeometry()
  }

  /** Load an election: meta document (panel/pick/detail) in parallel with the
   *  ridings fill/borders tile layers. The map paints when meta + the
   *  initially visible fill tiles are in; borders stream in progressively.
   *  Switching elections deactivates and clears the previous election's
   *  tile buffers. */
  async function loadActiveElection() {
    const eid = activeEid
    if (!eid) return
    const seq = ++electionSeq
    electionError = ''
    if (electionTileEid && electionTileEid !== eid) {
      deactivateElectionTiles(electionTileEid)
    }
    if (loadedEid !== eid) {
      loadedEid = null
      map?.clearRidingGeometry()
      drawOverlay()
    }
    electionLoading = true
    const { fill: fillLayer, borders: bordersLayer } = electionTileNames(eid)

    let mp = metaPromises.get(eid)
    if (!mp) {
      mp = api.electionMeta(eid)
      metaPromises.set(eid, mp)
    }
    const metaP = mp.then(
      (doc) => {
        metaPromises.delete(eid)
        return doc
      },
      (err) => {
        metaPromises.delete(eid)
        throw err
      }
    )

    let fillWait = null
    let bordersWait = null
    try {
      await ensureTileCatalog()
      if (seq !== electionSeq || activeEid !== eid) return
      if (electionTileEid && electionTileEid !== eid) {
        deactivateElectionTiles(electionTileEid)
      }
      setTileActive(fillLayer, true)
      setTileActive(bordersLayer, true)
      electionTileEid = eid
      if (tileStatus.layers?.[fillLayer]?.failed > 0) tileMan.retryLayer(fillLayer)
      if (tileStatus.layers?.[bordersLayer]?.failed > 0) tileMan.retryLayer(bordersLayer)
      syncTilesNow()
      fillWait = tileMan.waitForLayer(fillLayer)
      bordersWait = tileMan.waitForLayer(bordersLayer)
    } catch (err) {
      if (seq !== electionSeq || activeEid !== eid) return
      electionLoading = false
      electionError = errorText(err)
      maybeResolveDeepLink()
      scheduleDeferredPrefetches()
      return
    }

    let mdoc = null
    try {
      mdoc = await metaP
      if (seq !== electionSeq || activeEid !== eid) return
      metas = { ...metas, [eid]: mdoc }
    } catch (err) {
      if (seq !== electionSeq || activeEid !== eid) return
      deactivateElectionTiles(eid)
      electionLoading = false
      electionError = errorText(err)
      maybeResolveDeepLink()
      scheduleDeferredPrefetches()
      return
    }

    const fillRes = await fillWait
    if (seq !== electionSeq || activeEid !== eid) return
    if (!fillRes.ok) {
      deactivateElectionTiles(eid)
      electionLoading = false
      electionError = `ridings fill — ${fillRes.error || 'tiles unavailable'}`
      maybeResolveDeepLink()
      scheduleDeferredPrefetches()
      return
    }

    // Land fill + ridings fill tiles + meta are all in.
    loadedEid = eid
    electionLoading = false
    electionError = ''
    maybeResolveDeepLink()
    scheduleDeferredPrefetches()

    bordersWait
      ?.then((bres) => {
        if (seq !== electionSeq || activeEid !== eid || loadedEid !== eid) return
        if (!bres.ok) {
          electionError = `ridings borders — ${bres.error || 'tiles unavailable'}`
        }
      })
      .catch(() => {})
  }

  function retryElection() {
    const eid = activeEid
    if (!eid) return
    metaPromises.delete(eid)
    electionError = ''
    if (tileMan) {
      const { fill, borders } = electionTileNames(eid)
      if (tileMan.isLayerActive(fill)) tileMan.retryLayer(fill)
      if (tileMan.isLayerActive(borders)) tileMan.retryLayer(borders)
    }
    loadActiveElection()
  }

  // ------------------------------------------------------------------- url

  /** Keep the URL in sync with the state (history.replaceState):
   *  ?layers=<ids oldest→newest> when any layer is enabled (omitted when none),
   *  plus ed / alert / station for the (single) active selection. */
  function syncUrl() {
    const url = new URL(window.location.href)
    // Commas in the layers list stay literal (canonical ?layers=a,b).
    const parts = []
    if (enabledLayers.length) {
      parts.push('layers=' + enabledLayers.map((id) => encodeURIComponent(id)).join(','))
    }
    // Transit state: city + one selected item (stop / transit_alert / vehicle);
    // a still-pending deep link keeps its params until it resolves.
    if (hasTransitLayer) {
      let city = transitCityId
      let stop = null
      let talert = null
      let vehicle = null
      let route = null
      if (transitPending) {
        city = transitPending.city || city
        stop = transitPending.stop || null
        talert = transitPending.transit_alert || null
        vehicle = transitPending.vehicle || null
        route = transitPending.route || null
      } else if (transitSel) {
        if (transitSel.kind === 'stop') stop = transitSel.id
        else if (transitSel.kind === 'alert') talert = transitSel.id
        else if (transitSel.kind === 'vehicle') vehicle = transitSel.id
        else if (transitSel.kind === 'route') route = transitSel.id
      }
      if (city) parts.push('city=' + encodeURIComponent(city))
      if (stop) parts.push('stop=' + encodeURIComponent(stop))
      if (talert) parts.push('transit_alert=' + encodeURIComponent(talert))
      if (vehicle) parts.push('vehicle=' + encodeURIComponent(vehicle))
      if (route) parts.push('route=' + encodeURIComponent(route))
    }
    if (selectedEd != null && hasElectionLayer) {
      parts.push('ed=' + encodeURIComponent(String(selectedEd)))
    } else if (alertId != null && hasWeatherLayer) {
      parts.push('alert=' + encodeURIComponent(alertId))
    } else if (tempSelectedId != null && hasTempLayer) {
      parts.push('station=' + encodeURIComponent(tempSelectedId))
    }
    if (hasCensusLayer) {
      parts.push('census_level=' + encodeURIComponent(censusLevel))
      const censusUid = censusTiled ? null : censusPending?.uid || censusSel?.uid
      if (censusUid != null && censusUid !== '') {
        parts.push('census=' + encodeURIComponent(String(censusUid)))
      }
    }
    const query = parts.join('&')
    const next = url.pathname + (query ? `?${query}` : '') + url.hash
    const current = window.location.pathname + window.location.search + window.location.hash
    if (next !== current) window.history.replaceState(null, '', next)
  }

  /** Apply selections from the initial URL once their layer data has loaded
   *  (or failed); normalise the URL afterwards. */
  function maybeResolveDeepLink() {
    if (!pendingLink || !mapUp || !baseReady) return
    const { ed, alert, station } = pendingLink
    // Wait for the enabled layer(s) whose selection is pending.
    if (alert != null && alert !== '' && hasWeatherLayer && !alertsDoc && (weatherLoading || weatherRefreshing)) {
      return
    }
    if (ed != null && ed !== '' && hasElectionLayer && electionLoading) return
    if (station != null && station !== '' && hasTempLayer && !tempStationsDone && !tempError) {
      return
    }
    pendingLink = null
    let applied = false
    if (alert != null && alert !== '' && hasWeatherLayer) {
      applied = selectAlert(alert, { fit: true, open: true })
    } else if (ed != null && ed !== '' && hasElectionLayer) {
      const num = Number(ed)
      if (Number.isFinite(num) && ridingByEd.has(num)) {
        applied = selectRiding(num, { fit: true, open: true })
      }
    } else if (
      station != null &&
      station !== '' &&
      hasTempLayer &&
      tempStationsDone &&
      Array.isArray(tempStations)
    ) {
      applied = selectStation(station, { fit: true, open: true })
    }
    if (!applied) syncUrl()
  }

  // -------------------------------------------------------------- selection

  function dropRidingState() {
    clearPollHover()
    hoverPolls = []
    hoverCenter = null
    pollsDrawn = false
    ridingSeq++
    selectedEd = null
    detail = null
    detailLoading = false
    detailError = ''
    pollInfo = null
    pollsLoading = false
    pollsError = ''
    map?.clearPolls()
    drawOverlay()
  }

  function dropAlertState() {
    alertDetailSeq++
    alertId = null
    alertDetail = null
    drawOverlay()
  }

  function dropTempState() {
    tempSelectedId = null
    clearTempHover()
    drawOverlay()
  }

  function dropTransitState() {
    dropTransitSelectionState()
    transitPending = null
  }

  function clearAllSelections(refit = false) {
    dropRidingState()
    dropAlertState()
    dropTempState()
    dropTransitState()
    dropCensusState()
    clearPollHover()
    clearTempHover()
    if (refit) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
  }

  /** Enable a layer (appended as newest; enabling an election while another is
   *  on swaps it). Returns true when the enabled list changed. */
  function enableLayer(id) {
    if (typeof id !== 'string' || !id) return false
    const kind = kindOfMap(id)
    if (kind === 'basemap') return false
    if (enabledLayers.includes(id)) return false
    const next = [...enabledLayers]
    if (kind === 'election') {
      let hadSelection = false
      if (hasElectionLayer) {
        const oldIdx = next.findIndex((l) => kindOfMap(l) === 'election')
        if (oldIdx >= 0) next.splice(oldIdx, 1)
        hadSelection = selectedEd != null || detail != null || pollsDrawn
        if (hadSelection) dropRidingState()
        loadedEid = null
        deactivateElectionTiles()
        electionLoading = false
        electionError = ''
        electionSeq++
      }
      next.push(id)
      enabledLayers = next
      applyLayerModes()
      loadedEid = null
      electionError = ''
      loadActiveElection()
      if (hadSelection) {
        target = { kind: 'extent', bbox: null }
        fitTarget('extent', null)
      }
    } else {
      next.push(id)
      enabledLayers = next
      applyLayerModes()
      if (kind === 'weather') {
        if (!alertsDoc && !weatherLoading && !weatherRefreshing) loadWeather({ initial: true })
        else if (alertsDoc) reactivateWeatherTiles()
      } else if (kind === 'temperature') {
        loadTemperature()
      } else if (kind === 'transit') {
        loadTransitCities()
      } else if (kind === 'census') {
        startCensusLayer()
      }
    }
    loadStatus()
    syncUrl()
    return true
  }

  /** Disable a layer (removes it from the list; clears only its selection
   *  state and refits the extent when that selection was active; caches and
   *  uploaded geometry stay for a fast re-enable). */
  function disableLayer(id) {
    const idx = enabledLayers.indexOf(id)
    if (idx < 0) return false
    const kind = kindOfMap(id)
    let hadSelection = false
    if (kind === 'election') {
      hadSelection = selectedEd != null || detail != null || pollsDrawn
      dropRidingState()
      electionSeq++
      loadedEid = null
      electionLoading = false
      electionError = ''
      deactivateElectionTiles()
    } else if (kind === 'weather') {
      hadSelection = alertId != null
      weatherSeq++
      weatherLoading = false
      weatherRefreshing = false
      weatherPreparing = false
      ensureTileManager()
      setTileActive('weather/fill', false)
      setTileActive('weather/borders', false)
      dropAlertState()
    } else if (kind === 'temperature') {
      hadSelection = tempSelectedId != null
      tempSeq++
      tempLoading = false
      tempRefreshing = false
      tempPreparing = false
      tempRefreshError = ''
      tempFieldLoading = false
      tempStationsLoading = false
      // Stop requesting tiles while disabled; keep flags so re-enabling
      // reactivates the cached fields without refetching the summary.
      if (tileMan) {
        tileMan.setLayerActive(TEMP_LOW_TILE, false, tileLayerSpec(TEMP_LOW_TILE))
        tileMan.setLayerActive(TEMP_FULL_TILE, false, tileLayerSpec(TEMP_FULL_TILE))
      }
      // Keep the session cache reusable: if stations from an earlier load are
      // still held, re-enabling must render them without refetching.
      tempStationsDone = !!tempDoc && Array.isArray(tempStations)
      dropTempState()
    } else if (kind === 'transit') {
      hadSelection = false // keep the current view; clearing a transit selection must not zoom out
      disableTransitLayer()
    } else if (kind === 'census') {
      hadSelection = censusSel != null
      censusStartSeq++
      censusBordersSeq++
      dropCensusState()
      clearCensusHover()
      if (censusTileLayerActive) {
        const spec = tileLayerSpec(censusTileLayerActive)
        if (tileMan && spec) tileMan.setLayerActive(censusTileLayerActive, false, spec)
        censusTileLayerActive = null
      }
      map?.clearTileBuffers('censusBorder')
      censusFeaturesPromises.clear()
      censusFeaturePromises.clear()
      censusBordersLevel = null
      censusBordersLoading = false
      censusBordersError = ''
      censusFeaturesLoading = false
      censusFeaturesError = ''
      censusTiled = false
      censusTileManifest = null
      censusTileManifestLoading = false
      censusTileManifestError = ''
      censusTileTooWide = false
      censusTileWanted = new Set()
      censusTileWantedKeys = new Set()
      censusTileQueue = []
      censusTileFetching.clear()
      censusTileUploaded.clear()
      censusTileState.clear()
      censusTileWantedCount = 0
      censusTileLoadingCount = 0
      censusTileErrorCount = 0
      censusTileErrorText = ''
      if (censusTileTimer) {
        clearTimeout(censusTileTimer)
        censusTileTimer = null
      }
      map?.clearCensusBorders()
      map?.clearCensusTiles()
    }
    enabledLayers = enabledLayers.filter((l) => l !== id)
    applyLayerModes()
    if (hadSelection) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
    return true
  }

  function toggleLayer(id) {
    if (typeof id !== 'string' || !id) return false
    const kind = kindOfMap(id)
    if (kind === 'basemap') return false
    return enabledLayers.includes(id) ? disableLayer(id) : enableLayer(id)
  }

  /** Right-panel MAP toggle: on narrow/drawer layouts the SYSTEM drawer closes
   *  after a toggle so the map is visible again. */
  function handleToggleLayer(id) {
    const ok = toggleLayer(id)
    if (ok && drawerLayout) rightOpen = false
    return ok
  }

  /** Clear the current selection and fit all of Canada in the uncovered strip. */
  function resetView() {
    pendingLink = null
    pickSeq++
    clearAllSelections(false)
    target = { kind: 'extent', bbox: null }
    map?.resetRotation()
    mapRotationDeg = 0
    autoCensusArmed = true
    fitTarget('extent', null)
    syncUrl()
  }

  /** Snap to north-up without changing centre, zoom, selections or data. */
  function resetMapRotation() {
    if (!map || !mapUp) return
    map.resetRotation()
    mapRotationDeg = 0
    drawOverlay()
  }

  /** Map click (not drag). Priority: transit marker hit → census boundary
   *  pick when census is the most recent enabled layer → temperature station
   *  dot → election /api/pick riding → weather /api/pick alerts → census
   *  fallback when enabled → clear selection. */
  function handlePick(wx, wy) {
    // 0. Transit marker hit first when the transit layer is enabled.
    if (hasTransitLayer) {
      const th = transitHitAt(wx, wy, 12)
      if (th) {
        pickSeq++
        transitPending = null
        if (th.kind === 'vehicle') selectTransitVehicle(th.cityId, th.data, { open: true })
        else if (th.kind === 'stop') selectTransitStop(th.cityId, th.data, { fit: false, open: true })
        else if (th.kind === 'alert') selectTransitAlert(th.cityId, th.id, { open: true })
        else if (th.kind === 'route') selectTransitRoute(th.cityId, th.data, { fit: false, open: true })
        return
      }
    }
    // 1. Census is the most recently enabled layer: census pick takes
    //    precedence over station/election/weather picks.
    if (hasCensusLayer && newestKind === 'census') {
      const seq = ++pickSeq
      pickCensusAt(wx, wy, { seq, fit: false, open: true })
      return
    }
    // 2. Station dot (≤10 px) when temperature is enabled.
    if (hasTempLayer) {
      const hit = stationAtWorld(wx, wy, 10)
      if (hit) {
        pickSeq++
        selectStation(hit.id, { fit: true, open: true })
        return
      }
    }
    // 3. Election layer enabled: pick a riding; fall back to census on a miss.
    if (hasElectionLayer) {
      if (electionLoading || !meta || loadedEid !== activeEid) return
      const eid = activeEid
      const seq = ++pickSeq
      api
        .pick(wx, wy, eid)
        .then(
          (hit) => {
            if (seq !== pickSeq || !hasElectionLayer || activeEid !== eid) return
            notice = ''
            if (hit?.riding != null) selectRiding(hit.riding, { fit: true, open: true })
            else if (hasCensusLayer) pickCensusAt(wx, wy, { seq, fit: false, open: true })
            else clearAllSelections(true)
          },
          (err) => {
            if (seq !== pickSeq || activeEid !== eid) return
            if (hasCensusLayer) pickCensusAt(wx, wy, { seq, fit: false, open: true })
            else setNotice(`could not pick location — ${errorText(err)}`)
          }
        )
      return
    }
    // 4. Weather alerts only: /api/pick alerts; fall back to census on a miss.
    if (hasWeatherLayer) {
      const seq = ++pickSeq
      api
        .pick(wx, wy)
        .then(
          (hit) => {
            if (seq !== pickSeq || hasElectionLayer || !hasWeatherLayer) return
            notice = ''
            const ids = Array.isArray(hit?.alerts) ? hit.alerts : []
            if (ids.length) selectAlert(ids[0], { fit: true, open: true })
            else if (hasCensusLayer) pickCensusAt(wx, wy, { seq, fit: false, open: true })
            else clearAllSelections(true)
          },
          (err) => {
            if (seq !== pickSeq || hasElectionLayer) return
            if (hasCensusLayer) pickCensusAt(wx, wy, { seq, fit: false, open: true })
            else setNotice(`could not pick location — ${errorText(err)}`)
          }
        )
      return
    }
    // 5. Census fallback when enabled (not the newest layer, no higher pick).
    if (hasCensusLayer) {
      const seq = ++pickSeq
      pickCensusAt(wx, wy, { seq, fit: false, open: true })
      return
    }
    // 6. Temperature only without a station hit, or no layers: clear.
    pickSeq++
    clearAllSelections(true)
  }

  // --------------------------------------------------------- poll tooltip

  function clearPollHover() {
    if (hoverPoll !== null) hoverPoll = null
    if (hoveredPoll !== null) {
      hoveredPoll = null
      drawOverlay()
    }
  }

  /** Called by the map (rAF-throttled) with map-space coordinates while the
   *  pointer moves over the canvas, or null when it leaves / drags / zooms.
   *  Station dots (temperature) and transit markers take priority; otherwise
   *  the census throttled pick shows a feature tooltip when census is enabled;
   *  poll hover (selected riding) still works. */
  function handleHover(wx, wy, clientX, clientY) {
    if (wx == null) {
      clearPollHover()
      clearTempHover()
      transitHover = null
      clearCensusHover()
      return
    }
    if (hasTempLayer) {
      const st = stationAtWorld(wx, wy, 10)
      if (st) {
        clearPollHover()
        transitHover = null
        clearCensusHover()
        if (st !== tempHover) {
          tempHover = st
          drawOverlay()
        }
        tempHoverPos = { x: clientX, y: clientY }
        return
      }
      clearTempHover()
    }
    if (hasTransitLayer) {
      const th = transitHitAt(wx, wy, 11)
      if (th) {
        clearPollHover()
        clearCensusHover()
        let data = th.data
        if (th.kind === 'route') {
          data = {
            ...th.data,
            vehicle_count: routeVehicleCount(
              transitState[th.cityId]?.vehicles?.vehicles,
              th.id
            )
          }
        }
        transitHover = { kind: th.kind, data, cityId: th.cityId, x: clientX, y: clientY }
        return
      }
      if (transitHover) transitHover = null
    }
    if (
      hasElectionLayer &&
      selectedEd != null &&
      pollsDrawn &&
      hoverPolls.length &&
      hoverCenter
    ) {
      const hit = pollAt(hoverPolls, hoverCenter[0], hoverCenter[1], wx, wy)
      if (hit) {
        clearCensusHover()
        if (hit !== hoveredPoll) {
          hoveredPoll = hit
          hoverPoll = hit
          drawOverlay()
        }
        hoverPos = { x: clientX, y: clientY }
        return
      }
    }
    clearPollHover()
    if (hasCensusLayer) queueCensusHover(wx, wy, clientX, clientY)
    else clearCensusHover()
  }

  // --------------------------------------------------------- riding detail

  function selectRiding(ed, { fit = true, open = true } = {}) {
    const eid = activeEid
    if (!hasElectionLayer || !eid || !meta || loadedEid !== eid) return false
    const num = Number(ed)
    const entry = ridingByEd.get(num)
    if (!entry) {
      if (!pendingLink) setNotice(`unknown riding ED ${ed}`)
      return false
    }
    transitPending = null
    if (transitSel != null) dropTransitSelectionState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    if (selectedEd === num) {
      // Re-selecting the selected riding re-centres it without refetching.
      if (fit) {
        target = { kind: 'riding', bbox: detail?.bbox ?? entry.bbox }
        fitTarget('riding', target.bbox)
      }
      if (open && !leftOpen) {
        openLeftPanel()
        refitCurrent()
      }
      return true
    }

    // Single selection focus across layers: clear alert + station selections.
    if (alertId != null) dropAlertState()
    if (tempSelectedId != null) dropTempState()
    clearPollHover()
    hoverPolls = []
    hoverCenter = null
    pollsDrawn = false
    const seq = ++ridingSeq
    selectedEd = num
    detail = null
    detailError = ''
    detailLoading = true
    pollInfo = null
    pollsError = ''
    pollsLoading = entry.has_polls !== false
    map?.clearPolls()
    drawOverlay()
    if (open) openLeftPanel()
    target = { kind: 'riding', bbox: entry.bbox }
    if (fit) fitTarget('riding', entry.bbox)
    syncUrl()

    loadRiding(eid, num, entry, seq)
    return true
  }

  async function loadRiding(eid, ed, entry, seq) {
    const alive = () => seq === ridingSeq && activeEid === eid
    // Official results for the riding (also carries the rings for the outline).
    try {
      const doc = await api.riding(eid, ed)
      if (!alive()) return
      detail = doc
      detailLoading = false
      drawOverlay()
      if (target?.kind === 'riding') target = { kind: 'riding', bbox: doc.bbox ?? entry.bbox }
    } catch (err) {
      if (!alive()) return
      detailError = errorText(err)
      detailLoading = false
    }

    if (entry.has_polls === false) {
      pollsLoading = false
      return
    }

    // Polling-division metadata (winners + per-poll hover data) then the
    // binary geometry. Hover is only enabled once both are drawn.
    let pollDoc = null
    try {
      pollDoc = await api.polls(eid, ed)
      if (!alive()) return
      pollInfo = pollDoc
    } catch (err) {
      if (!alive()) return
      pollsError = errorText(err)
      pollsLoading = false
      return
    }

    try {
      const [fill, borders] = await Promise.all([
        api.pollFill(eid, ed, pollDoc.fill_url),
        api.pollBorders(eid, ed, pollDoc.borders_url)
      ])
      if (!alive()) return
      map?.setPollGeometry(fill, borders, pollDoc.center)
      hoverPolls = Array.isArray(pollDoc.polls) ? pollDoc.polls : []
      hoverCenter = Array.isArray(pollDoc.center) ? pollDoc.center : null
      pollsDrawn = true
    } catch (err) {
      if (!alive()) return
      pollsError = errorText(err)
      hoverPolls = []
      hoverCenter = null
      pollsDrawn = false
      clearPollHover()
    } finally {
      if (alive()) pollsLoading = false
    }
  }

  function retryRiding() {
    const eid = activeEid
    if (!hasElectionLayer || !eid || selectedEd == null) return
    const entry = ridingByEd.get(selectedEd)
    if (!entry) return
    clearPollHover()
    hoverPolls = []
    hoverCenter = null
    pollsDrawn = false
    const seq = ++ridingSeq
    detail = null
    detailError = ''
    detailLoading = true
    pollInfo = null
    pollsError = ''
    pollsLoading = entry.has_polls !== false
    map?.clearPolls()
    drawOverlay()
    loadRiding(eid, selectedEd, entry, seq)
  }

  function clearRiding({ refit = true } = {}) {
    dropRidingState()
    if (refit) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
  }

  // --------------------------------------------------------------- weather

  async function loadStatus() {
    const seq = ++statusSeq
    statusLoading = true
    try {
      const doc = await api.status()
      if (seq !== statusSeq) return
      statusDoc = doc
      statusError = ''
    } catch (err) {
      if (seq !== statusSeq) return
      statusError = `status — ${errorText(err)}`
    } finally {
      if (seq === statusSeq) statusLoading = false
    }
  }

  function alertDetailUrl(id) {
    const a = alertsDoc?.alerts?.find((x) => x.id === id)
    return a?.detail_url || `/api/weather/alerts/${encodeURIComponent(id)}`
  }

  /** Load (or reuse cached) full detail for an alert: text + rings. A stale
   *  response for a previously selected alert is ignored. */
  async function loadAlertDetail(id, { force = false } = {}) {
    if (!id || !hasWeatherLayer) return
    const summary = alertsDoc?.alerts?.find((a) => a.id === id) || null
    // Old-style inline doc (pre-split): text + rings already on the summary.
    if (
      summary &&
      !summary.detail_url &&
      (Array.isArray(summary.rings) || typeof summary.text_en === 'string')
    ) {
      alertDetailCache.set(id, summary)
      alertDetailSeq++
      if (alertId === id) {
        alertDetail = { id, loading: false, error: '', data: summary }
        drawOverlay()
      }
      return
    }
    if (!force) {
      const cached = alertDetailCache.get(id)
      if (cached) {
        alertDetailSeq++
        if (alertId === id) {
          alertDetail = { id, loading: false, error: '', data: cached }
          drawOverlay()
        }
        return
      }
    }
    const seq = ++alertDetailSeq
    alertDetail = { id, loading: true, error: '', data: null }
    drawOverlay()
    let p = !force ? alertDetailPromises.get(id) : null
    if (!p) {
      p = withLoadingRetry(() => api.alertDetailMeta(alertDetailUrl(id)), {
        retry503: true,
        cancelled: () => !hasWeatherLayer
      }).then((res) => {
        alertDetailCache.set(id, res.doc)
        return res.doc
      })
      alertDetailPromises.set(id, p)
      p.then(
        () => {
          if (alertDetailPromises.get(id) === p) alertDetailPromises.delete(id)
        },
        () => {
          if (alertDetailPromises.get(id) === p) alertDetailPromises.delete(id)
        }
      )
    }
    try {
      const full = await p
      if (seq !== alertDetailSeq || alertId !== id) return
      alertDetail = { id, loading: false, error: '', data: full }
      drawOverlay()
    } catch (err) {
      if (err?.cancelled || seq !== alertDetailSeq || alertId !== id) return
      alertDetail = { id, loading: false, error: errorText(err), data: null }
      drawOverlay()
    }
  }

  function retryAlertDetail() {
    if (alertId != null) loadAlertDetail(alertId, { force: true })
  }

  /** Apply a fresh weather summary doc (initial load or after a refresh):
   *  details are invalidated, the selected alert is kept/refetched or cleared,
   *  and deep links are resolved once the list is usable. */
  function applyWeatherDoc(doc) {
    alertDetailCache.clear()
    alertDetailPromises.clear()
    alertsDoc = doc
    if (alertId != null) {
      const match = doc?.alerts?.find((a) => a.id === alertId)
      if (match) {
        if (target?.kind === 'alert') target = { kind: 'alert', bbox: match.bbox }
        loadAlertDetail(alertId, { force: true })
      } else {
        // The selected alert disappeared from the new feed.
        dropAlertState()
        if (target?.kind === 'alert') {
          target = { kind: 'extent', bbox: null }
          fitTarget('extent', null)
        }
        syncUrl()
      }
    }
    drawOverlay()
    maybeResolveDeepLink()
  }

  const WEATHER_TILE_LAYERS = ['weather/fill', 'weather/borders']

  async function waitWeatherGeometry(seq, names = WEATHER_TILE_LAYERS) {
    const results = await Promise.all(names.map((n) => tileMan.waitForLayer(n)))
    if (seq !== weatherSeq) {
      return { ok: false, cancelled: true, err: cancelError() }
    }
    const bad = results.find((r) => !r.ok)
    if (bad) {
      const err = new Error(bad.error || 'weather tiles unavailable')
      if (bad.cancelled) err.cancelled = true
      return { ok: false, err }
    }
    return { ok: true }
  }

  async function startWeatherGeometry(seq) {
    try {
      await ensureTileCatalog()
      if (seq !== weatherSeq || !hasWeatherLayer) {
        return { ok: false, cancelled: true, err: cancelError() }
      }
      setTileActive('weather/fill', true)
      setTileActive('weather/borders', true)
      if (tileStatus.layers?.['weather/fill']?.failed > 0) tileMan.retryLayer('weather/fill')
      if (tileStatus.layers?.['weather/borders']?.failed > 0) tileMan.retryLayer('weather/borders')
      syncTilesNow()
      return await waitWeatherGeometry(seq)
    } catch (err) {
      return { ok: false, err }
    }
  }

  /** Explicit refresh: reload the catalog (cache-busted), bump the weather
   *  tile layer cache-busting versions, clear JS/browser-cached tiles and
   *  refetch the visible tiles. */
  async function refreshWeatherGeometry(seq) {
    try {
      const man = ensureTileManager()
      try {
        await man.ensureCatalog({ force: true })
      } catch (err) {
        if (!man.catalog) return { ok: false, err }
      }
      if (seq !== weatherSeq || !hasWeatherLayer) {
        return { ok: false, cancelled: true, err: cancelError() }
      }
      if (!man.isLayerActive('weather/fill')) setTileActive('weather/fill', true)
      if (!man.isLayerActive('weather/borders')) setTileActive('weather/borders', true)
      man.refreshLayers(WEATHER_TILE_LAYERS)
      syncTilesNow()
      return await waitWeatherGeometry(seq)
    } catch (err) {
      return { ok: false, err }
    }
  }

  /** Re-enable the weather tile layers after the layer was disabled (the
   *  alerts summary document is already cached). */
  async function reactivateWeatherTiles() {
    if (!hasWeatherLayer) return
    try {
      await ensureTileCatalog()
      if (!hasWeatherLayer) return
      weatherError = ''
      setTileActive('weather/fill', true)
      setTileActive('weather/borders', true)
      if (tileStatus.layers?.['weather/fill']?.failed > 0) tileMan.retryLayer('weather/fill')
      if (tileStatus.layers?.['weather/borders']?.failed > 0) tileMan.retryLayer('weather/borders')
      syncTilesNow()
      applyLayerModes()
    } catch (err) {
      weatherError = `weather geometry — ${errorText(err)}`
    }
  }

  async function applyWeatherGeometry(geo, seq) {
    if (seq !== weatherSeq) return
    if (!geo.ok) {
      if (!geo.err?.cancelled && !geo.cancelled) {
        weatherError = `weather geometry — ${errorText(geo.err)}`
      }
      return
    }
    try {
      await initMap()
      if (seq !== weatherSeq) return
      if (mapUp) {
        weatherError = ''
        applyLayerModes()
      }
    } catch {
      // Map boot failure is reported in the map banner; the alert list
      // itself keeps working without the map.
    }
  }

  async function loadWeather({ refresh = false, initial = false } = {}) {
    if (refresh) {
      if (!alertsDoc) return loadWeather({ initial: true })
      // A failed weather geometry can be retried directly against its tile
      // layers (auto retry already ran once; this is the manual retry path).
      if (
        weatherError &&
        /^weather geometry/i.test(weatherError) &&
        !weatherRefreshing
      ) {
        const seq = ++weatherSeq
        weatherRefreshing = true
        weatherError = ''
        if (tileMan) {
          for (const name of WEATHER_TILE_LAYERS) {
            if (tileMan.isLayerActive(name)) tileMan.retryLayer(name)
          }
        }
        const geo = await startWeatherGeometry(seq)
        if (seq !== weatherSeq) return
        await applyWeatherGeometry(geo, seq)
        if (seq !== weatherSeq) return
        weatherRefreshing = false
        loadStatus()
        return
      }
      return runWeatherRefresh()
    }
    if (weatherLoading || weatherRefreshing) return
    const seq = ++weatherSeq
    if (initial) weatherLoading = true
    weatherRefreshing = true
    weatherError = ''
    weatherPreparing = false

    // Geometry starts in parallel with the summary list; geometry failure
    // never blocks the list.
    const geoPromise = startWeatherGeometry(seq)

    const finish = () => {
      if (seq !== weatherSeq) return
      weatherLoading = false
      weatherRefreshing = false
      weatherPreparing = false
      if (initial) {
        maybeResolveDeepLink()
      } else {
        // Keep the system panel's data-source rows in step with the cache.
        loadStatus()
      }
    }

    let meta = null
    try {
      meta = await withLoadingRetry(() => api.alertsMeta(false), {
        retry503: true,
        cancelled: () => seq !== weatherSeq,
        onPreparing: (p) => {
          if (seq === weatherSeq) weatherPreparing = p
        }
      })
    } catch (err) {
      if (seq !== weatherSeq || err?.cancelled) return
      weatherPreparing = false
      weatherError = `weather alerts — ${errorText(err)}`
      finish()
      return
    }
    if (seq !== weatherSeq) return
    weatherPreparing = false
    weatherGeneration = meta.generation || null
    applyWeatherDoc(meta.doc)

    const geo = await geoPromise
    if (seq !== weatherSeq) return
    await applyWeatherGeometry(geo, seq)
    if (seq !== weatherSeq) return
    finish()
  }

  /** Explicit REFRESH (non-blocking backend): `?refresh=1` triggers the worker
   *  and returns the current payload immediately; poll normal GETs until a new
   *  X-Data-Generation (or fetched_at fallback) lands, then reload list +
   *  geometry + selected detail. Keeps the old data on timeout with an inline
   *  error/retry. */
  async function runWeatherRefresh() {
    if (weatherRefreshing) return
    const seq = ++weatherSeq
    weatherRefreshing = true
    weatherError = ''
    weatherPreparing = false
    const baselineGen = weatherGeneration
    const baselineStamp = alertsDoc?.fetched_at || null
    let triggerGen = null
    try {
      const trig = await api.alertsMeta(true)
      triggerGen = trig.generation || null
    } catch (err) {
      if (seq !== weatherSeq) return
      weatherRefreshing = false
      weatherError = `weather alerts refresh — ${errorText(err)}`
      return
    }
    if (seq !== weatherSeq) return
    const baseline = baselineGen || triggerGen || baselineStamp
    const start = Date.now()
    let changed = false
    let freshMeta = null
    while (Date.now() - start < REFRESH_TIMEOUT_MS) {
      await sleepMs(REFRESH_POLL_MS)
      if (seq !== weatherSeq) return
      if (!hasWeatherLayer) {
        weatherRefreshing = false
        return
      }
      try {
        const res = await api.alertsMeta(false)
        if (seq !== weatherSeq) return
        const gen = res.generation || null
        const stamp = res.doc?.fetched_at || null
        const target = gen || stamp
        if (target && (baseline == null || target !== baseline)) {
          changed = true
          freshMeta = res
          break
        }
      } catch {
        // transient/loading responses: keep polling until the timeout
      }
    }
    if (seq !== weatherSeq) return
    if (!changed) {
      weatherRefreshing = false
      weatherError = 'weather alerts refresh timed out — still showing previous data'
      return
    }
    weatherGeneration = freshMeta.generation || weatherGeneration
    applyWeatherDoc(freshMeta.doc)
    const geoPromise = refreshWeatherGeometry(seq)
    const geo = await geoPromise
    if (seq !== weatherSeq) return
    await applyWeatherGeometry(geo, seq)
    if (seq !== weatherSeq) return
    weatherRefreshing = false
    loadStatus()
  }

  function selectAlert(id, { fit = true, open = true } = {}) {
    if (!hasWeatherLayer || !alertsDoc) return false
    const alert = alertsDoc.alerts.find((a) => a.id === id)
    if (!alert) return false
    transitPending = null
    // Single selection focus across layers: clear riding + station selections.
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (tempSelectedId != null) dropTempState()
    if (transitSel != null) dropTransitSelectionState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    if (alertId === id) {
      loadAlertDetail(id)
      if (fit) {
        target = { kind: 'alert', bbox: alert.bbox }
        fitTarget('alert', target.bbox)
      }
      if (open && !leftOpen) {
        openLeftPanel()
        refitCurrent()
      }
      return true
    }
    alertId = id
    loadAlertDetail(id)
    drawOverlay()
    if (open) openLeftPanel()
    target = { kind: 'alert', bbox: alert.bbox }
    if (fit) fitTarget('alert', alert.bbox)
    syncUrl()
    return true
  }

  /** Clicking an alert row selects it; clicking the selected row again clears it. */
  function handleAlertRow(id) {
    if (alertId === id) clearAlert()
    else selectAlert(id, { fit: true, open: true })
  }

  function clearAlert({ refit = true } = {}) {
    if (alertId == null) return
    dropAlertState()
    if (refit) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
  }

  // ------------------------------------------------------------- temperature

  function clearTempHover() {
    if (tempHover !== null) {
      tempHover = null
      drawOverlay()
    }
  }

  /** Nearest temperature station within `maxCssPx` CSS pixels of a map-space
   *  point (hover tooltip + click selection), or null. Only available once the
   *  stations stage has landed. */
  function stationAtWorld(wx, wy, maxCssPx = 10) {
    const stations = tempStations
    if (!map || !Array.isArray(stations) || !stations.length) return null
    const scale = map.view?.scale
    const dpr = map.dpr || 1
    if (!(scale > 0)) return null
    // Screen-pixel radius in map metres: rotation preserves distances, so a
    // world-space nearest search is exact for every view rotation.
    const maxD = (maxCssPx * dpr) / scale
    const maxD2 = maxD * maxD
    let best = null
    let bestD = maxD2
    for (let i = 0; i < stations.length; i++) {
      const st = stations[i]
      if (!Number.isFinite(st?.x) || !Number.isFinite(st?.y)) continue
      const dx = st.x - wx
      const dy = st.y - wy
      const d = dx * dx + dy * dy
      if (d <= bestD) {
        bestD = d
        best = st
      }
    }
    return best
  }

  function stationBbox(st) {
    const r = 250000 // 500 km square around the station
    return [st.x - r, st.y - r, st.x + r, st.y + r]
  }

  /** A refreshed stations list may have dropped the selected station. */
  function tempValidateSelection() {
    if (tempSelectedId == null) return
    if (Array.isArray(tempStations) && tempStations.some((s) => s.id === tempSelectedId)) return
    tempSelectedId = null
    clearTempHover()
    if (target?.kind === 'station') {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
  }

  /** Load one temperature tile layer (coarse fill-low or full fill) and wait
   *  for its visible tiles to settle; a newer temp sequence cancels. */
  async function loadTempTileLayer(kind, seq) {
    if (!hasTempLayer || seq !== tempSeq) return { ok: false, cancelled: true }
    try {
      await ensureTileCatalog()
      if (!hasTempLayer || seq !== tempSeq) return { ok: false, cancelled: true }
      if (!mapUp) await initMap()
      if (seq !== tempSeq) return { ok: false, cancelled: true }
      const name = kind === 'low' ? TEMP_LOW_TILE : TEMP_FULL_TILE
      setTileActive(name, true)
      syncTilesNow()
      const res = await tileMan.waitForLayer(name)
      if (seq !== tempSeq) return { ok: false, cancelled: true }
      if (!res.ok) {
        const err = new Error(
          res.error ||
            `${kind === 'low' ? 'coarse' : 'detailed'} temperature tiles unavailable`
        )
        if (res.cancelled) err.cancelled = true
        return { ok: false, err, cancelled: !!res.cancelled }
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, err, cancelled: !!err?.cancelled }
    }
  }

  function tempApplyLoaded(kind, seq) {
    if (seq !== tempSeq) return
    if (kind === 'low') {
      tempLowLoaded = true
      if (tempAppliedKind !== 'full' || tempAppliedSeq !== seq) {
        tempAppliedKind = 'low'
        tempAppliedSeq = seq
      }
    } else {
      tempFullLoaded = true
      tempAppliedKind = 'full'
      tempAppliedSeq = seq
    }
    if (hasTempLayer) applyLayerModes()
  }

  function tempFieldFailureNotice(err) {
    const msg = errorText(err)
    if (tempAppliedKind && tempAppliedSeq === tempSeq) {
      tempFieldNotice = `detailed field unavailable — showing coarse field (${msg})`
    } else {
      tempFieldNotice = `temperature field unavailable — ${msg}`
    }
  }

  function applyTempStations(stationsDoc, summary, seq) {
    if (seq !== tempSeq) return
    const list = Array.isArray(stationsDoc?.stations)
      ? stationsDoc.stations
      : Array.isArray(stationsDoc)
        ? stationsDoc
        : []
    tempStations = list
    tempStationsLoading = false
    tempStationsDone = true
    tempStationsError = ''
    tempValidateSelection()
    maybeResolveDeepLink()
    drawOverlay()
  }

  function tempStationsFailure(err, seq) {
    if (seq !== tempSeq) return
    tempStationsLoading = false
    tempStationsDone = true
    tempStationsError = errorText(err)
    maybeResolveDeepLink()
    drawOverlay()
  }

  /** Initial staged load (lazy on first enable / deep link): summary + coarse
   *  tile layer in parallel → stations → full-res tile layer. Each stage
   *  renders as it lands. Cold caches (503 cache unavailable) auto-retry ~1 s
   *  with a preparing line for up to ~55 s before showing the existing
   *  error/retry. */
  async function loadTemperature({ refresh = false } = {}) {
    if (refresh) {
      if (!tempDoc) {
        // retry after a cold/initial failure: run the initial staged load again
        tempError = ''
        tempRefreshError = ''
      } else {
        return runTempRefresh('explicit')
      }
    }
    if (tempLoading || tempRefreshing) return
    if (tempDoc && tempStationsDone && tempStations !== null) {
      // Cached session: reactivate the already-loaded tile layers and repaint.
      if (hasTempLayer && mapUp && map) {
        if (tempLowLoaded) setTileActive(TEMP_LOW_TILE, true)
        if (tempFullLoaded) setTileActive(TEMP_FULL_TILE, true)
        syncTilesNow()
        applyLayerModes()
        if (!tempLowLoaded && !tempFullLoaded) retryTempField()
      }
      return
    }
    if (tempStationsDone && tempStationsError) {
      retryTempStations()
      return
    }
    const seq = ++tempSeq
    tempLoading = true
    tempPreparing = false
    tempError = ''
    tempRefreshError = ''
    tempFieldNotice = ''
    tempFieldLoading = false
    tempStationsError = ''
    tempStationsLoading = true
    tempStationsDone = false

    // Stage 1: cheap summary + coarse fill-low tile layer in parallel.
    const lowP = loadTempTileLayer('low', seq)
    let summaryMeta
    try {
      summaryMeta = await withLoadingRetry(() => api.temperatureMeta(false), {
        retry503: true,
        cancelled: () => seq !== tempSeq,
        onPreparing: (p) => {
          if (seq === tempSeq) tempPreparing = p
        }
      })
    } catch (err) {
      if (seq !== tempSeq || err?.cancelled) return
      tempPreparing = false
      tempError = `temperature — ${errorText(err)}`
      tempLoading = false
      tempStationsLoading = false
      if (tileMan) {
        tileMan.setLayerActive(TEMP_LOW_TILE, false, tileLayerSpec(TEMP_LOW_TILE))
      }
      tempLowLoaded = false
      maybeResolveDeepLink()
      return
    }
    if (seq !== tempSeq) return
    tempPreparing = false
    tempGeneration = summaryMeta.generation || null
    const summary = summaryMeta.doc
    tempDoc = summary
    drawOverlay()

    const legacy = Array.isArray(summary.stations) && !summary.stations_url
    if (legacy) {
      // Older single-doc backend: stations arrive inline, full fill only.
      applyTempStations(summary, summary, seq)
    }

    const lowRes = await lowP
    if (seq !== tempSeq) return
    if (legacy) {
      if (tileMan?.isLayerActive(TEMP_LOW_TILE)) {
        tileMan.setLayerActive(TEMP_LOW_TILE, false, tileLayerSpec(TEMP_LOW_TILE))
      }
      tempLowLoaded = false
    } else if (lowRes.ok) {
      tempApplyLoaded('low', seq)
    } else if (!lowRes.cancelled) {
      tempFieldLoading = true
    }

    // Stage 2 & 3: stations + full-res fill tiles in parallel.
    const stationsP = legacy
      ? null
      : withLoadingRetry(
          () => api.temperatureStationsMeta(summary.stations_url || '/api/temperature/stations'),
          { retry503: true, cancelled: () => seq !== tempSeq }
        ).then(
          (res) => ({ ok: true, doc: res.doc }),
          (err) => ({ ok: false, err })
        )
    const fullP = loadTempTileLayer('full', seq)
    if (stationsP) {
      stationsP.then((res) => {
        if (seq !== tempSeq) return
        if (res.ok) applyTempStations(res.doc, summary, seq)
        else if (!res.err?.cancelled) tempStationsFailure(res.err, seq)
      })
    }
    const fullRes = await fullP
    if (seq !== tempSeq) return
    if (fullRes.ok) {
      tempFieldNotice = ''
      tempFieldLoading = false
      tempApplyLoaded('full', seq)
    } else if (!fullRes.cancelled) {
      tempFieldLoading = false
      tempFieldFailureNotice(fullRes.err)
    }
    if (stationsP) await stationsP
    if (seq !== tempSeq) return
    tempStationsLoading = false
    tempLoading = false
    if (pendingLink) maybeResolveDeepLink()
    // Stale-while-revalidate: the cached summary was served immediately; once
    // the cached stages are on screen, quietly refresh in the background.
    if (summary.stale === true) kickTempAutoRefresh()
  }

  /** Kick a quiet background SWR refresh (only if no refresh is running). */
  function kickTempAutoRefresh() {
    if (!hasTempLayer || tempRefreshInflight) return
    runTempRefresh('auto')
  }

  /** Shared refresh entry point (explicit REFRESH button + background SWR).
   *  If the user clicks REFRESH while a background refresh is in flight we
   *  await/reuse it instead of firing a second refresh trigger. */
  async function runTempRefresh(kind) {
    const explicit = kind === 'explicit'
    if (explicit) {
      if (tempRefreshing) return
      if (tempRefreshInflight) {
        tempRefreshing = true
        try {
          await tempRefreshInflight
        } finally {
          tempRefreshing = false
          loadStatus()
        }
        return
      }
    } else if (tempRefreshInflight) {
      return
    }
    const p = doTempRefresh(kind)
    tempRefreshInflight = p
    try {
      await p
    } finally {
      if (tempRefreshInflight === p) tempRefreshInflight = null
    }
  }

  /** Non-blocking refresh (Addenda 18-20): `?refresh=1` triggers the worker
   *  and returns the current payload immediately; poll normal summary GETs
   *  until X-Data-Generation (or fetched_at fallback) changes, then reload
   *  summary + stations + low/full fills and swap them in. On timeout keep the
   *  old data and surface an inline error/retry. */
  async function doTempRefresh(kind) {
    const explicit = kind === 'explicit'
    const seq = ++tempSeq
    // Keep the current summary/stations/field on screen while the worker
    // refresh is polled; nothing is cleared until a new generation lands.
    tempLoading = false
    tempPreparing = false
    tempRefreshError = ''
    if (explicit) {
      tempRefreshing = true
      tempError = ''
    }
    const live = () => seq === tempSeq && (explicit || hasTempLayer)
    const cleanup = () => {
      if (seq !== tempSeq) return
      tempStationsLoading = false
      tempLoading = false
      if (explicit) tempRefreshing = false
    }
    const baselineGen = tempGeneration
    const baselineStamp = tempDoc?.fetched_at || null
    let triggerGen = null
    try {
      const trig = await api.temperatureMeta(true)
      triggerGen = trig.generation || null
    } catch (err) {
      if (seq !== tempSeq) return
      cleanup()
      tempRefreshError = `temperature refresh — ${errorText(err)}`
      return
    }
    if (!live()) {
      cleanup()
      return
    }
    const baseline = baselineGen || triggerGen || baselineStamp
    const start = Date.now()
    let changed = false
    let freshMeta = null
    while (Date.now() - start < REFRESH_TIMEOUT_MS) {
      await sleepMs(REFRESH_POLL_MS)
      if (!live()) {
        cleanup()
        return
      }
      try {
        const res = await api.temperatureMeta(false)
        if (!live()) {
          cleanup()
          return
        }
        const gen = res.generation || null
        const stamp = res.doc?.fetched_at || null
        const target = gen || stamp
        if (target && (baseline == null || target !== baseline)) {
          changed = true
          freshMeta = res
          break
        }
      } catch {
        // transient / loading responses: keep polling until timeout
      }
    }
    if (!live()) {
      cleanup()
      return
    }
    if (!changed) {
      cleanup()
      tempRefreshError = 'temperature refresh timed out — still showing previous data'
      return
    }
    tempGeneration = freshMeta.generation || tempGeneration
    const summary = freshMeta.doc
    tempDoc = summary
    tempStationsLoading = true
    tempStationsDone = false
    tempStationsError = ''
    tempFieldNotice = ''
    tempFieldLoading = false
    drawOverlay()
    const legacy = Array.isArray(summary.stations) && !summary.stations_url
    const stationsURL = summary.stations_url || '/api/temperature/stations'
    const man = ensureTileManager()
    // Pick up any updated catalog, then invalidate both temperature tile
    // layers (bump their cache-busting version + clear JS/browser cache).
    try {
      await man.ensureCatalog({ force: true })
    } catch (err) {
      if (!man.catalog) {
        if (!live()) {
          cleanup()
          return
        }
        tempFieldLoading = false
        tempFieldFailureNotice(err)
        cleanup()
        return
      }
    }
    if (!live()) {
      cleanup()
      return
    }
    if (legacy) {
      man.setLayerActive(TEMP_LOW_TILE, false, tileLayerSpec(TEMP_LOW_TILE))
      man.setLayerActive(TEMP_FULL_TILE, true, tileLayerSpec(TEMP_FULL_TILE))
      man.refreshLayers([TEMP_FULL_TILE])
    } else {
      man.setLayerActive(TEMP_FULL_TILE, false, tileLayerSpec(TEMP_FULL_TILE))
      man.setLayerActive(TEMP_LOW_TILE, true, tileLayerSpec(TEMP_LOW_TILE))
      man.refreshLayers([TEMP_LOW_TILE, TEMP_FULL_TILE])
    }
    tempLowLoaded = false
    tempFullLoaded = false
    tempAppliedKind = ''
    tempAppliedSeq = seq
    syncTilesNow()
    if (legacy) {
      applyTempStations(summary, summary, seq)
      const fullRes = await loadTempTileLayer('full', seq)
      if (!live()) {
        cleanup()
        return
      }
      if (fullRes.ok) {
        tempFieldNotice = ''
        tempFieldLoading = false
        tempApplyLoaded('full', seq)
      } else if (!fullRes.cancelled) {
        tempFieldLoading = false
        tempFieldFailureNotice(fullRes.err)
      }
    } else {
      const stationsP = withLoadingRetry(() => api.temperatureStationsMeta(stationsURL), {
        retry503: true,
        cancelled: () => seq !== tempSeq
      }).then(
        (res) => ({ ok: true, doc: res.doc }),
        (err) => ({ ok: false, err })
      )
      const lr = await loadTempTileLayer('low', seq)
      if (!live()) {
        cleanup()
        return
      }
      if (lr.ok) tempApplyLoaded('low', seq)
      else if (!lr.cancelled) tempFieldLoading = true
      const sr = await stationsP
      if (!live()) {
        cleanup()
        return
      }
      if (sr.ok) applyTempStations(sr.doc, summary, seq)
      else if (!sr.err?.cancelled) tempStationsFailure(sr.err, seq)
      const fr = await loadTempTileLayer('full', seq)
      if (!live()) {
        cleanup()
        return
      }
      if (fr.ok) {
        tempFieldNotice = ''
        tempFieldLoading = false
        tempApplyLoaded('full', seq)
      } else if (!fr.cancelled) {
        tempFieldLoading = false
        tempFieldFailureNotice(fr.err)
      }
    }
    cleanup()
    if (explicit) loadStatus()
    if (pendingLink) maybeResolveDeepLink()
  }

  /** Retry only the stations stage (inline error in the temperature panel). */
  async function retryTempStations() {
    if (!hasTempLayer || !tempDoc || tempStationsLoading) return
    const seq = tempSeq
    tempStationsLoading = true
    tempStationsError = ''
    tempStationsDone = false
    drawOverlay()
    try {
      const doc = tempDoc
      const res = await withLoadingRetry(
        () => api.temperatureStationsMeta(doc.stations_url || '/api/temperature/stations'),
        { retry503: true, cancelled: () => seq !== tempSeq }
      )
      if (seq !== tempSeq) return
      applyTempStations(res.doc, doc, seq)
    } catch (err) {
      if (seq !== tempSeq || err?.cancelled) return
      tempStationsFailure(err, seq)
    }
  }

  /** Retry the full-res field (keeps a coarse field on screen if present). */
  async function retryTempField() {
    if (!hasTempLayer || !tempDoc || tempFieldLoading) return
    const baseSeq = tempSeq
    const hadField = tempLowLoaded || tempFullLoaded
    tempFieldNotice = ''
    tempFieldLoading = !hadField
    const man = ensureTileManager()
    if (!hadField) {
      man.retryLayer(TEMP_LOW_TILE)
      const lowRes = await loadTempTileLayer('low', baseSeq)
      if (baseSeq !== tempSeq) return
      if (lowRes.ok) tempApplyLoaded('low', baseSeq)
    }
    if (baseSeq !== tempSeq || !hasTempLayer) return
    man.retryLayer(TEMP_FULL_TILE)
    const fullRes = await loadTempTileLayer('full', baseSeq)
    if (baseSeq !== tempSeq) return
    if (fullRes.ok) {
      tempFieldNotice = ''
      tempFieldLoading = false
      tempApplyLoaded('full', baseSeq)
    } else if (!fullRes.cancelled) {
      tempFieldLoading = false
      tempFieldFailureNotice(fullRes.err)
    }
  }

  function selectStation(id, { fit = true, open = true } = {}) {
    if (!hasTempLayer || !Array.isArray(tempStations)) return false
    const st = tempStations.find((s) => s.id === id)
    if (!st || !Number.isFinite(st.x) || !Number.isFinite(st.y)) return false
    transitPending = null
    // Single selection focus across layers: clear riding + alert selections.
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (alertId != null) dropAlertState()
    if (transitSel != null) dropTransitSelectionState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    if (tempSelectedId === id) {
      if (fit) {
        target = { kind: 'station', bbox: stationBbox(st) }
        fitTarget('station', target.bbox)
      }
      if (open && !leftOpen) {
        openLeftPanel()
        refitCurrent()
      }
      return true
    }
    clearTempHover()
    tempSelectedId = id
    if (open) openLeftPanel()
    target = { kind: 'station', bbox: stationBbox(st) }
    if (fit) fitTarget('station', target.bbox)
    syncUrl()
    drawOverlay()
    return true
  }

  /** Clicking a station row selects it; clicking the selected row again clears it. */
  function handleStationRow(id) {
    if (tempSelectedId === id) clearStation()
    else selectStation(id, { fit: true, open: true })
  }

  function clearStation({ refit = true } = {}) {
    if (tempSelectedId == null) return
    tempSelectedId = null
    clearTempHover()
    if (refit) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
    drawOverlay()
  }

  // ------------------------------------------------------------- transit

  function transitBaseState() {
    return {
      active: false,
      street: false,
      metroStarted: false,
      streetStarted: false,
      summary: null,
      summaryLoading: false,
      summaryPreparing: false,
      summaryError: '',
      summaryAt: 0,
      vehicles: null,
      vehiclesLoading: false,
      vehiclesPreparing: false,
      vehiclesError: '',
      vehiclesAt: 0,
      alerts: null,
      alertsLoading: false,
      alertsPreparing: false,
      alertsError: '',
      alertsAt: 0,
      stops: null,
      stopsLoading: false,
      stopsPreparing: false,
      stopsError: '',
      stopsAt: 0,
      routes: null,
      routesLoading: false,
      routesPreparing: false,
      routesError: '',
      routesAt: 0
    }
  }

  function transitPatch(cityId, patch) {
    const cur = transitState[cityId] || transitBaseState()
    transitState = { ...transitState, [cityId]: { ...cur, ...patch } }
  }

  function transitCityById(id) {
    return (transitCitiesDoc?.cities ?? []).find((c) => c.id === id) ?? null
  }

  function transitNextSeq(cityId, feed) {
    const k = `${cityId}:${feed}`
    const n = (transitSeqs.get(k) || 0) + 1
    transitSeqs.set(k, n)
    return n
  }

  function transitIsCurrent(cityId, feed, seq) {
    return (transitSeqs.get(`${cityId}:${feed}`) || 0) === seq
  }

  async function loadTransitCities({ force = false } = {}) {
    if (!hasTransitLayer) return null
    if (transitCitiesDoc && !force) {
      transitLastViewKey = ''
      syncTransitView()
      return transitCitiesDoc
    }
    if (transitCitiesPromise && !force) return transitCitiesPromise
    const seq = ++transitCitiesSeq
    transitCitiesLoading = true
    transitCitiesError = ''
    const p = api.transitCities().then(
      (doc) => {
        if (seq !== transitCitiesSeq) return null
        transitCitiesLoading = false
        transitCitiesError = ''
        transitCitiesDoc = doc
        const next = {}
        for (const c of doc.cities || []) {
          next[c.id] = transitState[c.id]
            ? { ...transitState[c.id], active: false, street: false }
            : transitBaseState()
        }
        transitState = next
        transitCitiesPromise = null
        transitLastViewKey = ''
        if (hasTransitLayer) {
          syncTransitView()
          maybeApplyTransitPending()
          drawOverlay()
        }
        return doc
      },
      (err) => {
        if (seq !== transitCitiesSeq) return null
        transitCitiesLoading = false
        transitCitiesError = errorText(err)
        transitCitiesPromise = null
        return null
      }
    )
    transitCitiesPromise = p
    return p
  }

  /** Zoom-gated city activation: viewport width in map units ≤ metro_m and
   *  city bbox intersects the viewport → pop in (stage 1); ≤ street_m →
   *  stops + routes (stage 2). Nothing per-city is fetched before this. */
  function syncTransitView() {
    if (!hasTransitLayer || !map || !mapUp || !baseReady || !transitCitiesDoc) return
    const view = map.view
    const W = map.W
    const H = map.H
    if (!(W > 0) || !(H > 0) || !(view?.scale > 0)) return
    const rotation = Number.isFinite(view.rotation) ? view.rotation : 0
    const key = `${view.cx.toFixed(2)},${view.cy.toFixed(2)},${view.scale.toExponential(8)},${rotation.toFixed(5)},${W},${H}`
    if (key === transitLastViewKey) return
    transitLastViewKey = key
    const [vx0, vy0, vx1, vy1] = visibleMapBounds(view, W, H)
    const vw = W / view.scale
    const activeIds = []
    for (const city of transitCitiesDoc.cities || []) {
      const st = transitState[city.id] || transitBaseState()
      const bbox = city.bbox || [city.center?.[0] ?? 0, city.center?.[1] ?? 0, city.center?.[0] ?? 0, city.center?.[1] ?? 0]
      const intersects = bbox[0] <= vx1 && bbox[2] >= vx0 && bbox[1] <= vy1 && bbox[3] >= vy0
      const active = vw <= (city.metro_m ?? 150000) && intersects
      const street = active && vw <= (city.street_m ?? 30000)
      if (st.active !== active || st.street !== street) {
        transitPatch(city.id, { active, street })
      }
      if (active) {
        activeIds.push(city.id)
        ensureTransitMetro(city)
        if (street) ensureTransitStreet(city)
      }
    }
    const nextCity =
      transitCityId && activeIds.includes(transitCityId) ? transitCityId : (activeIds[0] ?? null)
    let changed = false
    if (nextCity !== transitCityId) {
      transitCityId = nextCity
      transitModeFilter = 'all'
      if (transitSel && (!nextCity || transitSel.cityId !== nextCity)) {
        dropTransitSelectionState()
      }
      if (target && String(target.kind || '').startsWith('transit') && (!nextCity || (target.cityId && target.cityId !== nextCity))) {
        target = { kind: 'extent', bbox: null }
      }
      changed = true
    }
    if (transitSel && !activeIds.includes(transitSel.cityId)) {
      dropTransitSelectionState()
      changed = true
    }
    if (transitHover && (!transitHover.cityId || !activeIds.includes(transitHover.cityId))) {
      transitHover = null
    }
    if (changed) syncUrl()
    maybeApplyTransitPending()
  }

  function ensureTransitMetro(city) {
    const st = transitState[city.id]
    if (!st || st.metroStarted) return
    transitPatch(city.id, { metroStarted: true })
    fetchTransitSummary(city)
    fetchTransitVehicles(city)
    fetchTransitAlerts(city)
  }

  function ensureTransitStreet(city) {
    const st = transitState[city.id]
    if (!st || st.streetStarted) return
    transitPatch(city.id, { streetStarted: true })
    fetchTransitStops(city)
    fetchTransitRoutes(city)
  }

  function isTransitLoadingDoc(doc) {
    return !!doc && (doc.loading === true || doc.loading === 'true')
  }

  function captureTransitGeneration(cityId, generation) {
    if (generation == null || generation === '') return
    transitGenerations.set(cityId, String(generation))
  }

  function transitSummaryStamp(doc) {
    return doc?.live?.last_updated || doc?.fetched_at || doc?.updated || ''
  }

  /** Shared cold-loading-aware feed loader: a 200 `{loading:true}` doc or a
   *  503 `{loading:"true"}` is treated as "preparing", retried every ~1 s up to
   *  ~55 s with a preparing state, then falls back to the inline error/retry. */
  async function transitLoopFeed(city, feed, { silent = false, fetchMeta, applyDoc } = {}) {
    const id = city.id
    const seq = transitNextSeq(id, feed)
    const started = Date.now()
    let preparing = false
    const alive = () => transitIsCurrent(id, feed, seq)
    const loadingKey = `${feed}Loading`
    const prepKey = `${feed}Preparing`
    const errKey = `${feed}Error`
    if (!silent) {
      transitPatch(id, { [loadingKey]: true, [prepKey]: false, [errKey]: '', [`${feed}At`]: Date.now() })
    } else {
      transitPatch(id, { [`${feed}At`]: Date.now() })
    }
    for (;;) {
      if (!alive()) return null
      try {
        const res = await fetchMeta()
        if (!alive()) return null
        if (isTransitLoadingDoc(res.doc)) {
          if (!preparing) {
            preparing = true
            transitPatch(id, { [loadingKey]: true, [prepKey]: true, [errKey]: '' })
            drawOverlay()
          }
          if (Date.now() - started >= LOADING_RETRY_TIMEOUT_MS) {
            transitPatch(id, { [loadingKey]: false, [prepKey]: false, [errKey]: 'preparing live data timed out' })
            return null
          }
          await sleepMs(LOADING_RETRY_INTERVAL_MS)
          continue
        }
        captureTransitGeneration(id, res.generation)
        transitPatch(id, { [loadingKey]: false, [prepKey]: false, [errKey]: '' })
        if (applyDoc) applyDoc(res)
        return res
      } catch (err) {
        if (!alive()) return null
        if (isLoadingApiError(err)) {
          if (!preparing) {
            preparing = true
            transitPatch(id, { [loadingKey]: true, [prepKey]: true, [errKey]: '' })
            drawOverlay()
          }
          if (Date.now() - started >= LOADING_RETRY_TIMEOUT_MS) {
            transitPatch(id, { [loadingKey]: false, [prepKey]: false, [errKey]: 'preparing live data timed out' })
            return null
          }
          await sleepMs(LOADING_RETRY_INTERVAL_MS)
          continue
        }
        transitPatch(id, { [loadingKey]: false, [prepKey]: false, [errKey]: errorText(err) })
        return null
      }
    }
  }

  async function fetchTransitSummary(city, { silent = false } = {}) {
    const id = city.id
    await transitLoopFeed(city, 'summary', {
      silent,
      fetchMeta: () => api.transitSummaryMeta(id, false),
      applyDoc: (res) => transitPatch(id, { summary: res.doc })
    })
    maybeApplyTransitPending()
    drawOverlay()
  }

  async function fetchTransitVehicles(city, { silent = false } = {}) {
    const id = city.id
    await transitLoopFeed(city, 'vehicles', {
      silent,
      fetchMeta: () => api.transitVehiclesMeta(id, false),
      applyDoc: (res) => {
        transitPatch(id, { vehicles: res.doc })
        const vs = Array.isArray(res.doc?.vehicles) ? res.doc.vehicles : []
        if (
          transitSel?.kind === 'vehicle' &&
          transitSel.cityId === id &&
          !vs.some((v) => v.id === transitSel.id)
        ) {
          dropTransitSelectionState()
          syncUrl()
        }
      }
    })
    maybeApplyTransitPending()
    drawOverlay()
  }

  async function fetchTransitAlerts(city, { silent = false } = {}) {
    const id = city.id
    await transitLoopFeed(city, 'alerts', {
      silent,
      fetchMeta: () => api.transitAlertsMeta(id, false),
      applyDoc: (res) => {
        transitPatch(id, { alerts: res.doc })
        const list = Array.isArray(res.doc?.alerts) ? res.doc.alerts : []
        if (
          transitSel?.kind === 'alert' &&
          transitSel.cityId === id &&
          !list.some((a) => a.id === transitSel.id)
        ) {
          dropTransitSelectionState()
          syncUrl()
        }
      }
    })
    maybeApplyTransitPending()
    drawOverlay()
  }

  async function fetchTransitStops(city, { silent = false } = {}) {
    const id = city.id
    await transitLoopFeed(city, 'stops', {
      silent,
      fetchMeta: () => api.transitStopsMeta(id, false),
      applyDoc: (res) => transitPatch(id, { stops: res.doc })
    })
    maybeApplyTransitPending()
    drawOverlay()
  }

  async function fetchTransitRoutes(city, { silent = false } = {}) {
    const id = city.id
    await transitLoopFeed(city, 'routes', {
      silent,
      fetchMeta: () => api.transitRoutesMeta(id, false),
      applyDoc: (res) => {
        const doc = res.doc
        const map = new Map()
        const bmap = new Map()
        for (const r of doc.routes || []) {
          if (r && r.id != null) {
            map.set(String(r.id), r)
            const bb = routeBbox(r)
            if (bb) bmap.set(String(r.id), bb)
          }
        }
        transitRouteIndex.set(id, map)
        transitRouteBboxes.set(id, bmap)
        transitPathCache.delete(id)
        transitPatch(id, { routes: doc })
      }
    })
    drawOverlay()
  }

  function retryTransitFeed(feed) {
    const city = transitPanelCity
    if (!city) return
    if (feed === 'summary') fetchTransitSummary(city)
    else if (feed === 'vehicles') fetchTransitVehicles(city)
    else if (feed === 'alerts') fetchTransitAlerts(city)
    else if (feed === 'stops') fetchTransitStops(city)
    else if (feed === 'routes') fetchTransitRoutes(city)
  }

  /** Non-blocking REFRESH (Addenda 18-20): trigger `?refresh=1` requests
   *  (they return the current payload immediately with X-Refreshing: 1), then
   *  poll the normal summary GET every ~600 ms until X-Data-Generation changes
   *  (updated/live.last_updated fallback), then reload summary/vehicles/alerts
   *  + selected arrivals + selected alert detail. Timeout keeps old data with
   *  an inline error/retry. */
  async function refreshTransitPanel() {
    if (transitRefreshing) return
    const city = transitPanelCity
    if (!city) {
      transitRefreshing = true
      try {
        await loadTransitCities({ force: true })
      } finally {
        transitRefreshing = false
      }
      return
    }
    const id = city.id
    const rseq = ++transitRefreshSeq
    transitRefreshing = true
    transitRefreshError = ''
    const prevSel = transitSel && transitSel.cityId === id ? { ...transitSel } : null
    const baselineGen = transitGenerations.get(id) || null
    const baselineStamp = transitSummaryStamp(transitState[id]?.summary)
    const triggerCalls = [
      api.transitSummaryMeta(id, true),
      api.transitVehiclesMeta(id, true),
      api.transitAlertsMeta(id, true)
    ]
    if (prevSel?.kind === 'stop') triggerCalls.push(api.transitArrivalsMeta(id, prevSel.id, true))
    let triggerGen = null
    let anyOk = false
    let loadingSeen = false
    let lastErr = null
    const results = await Promise.allSettled(triggerCalls)
    for (const r of results) {
      if (r.status === 'fulfilled') {
        anyOk = true
        if (!triggerGen && r.value?.generation) triggerGen = String(r.value.generation)
        if (isTransitLoadingDoc(r.value?.doc)) loadingSeen = true
      } else {
        lastErr = r.reason
        if (isLoadingApiError(r.reason)) loadingSeen = true
      }
    }
    if (rseq !== transitRefreshSeq || !hasTransitLayer || transitCityId !== id) {
      if (rseq === transitRefreshSeq) transitRefreshing = false
      return
    }
    if (!anyOk && !loadingSeen) {
      transitRefreshing = false
      transitRefreshError = `refresh — ${errorText(lastErr ?? new Error('request failed'))}`
      return
    }
    const baseline = baselineGen || triggerGen || baselineStamp
    const start = Date.now()
    let changed = false
    while (Date.now() - start < REFRESH_TIMEOUT_MS) {
      await sleepMs(REFRESH_POLL_MS)
      if (rseq !== transitRefreshSeq || !hasTransitLayer || transitCityId !== id) {
        if (rseq === transitRefreshSeq) transitRefreshing = false
        return
      }
      try {
        const res = await api.transitSummaryMeta(id, false)
        if (rseq !== transitRefreshSeq || !hasTransitLayer || transitCityId !== id) {
          if (rseq === transitRefreshSeq) transitRefreshing = false
          return
        }
        if (isTransitLoadingDoc(res.doc)) continue
        if (res.generation) captureTransitGeneration(id, res.generation)
        const target = res.generation ? String(res.generation) : transitSummaryStamp(res.doc)
        if (target && (baseline == null || target !== baseline)) {
          changed = true
          break
        }
      } catch {
        // keep polling until timeout
      }
    }
    if (rseq !== transitRefreshSeq) return
    if (!changed) {
      transitRefreshing = false
      transitRefreshError = 'refresh timed out — still showing previous data'
      return
    }
    // New generation published: invalidate cached alert details for the city
    // and reload summary/vehicles/alerts (+ selected arrivals / alert detail).
    for (const k of [...transitAlertDetailCache.keys()]) {
      if (k.startsWith(id + ':')) transitAlertDetailCache.delete(k)
    }
    if (prevSel?.kind === 'alert' && prevSel.cityId === id) {
      transitAlertDetailSeq++
      transitAlertDetail = null
    }
    const liveCity = transitCityById(id)
    if (liveCity) {
      const ps = [
        fetchTransitSummary(liveCity, { silent: true }),
        fetchTransitVehicles(liveCity, { silent: true }),
        fetchTransitAlerts(liveCity, { silent: true })
      ]
      if (prevSel?.kind === 'stop' && prevSel.cityId === id) {
        ps.push(fetchTransitArrivals(id, prevSel.id, { silent: true }))
      }
      await Promise.allSettled(ps)
    }
    if (rseq !== transitRefreshSeq) return
    if (
      hasTransitLayer &&
      prevSel?.kind === 'alert' &&
      transitSel?.kind === 'alert' &&
      transitSel.cityId === id &&
      transitSel.id === prevSel.id &&
      (transitState[id]?.alerts?.alerts || []).some((a) => a.id === prevSel.id)
    ) {
      loadTransitAlertDetail(id, prevSel.id, { force: true })
    }
    transitRefreshing = false
    if (hasTransitLayer) loadStatus()
  }

  /** Fly-to / deep-link framing width for a city. `street_m` is the wider
   *  stop/route LOD threshold, so cap the focus framing at the old ~30 km
   *  core view (smaller cities keep their tighter focus). */
  function transitFocusWidth(city) {
    return Math.min(city?.street_m ?? 30000, 30000)
  }

  function cityFocusBbox(city) {
    const c = Array.isArray(city.center)
      ? city.center
      : [(city.bbox?.[0] + city.bbox?.[2]) / 2, (city.bbox?.[1] + city.bbox?.[3]) / 2]
    const half = Math.max(transitFocusWidth(city) * 0.22, 1500)
    return [c[0] - half, c[1] - half, c[0] + half, c[1] + half]
  }

  function stopFocusBbox(stop) {
    const half = 1600
    return [stop.x - half, stop.y - half, stop.x + half, stop.y + half]
  }

  function flyToCity(cityId, { open = true, fromDeepLink = false } = {}) {
    const city = transitCityById(cityId)
    if (!city) return false
    if (!fromDeepLink) transitPending = null
    if (transitCityId !== cityId || transitSel) {
      dropTransitSelectionState()
    }
    transitCityId = cityId
    if (open && !leftOpen) openLeftPanel()
    if (mapUp && map) {
      const bbox = cityFocusBbox(city)
      target = { kind: 'transit-city', bbox, cityId }
      fitTarget('transit-city', bbox)
      syncTransitView()
    }
    drawOverlay()
    syncUrl()
    maybeApplyTransitPending()
    return true
  }

  function dropTransitSelectionState() {
    transitSel = null
    transitHover = null
    transitStopSeq++
    transitAlertDetailSeq++
    transitArrivals = null
    transitAlertDetail = null
  }

  function clearTransitSelection(refit = true) {
    if (!transitSel && !transitPending) return
    dropTransitSelectionState()
    transitPending = null
    if (refit) {
      target = { kind: 'extent', bbox: null }
      fitTarget('extent', null)
    }
    syncUrl()
    drawOverlay()
  }

  function disableTransitLayer() {
    for (const k of [...transitSeqs.keys()]) transitSeqs.set(k, (transitSeqs.get(k) || 0) + 1)
    const next = {}
    for (const [cid, st] of Object.entries(transitState)) {
      next[cid] = {
        ...st,
        active: false,
        street: false,
        summaryLoading: false,
        summaryPreparing: false,
        vehiclesLoading: false,
        vehiclesPreparing: false,
        alertsLoading: false,
        alertsPreparing: false,
        stopsLoading: false,
        stopsPreparing: false,
        routesLoading: false,
        routesPreparing: false
      }
    }
    transitState = next
    transitRefreshing = false
    transitRefreshError = ''
    transitRefreshSeq++
    transitLastViewKey = ''
    transitModeFilter = 'all'
    dropTransitState()
    drawOverlay()
  }

  function clearTransitSelectionForPick() {
    dropTransitSelectionState()
  }

  function selectTransitVehicle(cityId, vehicle, { open = true } = {}) {
    if (!hasTransitLayer || !vehicle) return false
    transitPending = null
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (alertId != null) dropAlertState()
    if (tempSelectedId != null) dropTempState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    transitCityId = cityId
    dropTransitSelectionState()
    transitSel = { cityId, kind: 'vehicle', id: vehicle.id }
    if (open && !leftOpen) openLeftPanel()
    syncUrl()
    drawOverlay()
    return true
  }

  function selectTransitStop(cityId, stop, { fit = true, open = true } = {}) {
    if (!hasTransitLayer || !stop || !Number.isFinite(stop.x) || !Number.isFinite(stop.y)) return false
    transitPending = null
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (alertId != null) dropAlertState()
    if (tempSelectedId != null) dropTempState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    transitCityId = cityId
    const same = transitSel?.kind === 'stop' && transitSel.cityId === cityId && transitSel.id === stop.id
    if (!same) {
      dropTransitSelectionState()
      transitSel = { cityId, kind: 'stop', id: stop.id }
    }
    if (fit) {
      const bbox = stopFocusBbox(stop)
      target = { kind: 'transit-stop', bbox, cityId }
      fitTarget('transit-stop', bbox)
      syncTransitView()
    }
    if (open && !leftOpen) openLeftPanel()
    fetchTransitArrivals(cityId, stop.id)
    syncUrl()
    drawOverlay()
    return true
  }

  function selectTransitAlert(cityId, alertId, { open = true } = {}) {
    if (!hasTransitLayer) return false
    const st = transitState[cityId]
    const alert = (st?.alerts?.alerts || []).find((a) => a.id === alertId)
    if (!alert) return false
    transitPending = null
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (alertId != null) dropAlertState()
    if (tempSelectedId != null) dropTempState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    transitCityId = cityId
    const same = transitSel?.kind === 'alert' && transitSel.cityId === cityId && transitSel.id === alertId
    if (!same) {
      dropTransitSelectionState()
      transitSel = { cityId, kind: 'alert', id: alertId }
    }
    if (open && !leftOpen) openLeftPanel()
    loadTransitAlertDetail(cityId, alertId)
    syncUrl()
    drawOverlay()
    return true
  }

  function selectTransitRoute(cityId, route, { fit = false, open = true } = {}) {
    if (!hasTransitLayer || !route) return false
    transitPending = null
    if (selectedEd != null || detail != null || pollsDrawn) dropRidingState()
    if (alertId != null) dropAlertState()
    if (tempSelectedId != null) dropTempState()
    if (censusSel != null || censusDetail != null || censusPending) dropCensusState()
    transitCityId = cityId
    const same =
      transitSel?.kind === 'route' &&
      transitSel.cityId === cityId &&
      String(transitSel.id) === String(route.id)
    if (!same) {
      dropTransitSelectionState()
      transitSel = { cityId, kind: 'route', id: route.id }
    }
    if (fit) {
      const bbox = routeBbox(route)
      if (bbox) {
        target = { kind: 'transit-route', bbox, cityId }
        fitTarget('transit-route', bbox)
        syncTransitView()
      }
    }
    if (open && !leftOpen) openLeftPanel()
    syncUrl()
    drawOverlay()
    return true
  }

  function setTransitModeFilter(group) {
    const next = ['all', 'buses', 'trains', 'ferry'].includes(group) ? group : 'all'
    if (next === transitModeFilter) return
    transitModeFilter = next
    transitHover = null
    const sel = transitSel
    if (sel && (sel.kind === 'route' || sel.kind === 'vehicle')) {
      const st = transitState[sel.cityId]
      const item =
        sel.kind === 'route'
          ? (st?.routes?.routes || []).find((r) => String(r.id) === String(sel.id))
          : (st?.vehicles?.vehicles || []).find((v) => v.id === sel.id)
      if (!item || !modeMatchesFilter(item.mode, next)) {
        dropTransitSelectionState()
        syncUrl()
      }
    }
    drawOverlay()
  }

  function transitAlertKey(cityId, id) {
    return `${cityId}:${id}`
  }

  function loadTransitAlertDetail(cityId, id, { force = false } = {}) {
    if (!hasTransitLayer) return
    const key = transitAlertKey(cityId, id)
    const cached = !force ? transitAlertDetailCache.get(key) : null
    const seq = ++transitAlertDetailSeq
    if (cached) {
      transitAlertDetail = { cityId, id, loading: false, preparing: false, error: '', data: cached }
      drawOverlay()
      return
    }
    transitAlertDetail = { cityId, id, loading: true, preparing: false, error: '', data: null }
    drawOverlay()
    const started = Date.now()
    const alive = () =>
      seq === transitAlertDetailSeq &&
      transitSel?.kind === 'alert' &&
      transitSel.cityId === cityId &&
      transitSel.id === id
    ;(async () => {
      let preparing = false
      for (;;) {
        if (!alive()) return
        try {
          const alerts = transitState[cityId]?.alerts?.alerts || []
          const summary = alerts.find((a) => a.id === id)
          const url =
            summary?.detail_url ||
            `/api/transit/${encodeURIComponent(cityId)}/alerts/${encodeURIComponent(id)}`
          const res = await api.transitAlertDetailMeta(cityId, url)
          if (!alive()) return
          if (isTransitLoadingDoc(res.doc)) {
            if (!preparing) {
              preparing = true
              transitAlertDetail = { cityId, id, loading: true, preparing: true, error: '', data: null }
              drawOverlay()
            }
            if (Date.now() - started >= LOADING_RETRY_TIMEOUT_MS) {
              transitAlertDetail = {
                cityId,
                id,
                loading: false,
                preparing: false,
                error: 'preparing live data timed out',
                data: null
              }
              drawOverlay()
              return
            }
            await sleepMs(LOADING_RETRY_INTERVAL_MS)
            continue
          }
          captureTransitGeneration(cityId, res.generation)
          transitAlertDetailCache.set(key, res.doc)
          if (!alive()) return
          transitAlertDetail = { cityId, id, loading: false, preparing: false, error: '', data: res.doc }
          drawOverlay()
          return
        } catch (err) {
          if (!alive()) return
          if (isLoadingApiError(err)) {
            if (!preparing) {
              preparing = true
              transitAlertDetail = { cityId, id, loading: true, preparing: true, error: '', data: null }
              drawOverlay()
            }
            if (Date.now() - started >= LOADING_RETRY_TIMEOUT_MS) {
              transitAlertDetail = {
                cityId,
                id,
                loading: false,
                preparing: false,
                error: 'preparing live data timed out',
                data: null
              }
              drawOverlay()
              return
            }
            await sleepMs(LOADING_RETRY_INTERVAL_MS)
            continue
          }
          transitAlertDetail = {
            cityId,
            id,
            loading: false,
            preparing: false,
            error: errorText(err),
            data: null
          }
          drawOverlay()
          return
        }
      }
    })()
  }

  function retryTransitAlertDetail() {
    if (transitSel?.kind === 'alert') {
      loadTransitAlertDetail(transitSel.cityId, transitSel.id, { force: true })
    }
  }

  async function fetchTransitArrivals(cityId, stopId, { silent = false } = {}) {
    const seq = ++transitStopSeq
    const started = Date.now()
    const selected = () =>
      seq === transitStopSeq &&
      transitSel?.kind === 'stop' &&
      transitSel.cityId === cityId &&
      transitSel.id === stopId
    const prev =
      transitArrivals && transitArrivals.cityId === cityId && transitArrivals.stopId === stopId
        ? transitArrivals.data
        : null
    let preparing = false
    transitArrivals = {
      cityId,
      stopId,
      loading: !silent,
      preparing: false,
      refreshing: !!silent,
      error: '',
      data: prev,
      at: Date.now()
    }
    drawOverlay()
    for (;;) {
      if (seq !== transitStopSeq) return
      try {
        const res = await api.transitArrivalsMeta(cityId, stopId, false)
        if (!selected()) return
        if (isTransitLoadingDoc(res.doc)) {
          if (!preparing) {
            preparing = true
            transitArrivals = {
              cityId,
              stopId,
              loading: true,
              preparing: true,
              refreshing: false,
              error: '',
              data: prev,
              at: Date.now()
            }
            drawOverlay()
          }
          if (Date.now() - started >= LOADING_RETRY_TIMEOUT_MS) {
            transitArrivals = {
              cityId,
              stopId,
              loading: false,
              preparing: false,
              refreshing: false,
              error: 'preparing live data timed out',
              data: null,
              at: Date.now()
            }
            drawOverlay()
            return
          }
          await sleepMs(LOADING_RETRY_INTERVAL_MS)
          continue
        }
        captureTransitGeneration(cityId, res.generation)
        transitArrivals = {
          cityId,
          stopId,
          loading: false,
          preparing: false,
          refreshing: false,
          error: '',
          data: res.doc,
          at: Date.now()
        }
        drawOverlay()
        return
      } catch (err) {
        if (!selected()) return
        if (isLoadingApiError(err)) {
          if (!preparing) {
            preparing = true
            transitArrivals = {
              cityId,
              stopId,
              loading: true,
              preparing: true,
              refreshing: false,
              error: '',
              data: prev,
              at: Date.now()
            }
            drawOverlay()
          }
          if (Date.now() - started >= LOADING_RETRY_TIMEOUT_MS) {
            transitArrivals = {
              cityId,
              stopId,
              loading: false,
              preparing: false,
              refreshing: false,
              error: 'preparing live data timed out',
              data: silent ? prev : null,
              at: Date.now()
            }
            drawOverlay()
            return
          }
          await sleepMs(LOADING_RETRY_INTERVAL_MS)
          continue
        }
        transitArrivals = {
          cityId,
          stopId,
          loading: false,
          preparing: false,
          refreshing: false,
          error: errorText(err),
          data: silent ? prev : null,
          at: Date.now()
        }
        drawOverlay()
        return
      }
    }
  }

  function retryTransitStopArrivals() {
    if (transitSel?.kind === 'stop') {
      fetchTransitArrivals(transitSel.cityId, transitSel.id)
    }
  }

  /** Nearest transit marker (vehicles > alert markers > stops at street zoom)
   *  within maxCss CSS pixels of a map-space point. */
  function transitHitAt(wx, wy, maxCss = 12) {
    if (!hasTransitLayer || !map || !mapUp || !transitCitiesDoc) return null
    const view = map.view
    const dpr = map.dpr || 1
    const scale = view?.scale
    if (!(scale > 0)) return null
    // Screen-pixel hit radii expressed in map metres; distances and ordering
    // are rotation-invariant (the map transform is a rigid scale + rotation).
    const dist = (x, y, radiusCss) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return Infinity
      const d = Math.hypot(x - wx, y - wy)
      return d <= (Math.max(radiusCss, maxCss * 0.9) * dpr) / scale ? d : Infinity
    }
    let bestV = null
    let bestVD = Infinity
    let bestA = null
    let bestAD = Infinity
    let bestS = null
    let bestSD = Infinity
    for (const city of transitCitiesDoc.cities || []) {
      const st = transitState[city.id]
      if (!st?.active) continue
      for (const v of st.vehicles?.vehicles || []) {
        if (!modeMatchesFilter(v?.mode, transitModeFilter)) continue
        const d = dist(v.x, v.y, 12)
        if (d < bestVD) {
          bestVD = d
          bestV = { cityId: city.id, kind: 'vehicle', id: v.id, data: v }
        }
      }
      for (const a of st.alerts?.alerts || []) {
        for (const m of a.markers || []) {
          if (!Array.isArray(m)) continue
          const d = dist(m[0], m[1], 11)
          if (d < bestAD) {
            bestAD = d
            bestA = { cityId: city.id, kind: 'alert', id: a.id, data: a }
          }
        }
      }
      if (st.street && st.stops?.stops) {
        for (const s of st.stops.stops) {
          const d = dist(s.x, s.y, 9)
          if (d < bestSD) {
            bestSD = d
            bestS = { cityId: city.id, kind: 'stop', id: s.id, data: s }
          }
        }
      }
    }
    if (bestV || bestA || bestS) return bestV || bestA || bestS
    return transitRouteHitAt(wx, wy, 6)
  }

  /** Nearest visible route polyline within maxCss CSS pixels (after marker
   *  hit priority); returns { cityId, kind: 'route', id, data } or null. */
  function transitRouteHitAt(wx, wy, maxCss = 6) {
    if (!hasTransitLayer || !map || !mapUp || !transitCitiesDoc) return null
    const view = map.view
    const W = map.W
    const H = map.H
    const dpr = map.dpr || 1
    if (!(view?.scale > 0)) return null
    const tolWorld = (maxCss * dpr) / view.scale
    const tol2 = tolWorld * tolWorld
    let best = null
    let bestD = tol2
    for (const city of transitCitiesDoc.cities || []) {
      const st = transitState[city.id]
      if (!st?.active || !st.routes?.routes) continue
      const bmap = transitRouteBboxes.get(city.id)
      for (const r of st.routes.routes) {
        if (!modeMatchesFilter(r.mode, transitModeFilter)) continue
        if (!Array.isArray(r.polylines) || !r.polylines.length) continue
        const bb = bmap?.get(String(r.id))
        if (!bb) continue
        if (wx < bb[0] - tolWorld || wx > bb[2] + tolWorld || wy < bb[1] - tolWorld || wy > bb[3] + tolWorld) {
          continue
        }
        let hitD = Infinity
        for (const line of r.polylines) {
          if (!Array.isArray(line) || line.length < 2) continue
          for (let i = 0; i < line.length - 1; i++) {
            const a = line[i]
            const b = line[i + 1]
            if (!Array.isArray(a) || !Array.isArray(b)) continue
            const ax = a[0]
            const ay = a[1]
            const bx = b[0]
            const by = b[1]
            if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(bx) || !Number.isFinite(by)) continue
            const dx = bx - ax
            const dy = by - ay
            const len2 = dx * dx + dy * dy
            let t = len2 > 0 ? ((wx - ax) * dx + (wy - ay) * dy) / len2 : 0
            t = Math.max(0, Math.min(1, t))
            const qx = ax + t * dx
            const qy = ay + t * dy
            const d2 = (wx - qx) * (wx - qx) + (wy - qy) * (wy - qy)
            if (d2 < hitD) hitD = d2
          }
        }
        if (hitD <= tol2 && hitD < bestD) {
          bestD = hitD
          best = { cityId: city.id, kind: 'route', id: r.id, data: r }
        }
      }
    }
    return best
  }

  function maybeApplyTransitPending() {
    if (!transitPending || !hasTransitLayer || !transitCitiesDoc) return
    if (!baseReady || !mapUp) return
    const p = transitPending
    if (!p.city) {
      transitPending = null
      syncUrl()
      return
    }
    const city = transitCityById(p.city)
    if (!city) {
      transitPending = null
      syncUrl()
      return
    }
    const st = transitState[city.id]
    if (!st) return
    if (!p.started) {
      p.started = true
      flyToCity(city.id, { open: true, fromDeepLink: true })
      return
    }
    if (p.stop) {
      if (st.stops) {
        const stop = (st.stops.stops || []).find((x) => x.id === p.stop)
        transitPending = null
        if (stop) selectTransitStop(city.id, stop, { fit: true, open: true })
        else {
          syncUrl()
          drawOverlay()
        }
        return
      }
      if (st.stopsError) {
        transitPending = null
        syncUrl()
      }
      return
    }
    if (p.transit_alert) {
      if (st.alerts) {
        const a = (st.alerts.alerts || []).find((x) => x.id === p.transit_alert)
        transitPending = null
        if (a) selectTransitAlert(city.id, a.id, { open: true })
        else {
          syncUrl()
          drawOverlay()
        }
        return
      }
      if (st.alertsError) {
        transitPending = null
        syncUrl()
      }
      return
    }
    if (p.vehicle) {
      if (st.vehicles) {
        const v = (st.vehicles.vehicles || []).find((x) => x.id === p.vehicle)
        transitPending = null
        if (v) selectTransitVehicle(city.id, v, { open: true })
        else {
          syncUrl()
          drawOverlay()
        }
        return
      }
      if (st.vehiclesError) {
        transitPending = null
        syncUrl()
      }
      return
    }
    if (p.route) {
      if (st.routes) {
        const r = (st.routes.routes || []).find((x) => String(x.id) === String(p.route))
        transitPending = null
        if (r) selectTransitRoute(city.id, r, { fit: true, open: true })
        else {
          syncUrl()
          drawOverlay()
        }
        return
      }
      if (st.routesError) {
        transitPending = null
        syncUrl()
      }
      return
    }
    // City-only deep link: once the city is active the URL already carries it.
    if (st.active) {
      transitPending = null
      syncUrl()
      drawOverlay()
    }
  }

  /** Polling tick (1 s): vehicles ~13 s, alerts ~50 s, selected stop arrivals
   *  ~15 s — only for cities that are currently active/visible and never for
   *  a hidden tab. */
  function transitPollTick() {
    if (typeof document !== 'undefined' && document.hidden) return
    if (!hasTransitLayer || !transitCitiesDoc || !mapUp) return
    const now = Date.now()
    for (const city of transitCitiesDoc.cities || []) {
      const st = transitState[city.id]
      if (!st?.active) continue
      if (st.vehicles && !st.vehiclesLoading && now - (st.vehiclesAt || 0) >= 13000) {
        fetchTransitVehicles(city, { silent: true })
      }
      if (st.alerts && !st.alertsLoading && now - (st.alertsAt || 0) >= 50000) {
        fetchTransitAlerts(city, { silent: true })
      }
    }
    if (
      transitSel?.kind === 'stop' &&
      transitArrivals &&
      !transitArrivals.loading &&
      transitArrivals.cityId === transitSel.cityId &&
      transitArrivals.stopId === transitSel.id &&
      transitState[transitSel.cityId]?.active &&
      now - (transitArrivals.at || 0) >= 15000
    ) {
      fetchTransitArrivals(transitSel.cityId, transitSel.id, { silent: true })
    }
  }

  // ------------------------------------------------------------- lifecycle

  function onKeydown(event) {
    if (isCreditsPage) return
    if (event.key !== 'Escape' || event.defaultPrevented) return
    if (alertId != null) clearAlert()
    else if (selectedEd != null) clearRiding()
    else if (tempSelectedId != null) clearStation()
    else if (transitSel != null) clearTransitSelection()
    else if (censusSel != null || censusPending != null) clearCensusSelection()
  }

  // Crossing the narrow-panel breakpoint changes the uncovered strip; re-centre
  // the current target so it stays fitted (plain resizes keep the view).
  let wasNarrow = (typeof window !== 'undefined' ? window.innerWidth : 1600) < NARROW_BREAKPOINT
  let wasPhone = typeof window !== 'undefined' && window.innerWidth < DRAWER_BREAKPOINT
  function onViewportResize() {
    viewportW = window.innerWidth
    const narrow = viewportW < NARROW_BREAKPOINT
    const phone = viewportW < DRAWER_BREAKPOINT
    let changed = false
    if (phone !== wasPhone) {
      wasPhone = phone
      if (phone && leftOpen && rightOpen) rightOpen = false
      changed = true
    }
    if (narrow !== wasNarrow) {
      wasNarrow = narrow
      changed = true
    }
    if (changed) tick().then(() => refitCurrent())
  }

  function onBannerRetry() {
    if (banner?.retry === 'election') retryElection()
    else boot()
  }

  function sourceInfo() {
    return statusDoc?.sources?.find((s) => s.id === newestLayer) ?? null
  }

  function onPopState() {
    if (isCreditsPage) return
    const st = parseLayerState(new URLSearchParams(window.location.search))
    if (hasTransitLayer) {
      if (st.city || st.stop || st.transit_alert || st.vehicle || st.route) {
        transitPending = {
          city: st.city || transitCityId,
          stop: st.stop || null,
          transit_alert: st.transit_alert || null,
          vehicle: st.vehicle || null,
          route: st.route || null,
          started: false
        }
        maybeApplyTransitPending()
      } else if (transitSel || transitPending) {
        transitPending = null
        dropTransitSelectionState()
        drawOverlay()
      }
    }
    if (hasCensusLayer) {
      const lvl = st.census_level
      const uid = st.census
      if (lvl && lvl !== censusLevel && (!censusMeta || censusLevelValid(lvl))) {
        dropCensusState({ keepPending: true })
        clearCensusHover()
        censusLevel = lvl
        resetCensusLevelData(lvl)
        censusPending = uid && !censusTiled ? { level: lvl, uid } : null
        loadCensusLevelData(lvl)
        syncUrl()
      } else if (uid) {
        if (censusTiled) {
          censusPending = null
          syncUrl()
          return
        }
        if (censusSel && String(censusSel.uid) === String(uid)) return
        if (Array.isArray(censusFeatures) && censusFeaturesLevel === censusLevel) {
          const idx = censusFeatures.findIndex(
            (f) => f && (String(f.uid) === String(uid) || String(f.dguid) === String(uid))
          )
          if (idx >= 0) {
            selectCensusFeature(idx, { feature: censusFeatures[idx], fit: true, open: true })
          } else {
            clearCensusSelection({ refit: false })
            syncUrl()
          }
        } else {
          censusPending = { level: censusLevel, uid }
          maybeResolveCensusPending()
          syncUrl()
        }
      } else if (censusSel || censusDetail || censusPending) {
        clearCensusSelection({ refit: false })
      }
    }
  }

  onMount(() => {
    if (isCreditsPage) return
    pendingLink = {
      ed: initialLayerState.ed,
      alert: initialLayerState.alert,
      station: initialLayerState.station
    }
    if (
      initialLayerState.city ||
      initialLayerState.stop ||
      initialLayerState.transit_alert ||
      initialLayerState.vehicle ||
      initialLayerState.route
    ) {
      transitPending = {
        city: initialLayerState.city || null,
        stop: initialLayerState.stop || null,
        transit_alert: initialLayerState.transit_alert || null,
        vehicle: initialLayerState.vehicle || null,
        route: initialLayerState.route || null,
        started: false
      }
    }
    loadStatus()
    boot()
    window.addEventListener('resize', onViewportResize)
    window.addEventListener('popstate', onPopState)
    transitTimer = setInterval(transitPollTick, 1000)
    // Re-measure label text once the bundled Share Tech Mono webfont is ready.
    document.fonts?.ready.then(() => {
      labelWidths.clear()
      drawOverlay()
    })
  })

  onDestroy(() => {
    ridingSeq++
    weatherSeq++
    tempSeq++
    transitCitiesSeq++
    pickSeq++
    statusSeq++
    electionSeq++
    censusStartSeq++
    censusDetailSeq++
    censusHoverSeq++
    if (censusHoverTimer) clearTimeout(censusHoverTimer)
    censusHoverTimer = null
    if (censusTileTimer) clearTimeout(censusTileTimer)
    censusTileTimer = null
    if (tileSyncTimer) clearTimeout(tileSyncTimer)
    tileSyncTimer = null
    if (noticeTimer) clearTimeout(noticeTimer)
    if (transitTimer) clearInterval(transitTimer)
    transitTimer = null
    window.removeEventListener('resize', onViewportResize)
    window.removeEventListener('popstate', onPopState)
    clearOverlay()
    labelCtx = null
    clippedCanvas = null
    clippedCtx = null
    landMask?.destroy()
    landMask = null
    tileTargetObj = null
    tileMan?.destroy()
    tileMan = null
    map?.destroy()
    map = null
  })
</script>

<svelte:window onkeydown={onKeydown} />

<svelte:head>
  <title>{pageTitle}</title>
</svelte:head>

{#if isCreditsPage}
  <CreditsPage />
{:else}
  <div class="shell">
    <canvas bind:this={canvasEl} class="map" aria-label={mapAriaLabel}></canvas>
    <canvas bind:this={labelCanvasEl} class="labels" aria-hidden="true"></canvas>
    <div class="scanlines" aria-hidden="true"></div>

    {#if mapUp && mapRotated}
      <button
        class="map-compass"
        type="button"
        style={`left:${insets.left + 12}px`}
        onclick={resetMapRotation}
        title="Reset map rotation to north"
        aria-label={`Reset map rotation to north (${Math.round(mapRotationDeg)}° rotated)`}
      >
        <span class="compass-arrow" style={`transform: rotate(${mapRotationDeg}deg)`} aria-hidden="true">▲</span>
        <span class="compass-n" aria-hidden="true">N</span>
      </button>
    {/if}

    <div class="banner-strip" style="left:{insets.left}px; right:{insets.right}px">
      {#if banner}
        <div class={['banner', banner.kind === 'error' && 'error']} role="status">
          <span class="bdot" aria-hidden="true"></span>
          <span class="btext">{banner.text}</span>
          {#if banner.retry}
            <button class="bretry" type="button" onclick={onBannerRetry}>retry</button>
          {/if}
        </div>
      {/if}
    </div>

    {#if hoverPoll}
      <PollTooltip
        poll={hoverPoll}
        x={hoverPos.x}
        y={hoverPos.y}
        insetLeft={insets.left}
        insetRight={insets.right}
      />
    {/if}

    {#if tempHover && hasTempLayer}
      <TemperatureTooltip
        station={tempHover}
        scale={tempDoc?.scale}
        x={tempHoverPos.x}
        y={tempHoverPos.y}
        insetLeft={insets.left}
        insetRight={insets.right}
      />
    {/if}

    {#if transitHover && hasTransitLayer}
      <TransitTooltip
        hover={transitHover}
        insetLeft={insets.left}
        insetRight={insets.right}
      />
    {/if}

    {#if censusHover && hasCensusLayer}
      <CensusTooltip
        hover={censusHover}
        insetLeft={insets.left}
        insetRight={insets.right}
      />
    {/if}

    <div class={['panel-shell', 'left', leftOpen && 'open']} inert={!leftOpen} aria-hidden={!leftOpen}>
      {#if newestKind === 'weather'}
        <WeatherPanel
          {alertsDoc}
          {weatherLoading}
          {weatherRefreshing}
          weatherPreparing={weatherPreparing}
          {weatherError}
          {alertId}
          {alertDetail}
          width={leftW}
          oncollapse={toggleLeft}
          onrefresh={() => loadWeather({ refresh: true })}
          onselect={handleAlertRow}
          onclear={() => clearAlert()}
          onretrydetail={retryAlertDetail}
        />
      {:else if newestKind === 'transit'}
        <TransitPanel
          cities={transitCities}
          citiesLoading={transitCitiesLoading}
          citiesError={transitCitiesError}
          city={transitPanelCity}
          cityState={transitPanelState}
          selection={transitSel && transitPanelCity && transitSel.cityId === transitPanelCity.id
            ? transitSel
            : null}
          arrivals={transitArrivals}
          alertDetail={transitAlertDetail}
          refreshing={transitRefreshing}
          refreshError={transitRefreshError}
          width={leftW}
          oncollapse={toggleLeft}
          onrefresh={refreshTransitPanel}
          onretrycities={() => loadTransitCities({ force: true })}
          oncity={(id) => flyToCity(id)}
          onselectstop={(stop) => {
            if (transitPanelCity) selectTransitStop(transitPanelCity.id, stop, { fit: true, open: true })
          }}
          onselectalert={(id) => {
            if (transitPanelCity) selectTransitAlert(transitPanelCity.id, id, { open: true })
          }}
          onselectroute={(route) => {
            if (transitPanelCity) selectTransitRoute(transitPanelCity.id, route, { fit: true, open: true })
          }}
          modeFilter={transitModeFilter}
          onfilter={setTransitModeFilter}
          onclear={() => clearTransitSelection(true)}
          onretryfeed={(feed) => retryTransitFeed(feed)}
          onretrystop={retryTransitStopArrivals}
          onretryalert={retryTransitAlertDetail}
        />
      {:else if newestKind === 'census'}
        <CensusPanel
          meta={censusMeta}
          metaLoading={censusMetaLoading}
          metaError={censusMetaError}
          level={censusLevel}
          levels={censusMeta?.levels ?? []}
          bordersLoading={censusBordersLoading}
          bordersError={censusBordersError}
          features={censusFeatures}
          featuresLoading={censusFeaturesLoading}
          featuresError={censusFeaturesError}
          selected={censusSel}
          detail={censusDetail}
          tiled={censusTiled}
          tileManifestLoading={censusTileManifestLoading}
          tileManifestError={censusTileManifestError}
          tileZoomTooWide={censusTileTooWide}
          tileWantedCount={censusTileWantedCount}
          tileLoadingCount={censusTileLoadingCount}
          tileErrorCount={censusTileErrorCount}
          tileErrorText={censusTileErrorText}
          width={leftW}
          oncollapse={toggleLeft}
          onlevel={setCensusLevel}
          onselect={(index, feature) =>
            selectCensusFeature(index, { feature, fit: true, open: true })}
          onclear={() => clearCensusSelection()}
          onretrymeta={retryCensusMeta}
          onretryborders={retryCensusBorders}
          onretryfeatures={retryCensusFeatures}
          onretrytilemanifest={retryCensusTileManifest}
          onretrytiles={retryCensusTiles}
          onretrydetail={() => {
            if (censusSel) {
              loadCensusFeatureDetail(censusSel.level, censusSel.index, {
                force: true,
                fit: target?.kind === 'census',
                tile: censusSel.tile ?? null
              })
            }
          }}
        />
      {:else if newestKind === 'election'}
        <LeftPanel
          {meta}
          year={activeEid ?? ''}
          {electionLoading}
          {electionError}
          {bootError}
          {selectedEd}
          {summary}
          {detail}
          {detailLoading}
          {detailError}
          {pollInfo}
          {pollsLoading}
          {pollsError}
          width={leftW}
          oncollapse={toggleLeft}
          onback={() => clearRiding()}
          onretry={retryRiding}
          onretryload={retryElection}
        />
      {:else if newestKind === 'temperature'}
        <TemperaturePanel
          doc={tempDoc}
          stations={tempStations}
          stationsLoading={tempStationsLoading}
          stationsError={tempStationsError}
          fieldNotice={tempFieldNotice}
          fieldLoading={tempFieldLoading}
          loading={tempLoading}
          refreshing={tempRefreshing}
          preparing={tempPreparing}
          error={tempError}
          refreshError={tempRefreshError}
          selectedId={tempSelectedId}
          width={leftW}
          oncollapse={toggleLeft}
          onrefresh={() => loadTemperature({ refresh: true })}
          onselect={handleStationRow}
          onretrystations={retryTempStations}
          onretryfield={retryTempField}
        />
      {:else if newestKind === 'unknown'}
        <SourcePanel
          title={sourceInfo()?.label || sourceInfo()?.name || newestLayer || 'Map source'}
          message="This layer is enabled, but this frontend has no dedicated view for its kind yet. The Government of Canada base map (NRCan Atlas of Canada 1:1M) is shown."
          width={leftW}
          oncollapse={toggleLeft}
        />
      {:else}
        <BaseMapPanel
          layers={effectiveBaseLayers}
          availability={baseAvailability}
          sourceUrl={baseSourceUrl}
          tileStatus={baseTileStatus}
          onretrytiles={retryBaseTiles}
          width={leftW}
          oncollapse={toggleLeft}
        />
      {/if}
    </div>

    <div class={['panel-shell', 'right', rightOpen && 'open']} inert={!rightOpen} aria-hidden={!rightOpen}>
      <RightPanel
        {enabledLayers}
        {mapGroups}
        capabilities={layerCapabilities}
        baseLayers={effectiveBaseLayers}
        {baseAvailability}
        {baseLoading}
        {statusLoading}
        {statusError}
        tileStatus={baseTileStatus}
        onbaselayer={toggleBaseLayer}
        width={rightW}
        oncollapse={toggleRight}
        onselectmap={handleToggleLayer}
        onresetview={resetView}
        onrefreshstatus={loadStatus}
        onretrytiles={retryBaseTiles}
      />
    </div>

    {#if !leftOpen && !(drawerLayout && rightOpen)}
      <button class="edge-tab left" type="button" onclick={toggleLeft} aria-label={leftPanelLabel}>
        {leftTabLabel}
      </button>
    {/if}
    {#if !rightOpen && !(drawerLayout && leftOpen)}
      <button class="edge-tab right" type="button" onclick={toggleRight} aria-label="Open system panel">
        ◂ SYSTEM
      </button>
    {/if}
  </div>
{/if}

<style>
  .shell {
    position: fixed;
    inset: 0;
    overflow: hidden;
    background: var(--bg);
  }

  .map {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    cursor: grab;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }

  .map:active {
    cursor: grabbing;
  }

  .labels {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    pointer-events: none;
    z-index: 5;
  }

  .scanlines {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 10;
    background: repeating-linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.015) 0px,
      rgba(0, 0, 0, 0.015) 1px,
      transparent 1px,
      transparent 3px
    );
  }

  .panel-shell {
    position: fixed;
    top: 0;
    bottom: 0;
    z-index: 40;
    max-width: 100vw;
    transition: transform 170ms ease-out;
  }

  .panel-shell.left {
    left: 0;
    transform: translateX(-101%);
  }

  .panel-shell.right {
    right: 0;
    transform: translateX(101%);
  }

  .panel-shell.open {
    transform: translateX(0);
  }

  .edge-tab {
    position: fixed;
    top: 10px;
    z-index: 35;
    padding: 0.42rem 0.6rem;
    font: inherit;
    font-size: 0.64rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
    cursor: pointer;
    white-space: nowrap;
  }

  .edge-tab.left {
    left: 10px;
  }

  .edge-tab.right {
    right: 10px;
  }

  .edge-tab:hover,
  .edge-tab:focus-visible {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .map-compass {
    position: fixed;
    bottom: 12px;
    z-index: 34;
    display: inline-flex;
    align-items: center;
    gap: 0.32rem;
    padding: 0.34rem 0.48rem;
    font: inherit;
    font-size: 0.68rem;
    line-height: 1;
    letter-spacing: 0.08em;
    color: var(--accent);
    background: var(--panel);
    border: 1px solid var(--accent-dim);
    box-shadow: 0 1px 0 rgba(27, 33, 29, 0.16);
    cursor: pointer;
  }

  .map-compass:hover,
  .map-compass:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .compass-arrow {
    display: inline-block;
    width: 0.78rem;
    text-align: center;
    transform-origin: 50% 50%;
    font-size: 0.78rem;
    line-height: 1;
  }

  .compass-n {
    font-size: 0.62rem;
    letter-spacing: 0.12em;
  }

  .banner-strip {
    position: fixed;
    top: 10px;
    z-index: 30;
    display: flex;
    justify-content: center;
    padding: 0 10px;
    pointer-events: none;
  }

  .banner {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    max-width: 100%;
    padding: 0.35rem 0.6rem;
    font-size: 0.68rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
  }

  .banner.error {
    border-color: var(--down);
    color: var(--down);
  }

  .bdot {
    width: 0.5rem;
    height: 0.5rem;
    flex: none;
    display: inline-block;
    background: var(--accent);
  }

  .banner.error .bdot {
    background: var(--down);
  }

  .btext {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .bretry {
    flex: none;
    padding: 0.1rem 0.4rem;
    font: inherit;
    font-size: 0.62rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--down);
    background: transparent;
    border: 1px solid var(--down);
    cursor: pointer;
  }

  .bretry:hover,
  .bretry:focus-visible {
    background: var(--down);
    color: #ffffff;
    outline: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .panel-shell {
      transition: none;
    }
  }
</style>
