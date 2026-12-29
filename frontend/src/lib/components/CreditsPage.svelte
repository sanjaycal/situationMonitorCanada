<script>
  import { onMount } from 'svelte'
  import { api } from '../api.js'
  import { formatUpdated, safeHref } from '../format.js'
  import {
    CENSUS_DATASET_URL,
    CENSUS_FALLBACK_LEVELS,
    CENSUS_LICENCE,
    CENSUS_LICENCE_URL,
    CENSUS_OPEN_DATA_URL,
    censusLevelName
  } from '../census.js'

  // Editorial copy per /api/status source id (licence, what we use, extra
  // links, notes). Unknown ids get a generic fallback so a new backend source
  // still appears on the credits page without touching this file.
  const SOURCE_COPY = {
    'election-2025': {
      licence: 'Open Government Licence – Canada',
      what: 'Official Voting Results for the 45th General Election (28 April 2025): summary tables 11/12, poll-by-poll results and the 2025 boundary files (Federal Electoral Districts and Polling Division Boundaries).',
      links: [
        {
          href: 'https://open.canada.ca/data/en/dataset/97a2a33c-54cc-4f2e-82c1-047ad8212f05',
          label: 'Open Government open data dataset ↗'
        }
      ],
      notes:
        '2025 raw data as prepared by fastCanadianElectionView. Advance and special ballots are included in the totals but have no polling-division geography. Static data is stored with the backend.'
    },
    'election-2021': {
      licence: 'Open Government Licence – Canada',
      what: 'Official Voting Results for the 44th General Election (20 September 2021): summary tables 11/12, poll-by-poll results and the 2021 boundary files (Federal Electoral Districts and Polling Division Boundaries).',
      links: [
        {
          href: 'https://open.canada.ca/data/en/dataset/97a2a33c-54cc-4f2e-82c1-047ad8212f05',
          label: 'Open Government open data dataset ↗'
        }
      ],
      notes:
        'Raw data via the 2021 preparation pipeline. Advance and special ballots are included in the totals but have no polling-division geography — mapped poll-level votes cover regular, mobile and special polling divisions only. Static data is stored with the backend.'
    },
    'weather-alerts': {
      licence: 'Open Government Licence – Canada',
      what: 'Public weather alerts via the MSC GeoMet API (weather-alerts collection), fetched live by the backend with a 10-minute cache. Active means not ended and not expired.',
      links: [
        {
          href: 'https://api.weather.gc.ca/collections/weather-alerts/items',
          label: 'MSC GeoMet weather-alerts API ↗'
        }
      ],
      notes:
        'Fetched only by the backend — the browser never calls weather.gc.ca or the GeoMet API directly. Alert polygons are simplified at 150 m and drawn over the land base.'
    },
    temperature: {
      licence: 'Open Government Licence – Canada · CC-BY 4.0 (Québec RSCQ)',
      what: 'Current temperatures — Environment and Climate Change Canada, MSC GeoMet SWOB real-time surface weather observations (Open Government Licence – Canada), merged with provincial networks: Québec MELCCFP Réseau de surveillance du climat du Québec (RSCQ) hourly observations and Manitoba Agriculture (AgriMaps) weather stations; fetched live by the backend. Voronoi-style nearest-station blended colour field with a black→purple→blue→green→yellow→red→white ramp.',
      links: [
        {
          href: 'https://api.weather.gc.ca/collections/swob-realtime/items',
          label: 'MSC GeoMet SWOB real-time API ↗'
        },
        {
          href: 'https://www.donneesquebec.ca/recherche/dataset/rscq-donnees-meteorologiques-horaires-recentes',
          label: 'Québec RSCQ hourly observations (Données Québec) ↗'
        },
        {
          href: 'https://www.gov.mb.ca/agriculture/weather/index.html',
          label: 'Manitoba Agriculture weather ↗'
        },
        {
          href: 'https://mbagweather.ca/partners/agol/hourly-data.csv',
          label: 'Manitoba AgriMaps hourly data ↗'
        }
      ],
      notes:
        'Fetched only by the backend: SWOB observations over a 75-minute window plus the latest observation from each Québec RSCQ and Manitoba Agriculture station, with priority dedupe (MSC > QC > MB) when stations are within 2 km, 5-minute cache. The 180×180-cell field is a Voronoi-style nearest-station blend (the 3 nearest stations weighted by 1/d³, so remote areas take the nearest station’s reading rather than a national average) over the fixed -60…+50 °C black→purple→blue→green→yellow→red→white ramp; lakes and ocean are masked out. The browser never calls weather.gc.ca, api.weather.gc.ca, donneesquebec.ca or mbagweather.ca directly.'
    },
    transit: {
      licence: 'Open data licences (see agencies below)',
      what: 'Live transit — GTFS-Realtime vehicle positions, trip updates (arrivals/predictions) and service alerts from Canadian transit agencies (TTC, BC Transit, Calgary Transit, Edmonton Transit Service, Grand River Transit, plus any configured keyed agencies), merged with static GTFS stops, routes and simplified route shapes. Fetched live by the backend.',
      links: [],
      notes:
        'Live feeds and static GTFS are fetched only by the backend (short TTL caches; static GTFS cached ~24 h). The browser never calls the transit agencies directly. Per-agency attribution, data sources and licences are listed in the rows below. Transit data is only requested when the transit layer is enabled and the map is zoomed into a city.'
    },
    'base-map': {
      licence: 'Open Government Licence – Canada',
      what: 'Natural Resources Canada — Atlas of Canada National Scale Data 1:1,000,000 (Landmass, Waterbodies, Islands, BoundaryLines): land fill with lake holes cut out, coastlines and lake shores, islands and internal provincial/territorial borders, combined with NRCan Atlas 1:1M rivers and Statistics Canada 2026 Road Network File roads & road labels.',
      links: [
        {
          href: 'https://natural-resources.canada.ca/maps-tools-and-publications/maps/atlas-canada',
          label: 'Atlas of Canada ↗'
        }
      ],
      notes:
        'Official Government of Canada base map; geometry is served as pre-built tiles from the backend tile catalog (country, 4×4 region and city coverage tiles; GCS-backed in the deployed reader). Projected to the Elections Canada Lambert Conformal Conic (GRS80) map space; no runtime fetch from NRCan or Statistics Canada. Ridings and polling divisions are clipped to this real land mask.'
    },
    'base-map-rivers': {
      licence: 'Open Government Licence – Canada',
      what: 'Natural Resources Canada — Atlas of Canada National Scale Data 1:1,000,000 — Rivers (AC_1M_Rivers_sparse): major rivers and lake centerlines for the blue river layer, reprojected, clipped to Canada, simplified lightly and aligned to electoral boundaries where a river follows one (e.g. the Bow River along Calgary Confederation).',
      links: [],
      notes: 'Stored with the backend and streamed as tiles on demand; no runtime fetch.'
    },
    'base-map-roads': {
      licence: 'Open Government Licence – Canada',
      what: 'Statistics Canada — 2026 Road Network File (RNF) streets and highways for the grey ROADS layer, plus road-label anchors derived from RNF attributes (text, map-space midpoint, direction, arc length) for the ROAD LABELS overlay. Tiled across country, region and city coverage levels; RNF ranks are progressively included by level (major ranks at country/region overview, all RANK 1–5 street detail in city tiles).',
      links: [
        {
          href: 'https://open.canada.ca/en/open-government-licence-canada',
          label: 'Open Government Licence – Canada ↗'
        }
      ],
      notes:
        '2026 Census Road Network File (RNF) streams from the backend tile catalog (base/roads + base/road-labels); no runtime fetch from Statistics Canada. Road lines preserve the RNF map-space alignment with the base map and riding boundaries; road labels are assigned to tiles by anchor and decluttered in the browser.'
    },
    'base-map-rnf': {
      licence: 'Open Government Licence – Canada',
      what: 'Statistics Canada — 2026 Census Road Network File (RNF): 2,225,125 road arcs across RANK 1–5 (22,526 / 40,644 / 95,143 / 247,670 / 1,839,142), projected from Statistics Canada Lambert (EPSG:3347) into the app map space. Official ArcGIS REST services: 2026 Road Network File MapServer and Generalized Road Network File MapServer on geo.statcan.gc.ca.',
      links: [
        {
          href: 'https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer',
          label: '2026 Road Network File MapServer ↗'
        },
        {
          href: 'https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Generalized_Road_Network_File/MapServer',
          label: 'Generalized Road Network File MapServer ↗'
        },
        {
          href: 'https://open.canada.ca/en/open-government-licence-canada',
          label: 'Open Government Licence – Canada ↗'
        }
      ],
      notes:
        'Credit: Statistics Canada, 2026 Road Network File — Open Government Licence – Canada. RNF is the official 2026 Census road network and replaces the older National Road Network source for the base-map ROADS and ROAD LABELS layers. Streamed from the backend tile catalog as base/roads and base/road-labels tiles: country tiles keep major ranks only for legibility, region tiles add more ranks, and city-coverage tiles include street-level RANK 1–5 detail; road labels use RNF NAME/TYPE/DIR attributes for major roads. Data is prepared and stored with the backend/GCS tile DB; the browser never calls geo.statcan.gc.ca directly.'
    }
  }

  const BASE_LAND_DETAIL = 'Atlas of Canada 1:1M — landmass, waterbodies, islands & boundaries'

  // Built-in fallback rows: shown immediately while /api/status loads and kept
  // if it fails, so the credits page always renders a complete source list.
  const FALLBACK_SOURCES = [
    {
      id: 'election-2025',
      name: '2025 Canadian federal election',
      provider: 'Elections Canada',
      url: 'https://www.elections.ca/',
      detail: '343 ridings · official voting results',
      updated: '2025-04-28',
      ready: true
    },
    {
      id: 'election-2021',
      name: '2021 Canadian federal election',
      provider: 'Elections Canada',
      url: 'https://www.elections.ca/',
      detail: '338 ridings · official voting results',
      updated: '2021-09-20',
      ready: true
    },
    {
      id: 'weather-alerts',
      name: 'Weather alerts',
      provider: 'Environment and Climate Change Canada',
      url: 'https://weather.gc.ca/',
      detail: 'active weather alerts (live feed)',
      updated: null,
      ready: true
    },
    {
      id: 'temperature',
      name: 'Current temperatures',
      provider: 'Environment and Climate Change Canada · MELCCFP RSCQ · Manitoba Agriculture',
      url: 'https://weather.gc.ca/',
      detail: 'current station temperatures (live feed)',
      updated: null,
      ready: true
    },
    {
      id: 'transit',
      name: 'Live Transit',
      provider: 'TTC · BC Transit · Calgary Transit · ETS · GRT',
      url: 'https://www.ttc.ca/',
      detail: 'live transit vehicles, arrivals & alerts (GTFS-RT)',
      updated: null,
      ready: true
    },
    {
      id: 'census-2026',
      name: '2026 Census boundary files',
      provider: 'Statistics Canada',
      url: 'https://www12.statcan.gc.ca/census-recensement/2026/geo/sip-pis/boundary-limites/index2026-eng.cfm?year=26',
      detail: 'Provinces, regions, FED, CD, CCS, CSD, ADA, DA, DB · 2026 Census Boundary Files',
      updated: '2026-11-18',
      ready: true
    },
    {
      id: 'base-map',
      name: 'Canada base map',
      provider: 'Natural Resources Canada · Statistics Canada',
      url: 'https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520',
      detail: 'Atlas of Canada 1:1M land, water, islands, boundaries · rivers · StatCan 2026 RNF roads',
      updated: null,
      ready: true
    }
  ]

  // Built-in transit attribution fallback rows (used when /api/transit/cities
  // is unavailable, e.g. while showing the static fallback source list).
  const FALLBACK_TRANSIT_CITIES = [
    {
      id: 'toronto',
      name: 'Toronto',
      agency: 'TTC',
      province: 'ON',
      modes: ['bus', 'streetcar', 'subway'],
      attribution: 'Toronto Transit Commission (TTC) — GTFS-RT vehicle positions, trip updates and alerts + static GTFS schedules.',
      source_urls: ['https://open.toronto.ca/dataset/ttc-routes-and-schedules/'],
      license_url: 'https://open.toronto.ca/open-data-license/'
    },
    {
      id: 'victoria',
      name: 'Victoria',
      agency: 'BC Transit',
      province: 'BC',
      modes: ['bus'],
      attribution: 'BC Transit — Victoria Regional Transit System GTFS-RT feeds and static GTFS.',
      source_urls: ['https://www.bctransit.com/'],
      license_url: 'https://www.bctransit.com/open-data'
    },
    {
      id: 'calgary',
      name: 'Calgary',
      agency: 'Calgary Transit',
      province: 'AB',
      modes: ['bus', 'rail'],
      attribution: 'Calgary Transit — City of Calgary Open Data GTFS-RT feeds and static GTFS.',
      source_urls: ['https://data.calgary.ca/'],
      license_url: 'https://data.calgary.ca/'
    },
    {
      id: 'edmonton',
      name: 'Edmonton',
      agency: 'Edmonton Transit Service',
      province: 'AB',
      modes: ['bus', 'rail'],
      attribution: 'Edmonton Transit Service (ETS) — GTFS-RT feeds and static GTFS.',
      source_urls: ['https://www.edmonton.ca/ets'],
      license_url: 'https://open.alberta.ca/licence'
    },
    {
      id: 'waterloo',
      name: 'Kitchener–Waterloo',
      agency: 'Grand River Transit',
      province: 'ON',
      modes: ['bus', 'streetcar'],
      attribution: 'Grand River Transit (Region of Waterloo) — GTFS-RT feeds and merged bus + ION static GTFS.',
      source_urls: ['https://www.grt.ca/'],
      license_url: 'https://www.regionofwaterloo.ca/en/regional-government/open-data.aspx'
    }
  ]

  // Official provincial city hydrography attribution fallback (used until the
  // /api/base/city-water manifest metadata arrives or if unavailable). Mirrors
  // the manifest's per-city official sources, licences and covered cities.
  const FALLBACK_CITY_WATER = {
    grouped: [
      {
        province: 'ON',
        sourceName: 'Ontario Hydro Network (OHN) — Waterbody + Watercourse (Land Information Ontario / Geospatial Ontario, Government of Ontario)',
        attribution: "Contains information licensed under the Open Government Licence – Ontario. © King's Printer for Ontario.",
        license: 'Open Government Licence – Ontario',
        url: 'https://geohub.lio.gov.on.ca/datasets/mnrf::ontario-hydro-network-ohn-waterbody',
        cities: ['Toronto', 'Kitchener–Waterloo', 'Ottawa (Ontario side)']
      },
      {
        province: 'BC',
        sourceName: 'BC Freshwater Atlas (lakes, rivers, manmade waterbodies, stream network, bays & channels) + TRIM Enhanced Base Map Ocean (GeoBC / DataBC, Government of British Columbia)',
        attribution: 'Contains information licensed under the Open Government Licence – British Columbia.',
        license: 'Open Government Licence – British Columbia',
        url: 'https://catalogue.data.gov.bc.ca/dataset/freshwater-atlas',
        cities: ['Vancouver', 'Victoria']
      },
      {
        province: 'AB',
        sourceName: 'Alberta Base Features Hydrography — Base Waterbody Polygon (20K) + Stream (20K) (Alberta Environment and Protected Areas, Government of Alberta)',
        attribution: 'Contains information licensed under the Open Government Licence – Alberta.',
        license: 'Open Government Licence – Alberta',
        url: 'https://geospatial.alberta.ca/titan/rest/services/base/base_water_feature_gcs_nad83/MapServer',
        cities: ['Calgary', 'Edmonton']
      },
      {
        province: 'QC',
        sourceName: "Géobase du réseau hydrographique du Québec (GRHQ) — surfaces et réseau linéaire (Ministère des Ressources naturelles et des Forêts / Ministère de l'Environnement, de la Lutte contre les changements climatiques, de la Faune et des Parcs, Gouvernement du Québec)",
        attribution: "Source : Ministère des Ressources naturelles et des Forêts (MRNF) et Ministère de l'Environnement, de la Lutte contre les changements climatiques, de la Faune et des Parcs (MELCCFP), Gouvernement du Québec — GRHQ, CC-BY 4.0.",
        license: 'Creative Commons Attribution 4.0 International (CC-BY 4.0)',
        url: 'https://www.donneesquebec.ca/recherche/dataset/grhq',
        cities: ['Montréal', 'Ottawa (Québec side)']
      }
    ],
    cities: [
      { id: 'toronto', name: 'Toronto', province: 'ON' },
      { id: 'vancouver', name: 'Vancouver', province: 'BC' },
      { id: 'victoria', name: 'Victoria', province: 'BC' },
      { id: 'montreal', name: 'Montréal', province: 'QC' },
      { id: 'ottawa', name: 'Ottawa', province: 'ON' },
      { id: 'calgary', name: 'Calgary', province: 'AB' },
      { id: 'edmonton', name: 'Edmonton', province: 'AB' },
      { id: 'waterloo', name: 'Kitchener–Waterloo', province: 'ON' }
    ]
  }

  // Known official provincial hydrography licences: canonical manifest names,
  // short labels and licence URLs (used for links and the licence cell).
  const CITY_WATER_LICENCES = [
    {
      match: /ontario/i,
      name: 'Open Government Licence – Ontario',
      label: 'OGL–Ontario',
      url: 'https://www.ontario.ca/page/open-government-licence-ontario'
    },
    {
      match: /british columbia/i,
      name: 'Open Government Licence – British Columbia',
      label: 'OGL–British Columbia',
      url: 'https://www2.gov.bc.ca/gov/content/data/open-data/open-government-licence-bc'
    },
    {
      match: /alberta/i,
      name: 'Open Government Licence – Alberta',
      label: 'OGL–Alberta',
      url: 'https://open.alberta.ca/licence'
    },
    {
      match: /cc-by|creative commons/i,
      name: 'Creative Commons Attribution 4.0 International (CC-BY 4.0)',
      label: 'CC-BY 4.0 (Québec)',
      url: 'https://creativecommons.org/licenses/by/4.0/'
    }
  ]
  const CITY_WATER_SOURCE_LABELS = [
    [/geohub\.lio\.gov\.on\.ca/, 'Ontario GeoHub — OHN'],
    [/donneesquebec\.ca/, 'Données Québec — GRHQ'],
    [/data\.gov\.bc\.ca/, 'BC Freshwater Atlas'],
    [/geospatial\.alberta\.ca/, 'Alberta Base Hydrography']
  ]

  let liveStatus = $state(null)
  let statusError = $state('')
  let statusLoading = $state(true)
  let transitCities = $state([])
  let transitCitiesError = $state('')
  let cityWaterManifest = $state(null)
  let censusMeta = $state(null)

  function workerSummary(worker) {
    if (!worker || typeof worker !== 'object') return ''
    const roles = worker.roles && typeof worker.roles === 'object' ? worker.roles : {}
    const parts = []
    for (const key of ['transit', 'refresh']) {
      const r = roles[key]
      if (!r) continue
      parts.push(`${key} ${r.running ? 'running' : 'stopped'}${r.pid ? ` (pid ${r.pid})` : ''}`)
    }
    if (!parts.length && typeof worker.running === 'boolean') {
      return `worker ${worker.running ? 'running' : 'stopped'}`
    }
    return parts.join(' · ')
  }

  function linkLabel(href) {
    try {
      return new URL(href).hostname.replace(/^www\./, '') + ' ↗'
    } catch {
      return href
    }
  }

  function makeRow(s, copy = {}, overrides = {}) {
    const links = []
    const main = safeHref(s.url)
    if (main) links.push({ href: main, label: linkLabel(main) })
    for (const extra of copy.links ?? []) {
      const href = safeHref(extra.href)
      if (href && !links.some((l) => l.href === href)) links.push({ href, label: extra.label })
    }
    return {
      id: s.id,
      name: s.name || s.id,
      ready: s.ready !== false,
      provider: s.provider || '—',
      detail: overrides.detail ?? s.detail ?? '',
      updated: s.updated || null,
      licence: copy.licence ?? 'See provider',
      what: copy.what ?? (s.detail || 'Data provided by ' + (s.provider || 'the provider') + '.'),
      notes: copy.notes ?? 'See the provider site for licence, methodology and attribution details.',
      links
    }
  }

  // Data sources are built from /api/status `sources` (name, provider, detail,
  // updated, link) with per-id editorial copy; unknown ids get a fallback. The
  // backend's combined `base-map` source covers the Government of Canada base
  // datasets, so it expands into NRCan Atlas of Canada 1:1M (land, water,
  // islands, boundaries), NRCan rivers, Statistics Canada 2026 RNF roads &
  // road labels, and the official provincial city hydrography row.
  function makeTransitCityRow(city) {
    const modes = Array.isArray(city.modes) ? city.modes.join(', ') : ''
    const sources = Array.isArray(city.source_urls) ? city.source_urls.filter((u) => safeHref(u)) : []
    const licenceUrl = safeHref(city.license_url)
    const extraLinks = []
    for (const href of sources.slice(1)) extraLinks.push({ href, label: linkLabel(href) })
    if (licenceUrl && !extraLinks.some((l) => l.href === licenceUrl)) {
      extraLinks.push({ href: licenceUrl, label: `Licence — ${linkLabel(licenceUrl)}` })
    }
    return makeRow(
      {
        id: `transit-${city.id}`,
        name: `${city.name} — ${city.agency || 'transit'}`,
        provider: [city.agency, city.province].filter(Boolean).join(' · '),
        url: sources[0] || licenceUrl || '',
        detail: `live transit${modes ? ' · ' + modes : ''} · GTFS-RT + static GTFS`,
        updated: null,
        ready: true
      },
      {
        licence:
          city.licence ||
          (licenceUrl ? linkLabel(licenceUrl).replace(' ↗', '') + ' terms' : 'Agency open data terms'),
        what:
          city.attribution ||
          `${city.agency || city.name} live transit data (${modes || 'transit'}) — GTFS-Realtime vehicle positions, trip updates and service alerts plus static GTFS stops, routes and shapes, fetched live by the backend.`,
        links: extraLinks,
        notes: `${city.note ? city.note + ' ' : ''}Fetched only by the backend (GTFS-Realtime feeds + static GTFS cache); the browser never calls the agency directly. Loaded only when the transit layer is enabled and the map is zoomed into the city.`
      }
    )
  }

  function cityWaterLinkLabel(href) {
    for (const [re, label] of CITY_WATER_SOURCE_LABELS) if (re.test(href)) return label + ' ↗'
    return linkLabel(href)
  }

  /** Per-source groups from the live manifest's per-city `source` objects
   *  (falling back to the static official provincial descriptions). */
  function cityWaterGroups(m) {
    const fallback = FALLBACK_CITY_WATER.grouped
    const cities = Array.isArray(m?.cities) ? m.cities : []
    const groups = new Map()
    for (const c of cities) {
      if (!c || !c.id) continue
      const src = c.source && typeof c.source === 'object' ? c.source : null
      const prov = String(c.province || '').toUpperCase()
      const fb = fallback.find((g) => g.province === prov) || null
      const name = src?.name || fb?.sourceName || ''
      const license = src?.license || fb?.license || ''
      const key = `${prov}|${name}|${license}`
      if (!groups.has(key)) {
        const urls = []
        for (const u of [src?.url, ...(Array.isArray(src?.urls) ? src.urls : [])]) {
          if (typeof u === 'string' && u.startsWith('https://') && !urls.includes(u)) urls.push(u)
        }
        if (!urls.length && fb?.url) urls.push(fb.url)
        groups.set(key, {
          province: prov,
          sourceName: name,
          attribution: src?.attribution || fb?.attribution || '',
          license,
          urls,
          cities: []
        })
      }
      const g = groups.get(key)
      const cityName = c.name || c.id
      if (!g.cities.includes(cityName)) g.cities.push(cityName)
    }
    return groups.size
      ? [...groups.values()]
      : fallback.map((g) => ({ ...g, urls: [g.url] }))
  }

  function cityWaterLinks(groups) {
    const links = []
    const seen = new Set()
    const add = (href, label) => {
      const safe = safeHref(href)
      if (!safe || seen.has(safe)) return
      seen.add(safe)
      links.push({ href: safe, label })
    }
    for (const g of groups) for (const u of g.urls || []) add(u, cityWaterLinkLabel(u))
    const licText = groups.map((g) => String(g.license || '')).join(' ; ')
    for (const item of CITY_WATER_LICENCES) {
      if (item.match.test(licText)) add(item.url, item.label + ' ↗')
    }
    if (!links.length) {
      for (const g of FALLBACK_CITY_WATER.grouped) add(g.url, cityWaterLinkLabel(g.url))
      for (const item of CITY_WATER_LICENCES) add(item.url, item.label + ' ↗')
    }
    return links
  }

  function cityWaterLicenceText(groups) {
    const licText = groups.map((g) => String(g.license || '')).join(' ; ')
    const names = CITY_WATER_LICENCES.filter((item) => item.match.test(licText)).map((item) => item.name)
    if (names.length) return names.join(' · ')
    return [...new Set(groups.map((g) => String(g.license || '').trim()).filter(Boolean))].join(' · ') || 'Open data licences'
  }

  function makeCityWaterRow() {
    const m = cityWaterManifest
    const groups = cityWaterGroups(m)
    const list = Array.isArray(m?.cities) && m.cities.length ? m.cities : FALLBACK_CITY_WATER.cities
    const names = list.map((c) => c?.name || c?.id).filter(Boolean)
    const provs = [...new Set(groups.map((g) => g.province).filter(Boolean))]
    const licence = cityWaterLicenceText(groups)
    const attributions = [...new Set(groups.map((g) => String(g.attribution || '').trim()).filter(Boolean))]
    const links = cityWaterLinks(groups)
    const sourceList = groups
      .map(
        (g) =>
          `${g.cities.join(', ')}${g.province ? ` (${g.province})` : ''}: ${g.sourceName} — ${g.license}`
      )
      .join(' · ')
    const what = `Official provincial hydrography for accurate city-scale water polygons with islands triangulated as opaque land fill (#e8e4d8), shoreline lines and river lines — ${sourceList}. Extracted from official open-data services and pre-triangulated offline by the backend.`
    const notes = `${attributions.join(' ')} Official government hydrography only — no crowd-sourced map data. Fetched only by the backend at build/prepare time; the browser requests just the manifest and pre-built buffers (water fill, island land fill, shoreline and rivers), and only once zoomed into a covered city — never at country zoom. Ottawa merges the Ontario Hydro Network (Ontario side) with Québec GRHQ (Québec side); US-side waters are omitted (outside-Canada base background) and BC water is clipped against US Census TIGERweb land. Loaded cities stay drawn while their region intersects the view, including when zooming out past fade_from_m. The overlay hides when LAKES is switched off; the RIVERS toggle controls the city river lines.`
    return makeRow(
      {
        id: 'city-hydrography',
        name: 'City shorelines & water bodies',
        provider: 'Provincial governments — Ontario · British Columbia · Alberta · Québec',
        url: '',
        detail: `${provs.length ? provs.join(' · ') : 'ON · BC · AB · QC'} · ${names.length} cities · official provincial hydrography`,
        updated: m?.generated_at || null,
        ready: true
      },
      { licence, what, links, notes }
    )
  }

  const CENSUS_FALLBACK_SOURCE = FALLBACK_SOURCES.find((s) => s.id === 'census-2026')

  function makeCensusRow(s) {
    const m = censusMeta
    const src = m && typeof m.source === 'object' && m.source ? m.source : {}
    const dataset = safeHref(src.dataset_url) || safeHref(s.url) || CENSUS_DATASET_URL
    const openData = safeHref(src.open_data_url) || CENSUS_OPEN_DATA_URL
    const licenceUrl = safeHref(src.licence_url) || CENSUS_LICENCE_URL
    const licence = src.licence || CENSUS_LICENCE
    const levels = Array.isArray(m?.levels) && m.levels.length ? m.levels : CENSUS_FALLBACK_LEVELS
    const levelNames = levels.map((l) => (l ? censusLevelName(l.id, levels) : '')).filter(Boolean)
    const count = levels.length
    const links = []
    if (openData && openData !== dataset) {
      links.push({ href: openData, label: 'Open Government open data — 2026 Census ↗' })
    }
    if (licenceUrl) links.push({ href: licenceUrl, label: 'Open Government Licence – Canada ↗' })
    return makeRow(
      {
        ...s,
        name: s.name || '2026 Census boundary files',
        provider: s.provider || 'Statistics Canada',
        url: dataset,
        detail: `${count} boundary levels · generalized cartographic boundary files · ${licence}`,
        updated: s.updated || '2026-11-18',
        ready: s.ready !== false
      },
      {
        licence,
        what: `Statistics Canada — 2026 Census Boundary Files (Generalized cartographic boundary files): ${levelNames.join(', ')}. Official 2026 Census geography published as Esri REST services on geo.statcan.gc.ca, prepared offline in the Elections Canada Lambert Conformal Conic map space and rendered as an indigo WebGL boundary overlay with map pick, hover/click details, feature outline and per-level search. Tiled levels (dissemination blocks, or dissemination areas when tiled) load visible map tiles on demand only when zoomed in (viewport width ≤ ~90 km); full levels are searchable.`,
        links,
        notes: `Statistics Canada, 2026 Census Boundary Files — ${licence}. Levels included: ${levelNames.join(', ')} (${count}). Data is not stored in this repository; prepared files live with the backend and are served same-origin (manifest, features, pick and feature detail endpoints; full-level boundary geometry streams through the unified tile catalog at census/2026/<level>/borders, while tiled levels add /tiles/<level> plus per-tile borders, pick and feature endpoints). Dissemination blocks are tiled and only fetched for the visible viewport at deep zoom; the browser never calls geo.statcan.gc.ca directly.`
      }
    )
  }

  const sourceRows = $derived.by(() => {
    const live = Array.isArray(liveStatus?.sources) && liveStatus.sources.length > 0
    const list = live ? liveStatus.sources : FALLBACK_SOURCES
    const citySource =
      transitCities.length > 0
        ? transitCities
        : live && !transitCitiesError
          ? []
          : FALLBACK_TRANSIT_CITIES
    const cityRows = citySource.map(makeTransitCityRow)
    const hasCensusRow = list.some((s) => s.id === 'census-2026')
    const rows = list.flatMap((s) => {
      if (s.id === 'census-2026') return [makeCensusRow(s)]
      if (s.id !== 'base-map') {
        const row = makeRow(s, SOURCE_COPY[s.id] ?? {})
        if (s.id === 'transit') {
          return hasCensusRow
            ? [row, ...cityRows]
            : [row, ...cityRows, makeCensusRow(CENSUS_FALLBACK_SOURCE)]
        }
        return [row]
      }
      const ready = s.ready !== false
      return [
        makeRow(
          {
            ...s,
            name: 'Canada base map',
            provider: 'Natural Resources Canada',
            url: 'https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520',
            detail: BASE_LAND_DETAIL
          },
          SOURCE_COPY['base-map']
        ),
        makeRow(
          {
            id: 'base-map-rivers',
            name: 'Rivers',
            provider: 'Natural Resources Canada',
            url: 'https://natural-resources.canada.ca/',
            detail: 'Atlas of Canada 1:1,000,000 — Rivers',
            updated: null,
            ready
          },
          SOURCE_COPY['base-map-rivers']
        ),
        makeRow(
          {
            id: 'base-map-roads',
            name: 'Roads & highway labels',
            provider: 'Statistics Canada',
            url: 'https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer',
            detail: '2026 Road Network File (RNF) · roads & road labels',
            updated: null,
            ready
          },
          SOURCE_COPY['base-map-roads']
        ),
        makeRow(
          {
            id: 'base-map-rnf',
            name: '2026 Road Network File',
            provider: 'Statistics Canada',
            url: 'https://geo.statcan.gc.ca/geo_wa/rest/services/2026/Road_Network_File/MapServer',
            detail: '2026 Census RNF · RANK 1–5 roads & labels · 2,225,125 arcs',
            updated: null,
            ready
          },
          SOURCE_COPY['base-map-rnf']
        ),
        makeCityWaterRow()
      ]
    })
    if (!rows.some((r) => r.id === 'transit') && cityRows.length) return [...rows, ...cityRows]
    return rows
  })

  onMount(async () => {
    const [stRes, tcRes, cwRes] = await Promise.allSettled([
      api.status(),
      api.transitCities(),
      api.cityWaterManifest()
    ])
    if (stRes.status === 'fulfilled') {
      const doc = stRes.value
      if (doc && Array.isArray(doc.sources) && doc.sources.length) {
        liveStatus = doc
      } else {
        statusError = 'unexpected status response'
      }
    } else {
      const err = stRes.reason
      statusError = err?.message ? String(err.message) : String(err)
    }
    if (tcRes.status === 'fulfilled' && Array.isArray(tcRes.value?.cities)) {
      transitCities = tcRes.value.cities
    } else {
      const err = tcRes.reason
      transitCitiesError = err?.message ? String(err.message) : String(err)
    }
    if (cwRes.status === 'fulfilled' && cwRes.value && Array.isArray(cwRes.value.cities)) {
      cityWaterManifest = cwRes.value
    }
    // Enrich the 2026 Census row from its manifest only when the live status
    // reports the census source ready; otherwise the static official fallback
    // (levels/licence/links) is shown without probing an unavailable endpoint.
    const censusSource = liveStatus?.sources?.find((s) => s && s.id === 'census-2026')
    if (censusSource && censusSource.ready !== false) {
      try {
        const cm = await api.censusMeta()
        if (cm && Array.isArray(cm.levels)) censusMeta = cm
      } catch {
        // keep the static official fallback row
      }
    }
    statusLoading = false
  })
