<script>
  import { onMount } from 'svelte'
  import { api } from '../api.js'
  import { formatUpdated, safeHref } from '../format.js'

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
      licence: 'Public domain',
      what: 'Natural Earth 1:10m admin-0 countries, lakes and admin-1 states/provinces: land fill with lake holes cut out, coastlines and lake shores, and internal provincial/territorial borders.',
      links: [],
      notes:
        'Stored with the backend and projected to the Elections Canada Lambert Conformal Conic (GRS80) map space; no runtime fetch. Ridings and polling divisions are clipped to this real land mask.'
    },
    'base-map-rivers': {
      licence: 'Open Government Licence – Canada',
      what: 'Natural Resources Canada — Atlas of Canada National Scale Data 1:1,000,000 — Rivers (AC_1M_Rivers_sparse): major rivers and lake centerlines for the blue river layer, reprojected, clipped to Canada, simplified lightly and aligned to electoral boundaries where a river follows one (e.g. the Bow River along Calgary Confederation).',
      links: [],
      notes: 'Stored with the backend; no runtime fetch.'
    },
    'base-map-roads': {
      licence: 'Open Government Licence – Canada',
      what: 'Statistics Canada — National Road Network (NRN): expressways, freeways and arterial roads for the grey road layer, plus highway/major-road label anchors (route + name, midpoint, direction, arc length) drawn as toggleable map labels.',
      links: [],
      notes:
        'Stored with the backend; no runtime fetch. NRN lines sit within metres of riding boundaries (e.g. Hwy 1 along Calgary Confederation’s north edge and Deerfoot Trail along its east edge).'
    }
  }

  const BASE_LAND_DETAIL = '1:10m land, lakes and provincial borders'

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
      id: 'base-map',
      name: 'Canada base map',
      provider: 'Natural Earth',
      url: 'https://www.naturalearthdata.com/',
      detail: '1:10m land, lakes and provincial borders',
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

  // Addendum 22: OpenStreetMap city hydrography attribution fallback (used
  // until /api/base/city-water manifest metadata arrives or if unavailable).
  const FALLBACK_CITY_WATER = {
    attribution: '© OpenStreetMap contributors',
    license: 'Open Database License (ODbL) 1.0',
    license_url: 'https://opendatacommons.org/licenses/odbl/1-0/',
    copyright_url: 'https://www.openstreetmap.org/copyright',
    name: 'OpenStreetMap (water polygons, coastline, waterways)',
    cities: [
      { id: 'toronto', name: 'Toronto' },
      { id: 'vancouver', name: 'Vancouver' },
      { id: 'victoria', name: 'Victoria' },
      { id: 'montreal', name: 'Montréal' },
      { id: 'ottawa', name: 'Ottawa' },
      { id: 'calgary', name: 'Calgary' },
      { id: 'edmonton', name: 'Edmonton' },
      { id: 'waterloo', name: 'Kitchener–Waterloo' }
    ]
  }

  let liveStatus = $state(null)
  let statusError = $state('')
  let statusLoading = $state(true)
  let transitCities = $state([])
  let transitCitiesError = $state('')
  let cityWaterManifest = $state(null)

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
  // backend's combined `base-map` source covers three credited datasets, so it
  // expands into Natural Earth (land/lakes/borders), NRCan rivers and
  // Statistics Canada NRN roads & highway labels.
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

  function makeCityWaterRow() {
    const m = cityWaterManifest
    const src = (m && typeof m.source === 'object' && m.source) || {}
    const fallback = FALLBACK_CITY_WATER
    const attribution = src.attribution || fallback.attribution
    const licence = src.license || fallback.license
    const list = Array.isArray(m?.cities) && m.cities.length ? m.cities : fallback.cities
    const names = list.map((c) => c?.name || c?.id).filter(Boolean)
    const copyright = safeHref(src.copyright_url) || fallback.copyright_url
    const licenceUrl = safeHref(src.license_url) || fallback.license_url
    return makeRow(
      {
        id: 'city-water-osm',
        name: 'City shorelines & water bodies',
        provider: 'OpenStreetMap contributors',
        url: copyright,
        detail: `${attribution} · ${licence} · ${list.length} cities`,
        updated: m?.generated_at || null,
        ready: true
      },
      {
        licence,
        what: `Accurate city-scale water polygons with their islands triangulated as opaque land fill (#e8e4d8) and river lines for ${names.join(', ')} — ${attribution}, extracted from OpenStreetMap and pre-triangulated offline by the backend. Rendered as a lazy base-map overlay only when zoomed into a covered city region.`,
        links: [
          { href: copyright, label: 'OpenStreetMap copyright ↗' },
          { href: licenceUrl, label: 'ODbL 1.0 licence ↗' }
        ],
        notes: `Map data ${attribution}, available under the ${licence}. Fetched only by the backend at build/prepare time; the browser requests just the manifest and pre-built buffers (water fill, island land fill, shoreline and rivers), and only once zoomed into a covered city — never at country zoom. Loaded cities stay drawn while their region intersects the view, including when zooming back out. NRCan national hydrography archives were impractical (GB-scale), so OSM was used for consistent, city-accurate shorelines. The overlay hides when LAKES is switched off; the RIVERS toggle controls the city river lines.`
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
    const rows = list.flatMap((s) => {
      if (s.id !== 'base-map') {
        const row = makeRow(s, SOURCE_COPY[s.id] ?? {})
        if (s.id === 'transit') return [row, ...cityRows]
        return [row]
      }
      const ready = s.ready !== false
      return [
        makeRow(
          { ...s, provider: s.provider || 'Natural Earth', detail: BASE_LAND_DETAIL },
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
            url: 'https://www.statcan.gc.ca/',
            detail: 'National Road Network (NRN)',
            updated: null,
            ready
          },
          SOURCE_COPY['base-map-roads']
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
            Static data (election results, geometry, and the base map from Natural Earth, Natural
            Resources Canada and Statistics Canada) is hosted by this backend so the app does not
            rely on source providers at runtime. Only weather alerts and current temperatures are
            refreshed live by the backend.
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
            Natural Earth 1:10m (public domain) land &amp; lakes · Natural Resources Canada Atlas
            rivers · Statistics Canada NRN roads &amp; labels, projected to the Elections Canada
            Lambert Conformal Conic (GRS80) map space.
          </div>
        </div>
        <div class="sw-row">
          <div class="sw-name">Scope</div>
          <div class="sw-desc">
            A local dashboard for situational awareness — not an official Elections Canada,
            Environment and Climate Change Canada or Natural Earth product.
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