</script>

<svelte:head>
  <title>Credits &amp; Sources — Situation Monitor Canada</title>
</svelte:head>

<div class="credits">
  <div class="scanlines" aria-hidden="true"></div>

  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <div class="brand-line">Situation Monitor <span class="slashes">//</span> Canada</div>
        <p>Credits · data sources · software</p>
      </div>
      <a class="back" href="/">← Back to map</a>
    </div>
  </header>

  <main class="page">
    <section class="intro">
      <div class="kicker">
        <span class="gnum">00</span><span class="micro">credits</span>
        <span class="rule" aria-hidden="true"></span><span class="idx">v0.1</span>
      </div>
      <h1>Credits &amp; Sources</h1>
      <p class="lede">
        Everything this monitor draws on — official election results, live weather alerts and current
        temperatures, the open base map and the open-source tools behind them. External links open the providers' own
        sites in a new tab; the dashboard itself only talks to its backend.
      </p>
    </section>

    <section class="group" aria-labelledby="data-sources">
      <div class="kicker">
        <span class="gnum">01</span><span class="micro" id="data-sources">data sources</span>
        <span class="rule" aria-hidden="true"></span>
        <span class="idx"
          >{sourceRows.length} entries{statusLoading
            ? ' · loading…'
            : statusError
              ? ' · static fallback'
              : ''}</span
        >
      </div>
      {#if statusError}
        <p class="srcnote" role="status">
          Live source status unavailable ({statusError}) — showing the built-in fallback list.
        </p>
      {/if}
      {#if liveStatus?.worker}
        <p class="workernote" role="status">
          Backend workers: {workerSummary(liveStatus.worker) || (liveStatus.worker.running ? 'running' : 'stopped')}
        </p>
      {/if}
      <div class="entries">
        {#each sourceRows as row (row.id)}
          <article class="entry">
            <div class="entry-head">
              <div class="entry-title">
                <span
                  class={['sdot', !row.ready && 'off']}
                  title={row.ready ? 'ready' : 'not ready'}
                  aria-hidden="true"
                ></span>
                <h2>{row.name}</h2>
              </div>
              <span class="licence">{row.licence}</span>
            </div>
            <p class="provider">
              {row.provider}{#if row.detail}{' · '}{row.detail}{/if}{#if row.updated}{' · updated '}{formatUpdated(
                  row.updated
                )}{/if}{' · '}<span class={row.ready ? 'ok' : 'bad'}
                >{row.ready ? 'ready' : 'not ready'}</span
              >
            </p>
            <dl class="meta">
              <div>
                <dt>What we use</dt>
                <dd>{row.what}</dd>
              </div>
              {#if row.links.length}
                <div>
                  <dt>Links</dt>
                  <dd>
                    {#each row.links as link, i (link.href)}
                      {#if i > 0}<span class="dot" aria-hidden="true"> · </span>{/if}<a
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer">{link.label}</a
                      >
                    {/each}
                  </dd>
                </div>
              {/if}
              <div>
                <dt>Notes</dt>
                <dd class="dim">{row.notes}</dd>
              </div>
            </dl>
          </article>
        {/each}
      </div>
    </section>

    <section class="group" aria-labelledby="software-tools">
      <div class="kicker">
        <span class="gnum">02</span><span class="micro" id="software-tools">software &amp; tools</span>
        <span class="rule" aria-hidden="true"></span><span class="idx">7 entries</span>
      </div>
      <div class="sw-list">
        <div class="sw-row">
          <div class="sw-name">Blood programming language</div>
          <div class="sw-desc">
            <span class="mono">anomalyco/blood</span>, v0.0.19 (pre-alpha) — backend HTTP server and
            live weather pipeline.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Svelte 5 + Vite 6</div>
          <div class="sw-desc">Frontend framework and build tooling.</div>
        </div>
        <div class="sw-row">
          <div class="sw-name">WebGL2</div>
          <div class="sw-desc">
            Map rendering in the browser — all geometry is precomputed on the backend.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Mapbox earcut</div>
          <div class="sw-desc">
            Triangulation in the data-prep scripts (vendored in
            <span class="mono">backend/scripts/vendor/earcut.mjs</span>). ISC licence.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Shapely / GEOS</div>
          <div class="sw-desc">Offline polygon preparation for the land base. BSD licence.</div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Share Tech Mono</div>
          <div class="sw-desc">
            Carrois Type Design; bundled via <span class="mono">@fontsource/share-tech-mono</span>.
            SIL Open Font License 1.1.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Design &amp; geometry lineage</div>
          <div class="sw-desc">
            <span class="mono">byelectionView</span> (visual language) and
            <span class="mono">fastCanadianElectionView</span> (election data prep and view maths).
          </div>
        </div>
      </div>
    </section>

    <section class="group" aria-labelledby="notes">
      <div class="kicker">
        <span class="gnum">03</span><span class="micro" id="notes">notes</span>
        <span class="rule" aria-hidden="true"></span><span class="idx">4 points</span>
      </div>
      <div class="notes">
        <div class="note-row">
          <div class="note-name">Hosting</div>
          <div class="note-desc">
            Static map data (election results and geometry, the official Government of Canada
            base map from Natural Resources Canada and Statistics Canada 2026 Road Network File
            roads, official provincial city hydrography, and the 2026 Census boundary files) is
            served from this backend's tiled data plane (country / region / city tiles; backed by
            a GCS tile DB in the deployed reader) so the app does not rely on source providers
            at runtime. Only weather alerts, current temperatures and transit feeds are refreshed
            live by the backend.
          </div>
        </div>
        <div class="note-row">
          <div class="note-name">Network</div>
          <div class="note-desc">
            The browser only talks to this backend on the same origin. External links on this page
            are informational and open in a new tab.
          </div>
        </div>
        <div class="note-row">
          <div class="note-name">Coordinates</div>
          <div class="note-desc">
            All geometry is in origin-relative Elections Canada Lambert Conformal Conic (GRS80)
            metres; the frontend only applies a scale and offset.
          </div>
        </div>
        <div class="note-row">
          <div class="note-name">Scope</div>
          <div class="note-desc">
            This is a local situation dashboard — not an official Elections Canada or Environment
            and Climate Change Canada product.
          </div>
        </div>
      </div>
    </section>

    <section class="group" aria-labelledby="about-app">
      <div class="kicker">
        <span class="gnum">04</span><span class="micro" id="about-app">about</span>
        <span class="rule" aria-hidden="true"></span><span class="idx">v0.1</span>
      </div>
      <div class="sw-list">
        <div class="sw-row">
          <div class="sw-name">Application</div>
          <div class="sw-desc">Situation Monitor Canada · v0.1</div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Build</div>
          <div class="sw-desc">
            Local situation dashboard · single Blood backend · Svelte 5 + WebGL2 frontend.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Base map credit</div>
          <div class="sw-desc">
            Natural Resources Canada Atlas of Canada 1:1M (Landmass, Waterbodies, Islands,
            BoundaryLines; Rivers) · Statistics Canada 2026 Road Network File (RNF) roads &amp;
            labels, Open Government Licence – Canada; official provincial hydrography for city
            water (OHN · BC Freshwater Atlas + TRIM · Alberta Base Features Hydrography · Québec
            GRHQ), projected to the Elections Canada Lambert Conformal Conic (GRS80) map space;
            streamed as tiles from the backend tile catalog.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Scope</div>
          <div class="sw-desc">
            A local dashboard for situational awareness — not an official Elections Canada,
            Environment and Climate Change Canada, Natural Resources Canada, Statistics Canada or
            provincial government product.
          </div>
        </div>
      </div>
    </section>
  </main>

  <footer class="foot">
    <div class="foot-inner">
      <span>Situation Monitor Canada · v0.1 — local situation dashboard · single Blood backend · Svelte 5 + WebGL2 frontend</span>
      <a href="/">← Back to map</a>
    </div>
  </footer>
</div>

<style>
  .credits {
    position: fixed;
    inset: 0;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--bg);
    color: var(--text);
  }

  .scanlines {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background: repeating-linear-gradient(
      to bottom,
      rgba(0, 0, 0, 0.015) 0px,
      rgba(0, 0, 0, 0.015) 1px,
      transparent 1px,
      transparent 3px
    );
  }

  .topbar {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
  }

  .topbar-inner {
    max-width: 908px;
    margin: 0 auto;
    padding: 0.8rem 1.5rem 0.7rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  .brand {
    min-width: 0;
  }

  .brand-line {
    font-size: 0.95rem;
    letter-spacing: 0.11em;
    line-height: 1.2;
    text-transform: uppercase;
    color: var(--accent);
  }

  .slashes {
    color: var(--dim);
    letter-spacing: 0.04em;
  }

  .brand p {
    margin: 0.25rem 0 0;
    font-size: 0.6rem;
    letter-spacing: 0.13em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .back {
    flex: none;
    padding: 0.4rem 0.6rem;
    font-size: 0.66rem;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    text-decoration: none;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
    white-space: nowrap;
  }

  .back:hover,
  .back:focus-visible {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .page {
    position: relative;
    z-index: 1;
    max-width: 908px;
    margin: 0 auto;
    padding: 1.7rem 1.5rem 2.4rem;
  }

  .kicker {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .kicker .micro {
    white-space: nowrap;
    color: var(--text);
  }

  .gnum {
    font-size: 0.62rem;
    letter-spacing: 0.1em;
    color: var(--accent);
  }

  .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line);
  }

  .idx {
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--dim);
    white-space: nowrap;
  }

  h1 {
    margin: 0.45rem 0 0;
    font-size: 1.7rem;
    font-weight: normal;
    letter-spacing: 0.04em;
    line-height: 1.15;
    text-transform: uppercase;
    text-wrap: balance;
  }

  .lede {
    margin: 0.65rem 0 0;
    max-width: 68ch;
    font-size: 0.78rem;
    line-height: 1.65;
    color: var(--dim);
  }

  .group {
    margin-top: 1.9rem;
  }

  .srcnote {
    margin: 0.55rem 0 0;
    padding: 0.3rem 0.5rem;
    border: 1px solid var(--down);
    font-size: 0.66rem;
    line-height: 1.45;
    color: var(--down);
    overflow-wrap: anywhere;
  }

  .workernote {
    margin: 0.45rem 0 0;
    font-size: 0.6rem;
    line-height: 1.45;
    letter-spacing: 0.04em;
    color: var(--muted);
    overflow-wrap: anywhere;
  }

  .entries {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    margin-top: 0.75rem;
  }

  .entry {
    background: var(--panel);
    border: 1px solid var(--line);
    padding: 0.85rem 1rem 0.8rem;
  }

  .entry-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.6rem 1rem;
    flex-wrap: wrap;
  }

  .entry-title {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    min-width: 0;
  }

  .sdot {
    flex: none;
    width: 0.56rem;
    height: 0.56rem;
    display: inline-block;
    background: var(--accent);
  }

  .sdot.off {
    background: var(--down);
  }

  .ok {
    color: var(--accent);
  }

  .bad {
    color: var(--down);
  }

  .entry h2 {
    margin: 0;
    font-size: 0.98rem;
    font-weight: normal;
    letter-spacing: 0.05em;
    line-height: 1.25;
    text-transform: uppercase;
    overflow-wrap: anywhere;
  }

  .licence {
    flex: none;
    padding: 0.08rem 0.35rem;
    font-size: 0.58rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--dim);
    border: 1px solid var(--line);
    white-space: nowrap;
  }

  .provider {
    margin: 0.22rem 0 0;
    font-size: 0.64rem;
    letter-spacing: 0.09em;
    line-height: 1.45;
    text-transform: uppercase;
    color: var(--dim);
  }

  .meta {
    margin: 0.65rem 0 0;
    padding-top: 0.6rem;
    border-top: 1px solid var(--line-soft);
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .meta > div {
    display: grid;
    grid-template-columns: 7.2rem minmax(0, 1fr);
    column-gap: 0.9rem;
    align-items: baseline;
  }

  .meta dt {
    font-size: 0.58rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .meta dd {
    margin: 0;
    min-width: 0;
    font-size: 0.72rem;
    line-height: 1.6;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .meta dd.dim {
    color: var(--dim);
  }

  a {
    color: var(--accent);
    text-decoration: underline;
    text-decoration-color: var(--accent-dim);
    text-underline-offset: 2px;
  }

  a:hover,
  a:focus-visible {
    text-decoration-color: var(--accent);
    outline: none;
  }

  .dot {
    color: var(--dim);
  }

  .mono {
    font-family: inherit;
    color: var(--text);
  }

  .sw-desc .mono {
    color: var(--text);
  }

  .sw-list,
  .notes {
    margin-top: 0.75rem;
    background: var(--panel);
    border: 1px solid var(--line);
  }

  .sw-row,
  .note-row {
    display: grid;
    grid-template-columns: 14.5rem minmax(0, 1fr);
    column-gap: 1rem;
    padding: 0.6rem 1rem;
    border-bottom: 1px solid var(--line-soft);
  }

  .note-row {
    grid-template-columns: 9rem minmax(0, 1fr);
  }

  .sw-row:last-child,
  .note-row:last-child {
    border-bottom: 0;
  }

  .sw-name,
  .note-name {
    font-size: 0.72rem;
    letter-spacing: 0.05em;
    line-height: 1.6;
    text-transform: uppercase;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .note-name {
    font-size: 0.62rem;
    letter-spacing: 0.12em;
    color: var(--dim);
  }

  .sw-desc,
  .note-desc {
    min-width: 0;
    font-size: 0.72rem;
    line-height: 1.6;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .foot {
    position: relative;
    z-index: 1;
    max-width: 908px;
    margin: 0 auto;
    padding: 0 1.5rem 2.2rem;
  }

  .foot-inner {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem 1.2rem;
    flex-wrap: wrap;
    padding-top: 0.85rem;
    border-top: 1px solid var(--line);
    font-size: 0.6rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .foot-inner a {
    flex: none;
    text-decoration: none;
    letter-spacing: 0.11em;
  }

  .foot-inner a:hover,
  .foot-inner a:focus-visible {
    text-decoration: underline;
  }

  @media (max-width: 720px) {
    .topbar-inner,
    .page,
    .foot {
      padding-left: 1rem;
      padding-right: 1rem;
    }

    .meta > div,
    .sw-row,
    .note-row {
      grid-template-columns: 1fr;
      row-gap: 0.2rem;
    }
  }
</style>
