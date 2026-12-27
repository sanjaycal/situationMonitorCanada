<script>
  import {
    formatNumber,
    formatUtcClock,
    formatUtcStamp,
    safeHref
  } from '../format.js'
  import {
    MODE_GROUPS,
    modeColour,
    modeGroup,
    modeLabel,
    modeMatchesFilter,
    routeColourFor,
    routeVehicleCount
  } from '../transit.js'

  let {
    cities = [],
    citiesLoading = false,
    citiesError = '',
    city = null,
    cityState = null,
    selection = null,
    arrivals = null,
    alertDetail = null,
    refreshing = false,
    refreshError = '',
    width = 360,
    oncollapse,
    onrefresh,
    onretrycities,
    oncity,
    onselectstop,
    onselectalert,
    onselectroute,
    modeFilter = 'all',
    onfilter,
    onclear,
    onretryfeed,
    onretrystop,
    onretryalert
  } = $props()

  let query = $state('')
  let lastCityId = ''
  $effect(() => {
    const id = city?.id ?? null
    if (id !== lastCityId) {
      lastCityId = id
      query = ''
    }
  })

  const summary = $derived(cityState?.summary ?? null)
  const vehiclesDoc = $derived(cityState?.vehicles ?? null)
  const vehicles = $derived(vehiclesDoc?.vehicles ?? [])
  const alertsDoc = $derived(cityState?.alerts ?? null)
  const alerts = $derived(alertsDoc?.alerts ?? [])
  const stops = $derived(cityState?.stops?.stops ?? null)
  const routes = $derived(cityState?.routes?.routes ?? null)
  const routeIndex = $derived(new Map((routes ?? []).map((r) => [String(r.id), r])))

  const selectedStop = $derived(
    selection?.kind === 'stop' ? ((stops ?? []).find((s) => s.id === selection.id) ?? null) : null
  )
  const selectedVehicle = $derived(
    selection?.kind === 'vehicle'
      ? (vehicles.find((v) => v.id === selection.id) ?? null)
      : null
  )
  const selectedAlert = $derived(
    selection?.kind === 'alert'
      ? (alerts.find((a) => a.id === selection.id) ?? null)
      : null
  )
  const selectedRoute = $derived(
    selection?.kind === 'route'
      ? ((routes ?? []).find((r) => String(r.id) === String(selection.id)) ?? null)
      : null
  )
  const presentModeGroups = $derived.by(() => {
    const modes = new Set()
    if (routes) {
      for (const r of routes) modes.add(modeGroup(r.mode))
    } else {
      for (const m of city?.modes ?? []) modes.add(modeGroup(m))
    }
    const out = [{ key: 'all', label: 'ALL' }]
    for (const g of MODE_GROUPS) {
      if (g.key !== 'all' && modes.has(g.key)) out.push(g)
    }
    return out
  })
  const selDetail = $derived(
    selection?.kind === 'alert' &&
      alertDetail &&
      alertDetail.id === selection.id &&
      alertDetail.cityId === city?.id
      ? alertDetail
      : null
  )
  const selArrivals = $derived(
    selection?.kind === 'stop' &&
      arrivals &&
      arrivals.cityId === city?.id &&
      arrivals.stopId === selection.id
      ? arrivals
      : null
  )
  const alertData = $derived(selDetail?.data ?? null)
  const alertsSupported = $derived(alertsDoc ? alertsDoc.supported !== false : null)
  const updatedClock = $derived(
    vehiclesDoc?.updated
      ? formatUtcClock(vehiclesDoc.updated)
      : alertsDoc?.updated
        ? formatUtcClock(alertsDoc.updated)
        : '—'
  )
  const modeCounts = $derived.by(() => {
    const by = vehiclesDoc?.counts?.by_mode ?? null
    if (by && typeof by === 'object') {
      return Object.entries(by).filter(([, n]) => Number(n) > 0)
    }
    const counts = new Map()
    for (const v of vehicles) {
      const m = String(v.mode || 'other')
      counts.set(m, (counts.get(m) ?? 0) + 1)
    }
    return [...counts.entries()]
  })
  const vehicleTotal = $derived(
    vehiclesDoc?.counts?.total ?? vehicles.length
  )
  const stopsCount = $derived(
    stops ? stops.length : (summary?.static?.stops_count ?? null)
  )
  const routesCount = $derived(
    routes ? routes.length : (summary?.static?.routes_count ?? null)
  )

  const stopResults = $derived.by(() => {
    const q = query.trim().toLowerCase()
    if (!q || !stops) return []
    const out = []
    for (const s of stops) {
      const name = String(s.name || '').toLowerCase()
      const code = String(s.code || '').toLowerCase()
      const id = String(s.id || '').toLowerCase()
      if (name.includes(q) || code.includes(q) || id.includes(q)) out.push(s)
      if (out.length >= 16) break
    }
    return out
  })
  const routeResults = $derived.by(() => {
    const q = query.trim().toLowerCase()
    if (!q || !routes) return []
    const out = []
    for (const r of routes) {
      if (!modeMatchesFilter(r.mode, modeFilter)) continue
      const label = String(r.label || '').toLowerCase()
      const name = String(r.name || '').toLowerCase()
      const id = String(r.id || '').toLowerCase()
      if (label.includes(q) || name.includes(q) || id.includes(q)) out.push(r)
      if (out.length >= 12) break
    }
    return out
  })

  function vehicleCountForRoute(routeId) {
    return routeVehicleCount(vehicles, routeId)
  }

  function activeHeadsigns(routeId) {
    const rid = String(routeId)
    const out = []
    for (const v of vehicles) {
      if (String(v.route_id) !== rid) continue
      const h = String(v.headsign || '').trim()
      if (h && !out.includes(h)) out.push(h)
      if (out.length >= 4) break
    }
    return out
  }

  function badgeColour(routeId, mode) {
    const r = routeIndex.get(String(routeId))
    return r ? routeColourFor(r, mode) : modeColour(mode)
  }

  function toClock(value) {
    if (!value) return ''
    try {
      if (typeof value === 'number') {
        const d = new Date(value > 1e12 ? value : value * 1000)
        return formatUtcClock(d.toISOString())
      }
      return formatUtcClock(String(value))
    } catch {
      return ''
    }
  }

  function arrivalWhen(a) {
    const m = Number(a?.minutes)
    if (Number.isFinite(m)) {
      const n = Math.round(m)
      return n <= 0 ? 'due' : `${n} min`
    }
    if (a?.time) return toClock(a.time)
    return ''
  }

  function arrivalClock(a) {
    return a?.iso ? toClock(a.iso) : a?.time ? toClock(a.time) : ''
  }

  function periodLabel(p) {
    const a = p?.start ? formatUtcStamp(p.start) : '—'
    const b = p?.end ? formatUtcStamp(p.end) : '—'
    return `${a} → ${b}`
  }
</script>

<aside class="panel transit-panel" style="width:{width}px">
  <header class="phead">
    <div class="htitles">
      <div class="micro">live transit</div>
      <h2>Live Transit</h2>
      <p>
        {#if city}
          {city.agency}{#if city.province} <span class="sep" aria-hidden="true">·</span> {city.province}{/if}
        {:else}
          Canadian transit agencies <span class="sep" aria-hidden="true">·</span> GTFS-RT
        {/if}
      </p>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse transit panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="controls">
    <div class="metarow">
      <span class="mtext">
        {#if city}
          <span>updated {updatedClock} UTC</span>
          {#if vehiclesDoc?.stale || alertsDoc?.stale}
            <span class="dot" aria-hidden="true">·</span>
            <span class="stale">stale cache</span>
          {/if}
        {:else}
          <span>{cities.length ? `${formatNumber(cities.length)} live ${cities.length === 1 ? 'city' : 'cities'}` : 'live transit'}</span>
        {/if}
      </span>
      <button
        class="refresh"
        type="button"
        onclick={onrefresh}
        disabled={refreshing}
        title="Refresh live transit data"
      >
        {#if refreshing}◌ refreshing…{:else if refreshError}↻ retry{:else}↻ refresh{/if}
      </button>
    </div>
    {#if refreshError}
      <div class="feed-err refresh-err" role="status">
        <span>{refreshError}</span>
        <button class="inline-retry" type="button" onclick={onrefresh}>↻ retry</button>
      </div>
    {/if}
  </div>

  <div class="pbody">
    {#if !city}
      {#if citiesLoading && !cities.length}
        <div class="pstate" role="status">loading transit cities…</div>
      {:else if citiesError && !cities.length}
        <div class="pstate err sterr" role="status">
          <span class="stmsg">transit cities — {citiesError}</span>
          <button class="inline-retry" type="button" onclick={onretrycities}>↻ retry</button>
        </div>
      {:else if !cities.length}
        <div class="pstate">no live transit cities configured</div>
      {:else}
        <p class="city-hint">Zoom in to a city to load live transit</p>
        {#if citiesError}
          <div class="feed-err" role="status">
            <span>cities — {citiesError}</span>
            <button class="inline-retry" type="button" onclick={onretrycities}>↻ retry</button>
          </div>
        {/if}
        <div class="city-list" role="list" aria-label="Live transit cities">
          {#each cities as c (c.id)}
            <button
              type="button"
              class="city-row"
              data-city-id={c.id}
              onclick={() => oncity?.(c.id)}
              title="Zoom to {c.name}"
            >
              <span class="city-main">
                <span class="city-title">{c.name}</span>
                <span class="city-ag">{c.agency}</span>
              </span>
              <span class="city-modes">
                {#each c.modes ?? [] as m (m)}
                  <span class="mode-chip"><span class="mdot" style="background:{modeColour(m)}"></span>{modeLabel(m)}</span>
                {/each}
              </span>
            </button>
          {/each}
        </div>
        <p class="hint">Pick a city to fly in; live vehicles and alerts load at city zoom, stops and routes at street zoom.</p>
      {/if}
    {:else}
      <section class="city-card" aria-label="Active city">
        <div class="city-head">
          <div>
            <div class="city-title">{city.name}</div>
            <div class="city-ag">{city.agency}{#if city.province} · {city.province}{/if}</div>
          </div>
          <span class="live-dot" title="live transit layer active"></span>
        </div>
        <div class="stats">
          <span class="stat"><span class="sk">vehicles</span><span class="sv">{formatNumber(vehicleTotal)}</span></span>
          <span class="stat"><span class="sk">alerts</span><span class="sv">{alertsSupported === false ? '—' : formatNumber(alertsDoc?.count ?? alerts.length)}</span></span>
          <span class="stat"><span class="sk">stops</span><span class="sv">{stopsCount != null ? formatNumber(stopsCount) : '—'}</span></span>
          <span class="stat"><span class="sk">routes</span><span class="sv">{routesCount != null ? formatNumber(routesCount) : '—'}</span></span>
        </div>
        {#if modeCounts.length}
          <div class="mode-counts">
            {#each modeCounts as [m, n] (m)}
              <span class="mode-count"><span class="mdot" style="background:{modeColour(m)}"></span>{modeLabel(m)} {formatNumber(n)}</span>
            {/each}
          </div>
        {/if}
        {#if summary?.live?.ok === false && summary?.live?.note}
          <div class="feed-note">live feed: {summary.live.note}</div>
        {/if}
        {#if cityState?.summaryLoading && !summary}<div class="loading-line" role="status">{cityState?.summaryPreparing ? 'preparing live data…' : 'loading city info…'}</div>{/if}
        {#if cityState?.summaryError}
          <div class="feed-err" data-feed="summary" role="status">
            <span>city info — {cityState.summaryError}</span>
            <button class="inline-retry" type="button" onclick={() => onretryfeed?.('summary')}>↻ retry</button>
          </div>
        {/if}
        {#if cityState?.vehiclesLoading && !vehiclesDoc}<div class="loading-line" role="status">{cityState?.vehiclesPreparing ? 'preparing live data…' : 'loading vehicles…'}</div>{/if}
        {#if cityState?.vehiclesError}
          <div class="feed-err" data-feed="vehicles" role="status">
            <span>vehicles — {cityState.vehiclesError}</span>
            <button class="inline-retry" type="button" onclick={() => onretryfeed?.('vehicles')}>↻ retry</button>
          </div>
        {/if}
        {#if cityState?.alertsError}
          <div class="feed-err" data-feed="alerts" role="status">
            <span>alerts — {cityState.alertsError}</span>
            <button class="inline-retry" type="button" onclick={() => onretryfeed?.('alerts')}>↻ retry</button>
          </div>
        {/if}
        {#if cityState?.street && cityState?.routesError}
          <div class="feed-err" data-feed="routes" role="status">
            <span>routes — {cityState.routesError}</span>
            <button class="inline-retry" type="button" onclick={() => onretryfeed?.('routes')}>↻ retry</button>
          </div>
        {/if}
        {#if cityState?.street && cityState?.stopsError}
          <div class="feed-err" data-feed="stops" role="status">
            <span>stops — {cityState.stopsError}</span>
            <button class="inline-retry" type="button" onclick={() => onretryfeed?.('stops')}>↻ retry</button>
          </div>
        {/if}
      </section>

      <section class="block alerts-block" aria-label="Service alerts">
        <div class="kicker">
          <span class="micro">service alerts</span><span class="rule" aria-hidden="true"></span>
          <span class="lcount">{alertsSupported === false || !alertsDoc ? '' : formatNumber(alerts.length)}</span>
        </div>
        {#if alertsSupported === false}
          <p class="alerts-none">service alerts not published for this city</p>
        {:else if cityState?.alertsLoading && !alertsDoc}
          <div class="loading-line" role="status">{cityState?.alertsPreparing ? 'preparing live data…' : 'loading alerts…'}</div>
        {:else if cityState?.alertsError && !alertsDoc}
          <div class="pstate err">alerts unavailable</div>
        {:else if alertsDoc && alerts.length === 0}
          <p class="alerts-none">no active service alerts</p>
        {:else if alerts.length}
          <div class="alert-list">
            {#each alerts as a (a.id)}
              <button
                type="button"
                class={['transit-alert-row', selection?.kind === 'alert' && selection.id === a.id && 'selected']}
                data-alert-id={a.id}
                onclick={() => onselectalert?.(a.id)}
                aria-pressed={selection?.kind === 'alert' && selection.id === a.id}
              >
                <span class="aeffect">{a.effect_label || 'alert'}</span>
                <span class="abody">
                  <span class="atitle">{a.title}</span>
                  <span class="asub">
                    {#if a.route_labels?.length}{a.route_labels.join(', ')}{:else}{a.summary}{/if}
                  </span>
                </span>
              </button>
            {/each}
          </div>
        {/if}

        {#if selectedAlert}
          <div class="transit-alert-detail" aria-label="Selected service alert">
            <div class="dhead">
              <div class="dtitle">
                <h3>{alertData?.title || selectedAlert.title}</h3>
                <div class="dtags">
                  <span class="aeffect">{alertData?.effect_label || selectedAlert.effect_label || 'alert'}</span>
                  {#if alertData?.routes?.length}
                    {#each alertData.routes as r (r.id)}
                      <span class="route-chip" style="background:{routeColourFor(r)}">{r.label || r.id}</span>
                    {/each}
                  {/if}
                </div>
              </div>
              <button class="dclose" type="button" onclick={onclear} aria-label="Clear selected alert" title="Clear selected alert">×</button>
            </div>
            {#if selDetail?.loading}
              <div class="td-loading" role="status">{selDetail?.preparing ? 'preparing live data…' : 'loading alert details…'}</div>
            {:else if selDetail?.error}
              <div class="td-error" role="status">
                <span>could not load alert details — {selDetail.error}</span>
                <button class="inline-retry" type="button" onclick={onretryalert}>↻ retry</button>
              </div>
            {:else if alertData}
              {#if alertData.description}
                <div class="td-desc">{alertData.description}</div>
              {:else if selectedAlert.summary}
                <div class="td-desc">{selectedAlert.summary}</div>
              {/if}
              {#if alertData.routes?.length}
                <div class="td-meta"><span class="tk">routes</span> {alertData.routes.map((r) => r.label || r.id).join(', ')}</div>
              {/if}
              {#if alertData.stops?.length}
                <div class="td-meta"><span class="tk">stops</span> {alertData.stops.slice(0, 8).map((s) => s.name || s.id).join(', ')}{#if alertData.stops.length > 8} +{alertData.stops.length - 8} more{/if}</div>
              {/if}
              {#if alertData.active_periods?.length}
                <div class="td-meta"><span class="tk">period</span> {alertData.active_periods.map(periodLabel).join(' · ')}</div>
              {/if}
              {#if safeHref(alertData.url)}
                <div class="td-meta"><a href={safeHref(alertData.url)} target="_blank" rel="noopener noreferrer">agency alert page ↗</a></div>
              {/if}
            {/if}
          </div>
        {/if}
      </section>

      {#if selection?.kind === 'vehicle' && selectedVehicle}
        <section class="transit-vehicle-card block" aria-label="Selected vehicle">
          <div class="kicker">
            <span class="micro">vehicle</span><span class="rule" aria-hidden="true"></span>
            <button class="dclose sm" type="button" onclick={onclear} aria-label="Clear selected vehicle">×</button>
          </div>
          <div class="vrow">
            <span class="route-chip" style="background:{badgeColour(selectedVehicle.route_id, selectedVehicle.mode)}">{selectedVehicle.route_label || selectedVehicle.route_id || '?'}</span>
            <span class="vname">{selectedVehicle.route_name || selectedVehicle.headsign || 'Transit vehicle'}</span>
          </div>
          {#if selectedVehicle.headsign}<div class="vline">to {selectedVehicle.headsign}</div>{/if}
          <div class="vline">vehicle {selectedVehicle.vehicle || selectedVehicle.id} · {modeLabel(selectedVehicle.mode)}</div>
          {#if selectedVehicle.next_stop}
            <div class="vline">next stop: {selectedVehicle.next_stop.name}{#if selectedVehicle.next_stop.eta != null} · {toClock(selectedVehicle.next_stop.eta)} UTC{/if}</div>
          {/if}
          {#if selectedVehicle.estimated}
            <div class="est-note">estimated from subway predictions</div>
          {/if}
        </section>
      {/if}

      {#if selection?.kind === 'route' && selectedRoute}
        <section class="transit-route-card block" aria-label="Selected route">
          <div class="kicker">
            <span class="micro">route</span><span class="rule" aria-hidden="true"></span>
            <button class="dclose sm" type="button" onclick={onclear} aria-label="Clear selected route" title="Clear selected route">×</button>
          </div>
          <div class="vrow">
            <span class="route-chip" style="background:{routeColourFor(selectedRoute)}">{selectedRoute.label || selectedRoute.id}</span>
            <span class="vname">{selectedRoute.name || `Route ${selectedRoute.id}`}</span>
          </div>
          <div class="vline">route {selectedRoute.id} · {modeLabel(selectedRoute.mode)} · {vehicleCountForRoute(selectedRoute.id)} live {vehicleCountForRoute(selectedRoute.id) === 1 ? 'vehicle' : 'vehicles'}</div>
          {#if activeHeadsigns(selectedRoute.id).length}
            <div class="vline">active headsigns: {activeHeadsigns(selectedRoute.id).join(' · ')}</div>
          {/if}
          <div class="vline">{Array.isArray(selectedRoute.polylines) && selectedRoute.polylines.length ? 'shape highlighted on the map' : 'no shape geometry for this route'}</div>
        </section>
      {/if}

      {#if cityState?.street || stops || cityState?.stopsLoading || cityState?.stopsError}
        <section class="block stops-block" aria-label="Stops and routes">
          <div class="kicker">
            <span class="micro">stops &amp; routes</span><span class="rule" aria-hidden="true"></span>
            <span class="lcount">{stops ? formatNumber(stops.length) : cityState?.stopsLoading ? '…' : '—'}</span>
          </div>
          {#if (cityState?.stopsLoading && !stops) || (cityState?.routesLoading && !routes)}
            <div class="loading-line" role="status">{cityState?.stopsPreparing || cityState?.routesPreparing ? 'preparing live data…' : 'loading stops & routes…'}</div>
          {/if}
          {#if cityState?.routesLoading && routes && !cityState?.routesPreparing}
            <div class="loading-line" role="status">loading routes…</div>
          {/if}
          <div class="mode-filters" role="group" aria-label="Filter routes and vehicles by mode">
            {#each presentModeGroups as g (g.key)}
              <button
                type="button"
                class={['mode-filter', modeFilter === g.key && 'active']}
                data-mode-group={g.key}
                aria-pressed={modeFilter === g.key ? 'true' : 'false'}
                onclick={() => onfilter?.(g.key)}
              >{g.label}</button>
            {/each}
          </div>
          {#if stops || routes}
            <input
              class="stop-search transit-search"
              type="search"
              placeholder="Search routes and stops…"
              aria-label="Search routes and stops"
              bind:value={query}
            />
            {#if query.trim()}
              <div class="stop-results search-results" role="list">
                {#if routeResults.length}
                  <div class="search-group" data-group="routes">
                    <div class="sg-head micro">routes</div>
                    {#each routeResults as r (r.id)}
                      <button
                        type="button"
                        class="route-result"
                        data-route-id={r.id}
                        onclick={() => {
                          query = ''
                          onselectroute?.(r)
                        }}
                      >
                        <span class="route-chip" style="background:{routeColourFor(r)}">{r.label || r.id}</span>
                        <span class="rname">{r.name || `Route ${r.id}`}</span>
                        <span class="rmode">{modeLabel(r.mode)} · {vehicleCountForRoute(r.id)} live</span>
                      </button>
                    {/each}
                  </div>
                {/if}
                {#if stopResults.length}
                  <div class="search-group" data-group="stops">
                    <div class="sg-head micro">stops</div>
                    {#each stopResults as s (s.id)}
                      <button
                        type="button"
                        class="stop-result"
                        data-stop-id={s.id}
                        onclick={() => {
                          query = ''
                          onselectstop?.(s)
                        }}
                      >
                        <span class="sname">{s.name}</span>
                        <span class="sid">{s.id}{#if s.code} · {s.code}{/if}</span>
                      </button>
                    {/each}
                  </div>
                {/if}
                {#if routeResults.length === 0 && stopResults.length === 0}
                  <div class="no-results">no routes or stops match “{query.trim()}”</div>
                {/if}
              </div>
            {/if}
          {/if}

          {#if selection?.kind === 'stop' && (selectedStop || selArrivals)}
            <div class="transit-stop-card" aria-label="Selected stop">
              <div class="dhead">
                <div class="dtitle">
                  <h3>{selectedStop?.name || selArrivals?.data?.stop?.name || selection.id}</h3>
                  <div class="dtags"><span class="sid">{selection.id}{#if selectedStop?.code} · {selectedStop.code}{/if}</span></div>
                </div>
                <button class="dclose" type="button" onclick={onclear} aria-label="Clear selected stop" title="Clear selected stop">×</button>
              </div>
              {#if selArrivals?.loading && !selArrivals?.data}
                <div class="arr-loading" role="status">{selArrivals?.preparing ? 'preparing live data…' : 'loading arrivals…'}</div>
              {:else if selArrivals?.error && !selArrivals?.data}
                <div class="arr-error" role="status">
                  <span>arrivals — {selArrivals.error}</span>
                  <button class="inline-retry" type="button" onclick={onretrystop}>↻ retry</button>
                </div>
              {:else if selArrivals?.data}
                {#if selArrivals.error}
                  <div class="arr-error small" role="status">
                    <span>refresh failed — {selArrivals.error}</span>
                    <button class="inline-retry" type="button" onclick={onretrystop}>↻ retry</button>
                  </div>
                {/if}
                {#if selArrivals.data.arrivals?.length}
                  <div class="arrival-list">
                    {#each selArrivals.data.arrivals.slice(0, 30) as a, i (`${a.trip_id || a.route_id}-${i}`)}
                      <div class="arrival-row">
                        <span class="route-chip" style="background:{badgeColour(a.route_id, a.mode)}">{a.route_label || a.route_id || '?'}</span>
                        <span class="abody">
                          <span class="ahead">{a.headsign || a.route_name || modeLabel(a.mode)}</span>
                          <span class="asub">{a.route_name ? `${a.route_name} · ` : ''}{modeLabel(a.mode)}</span>
                        </span>
                        <span class="atime">
                          <span class="due">{arrivalWhen(a)}</span>
                          <span class="clock">{arrivalClock(a)} UTC</span>
                        </span>
                      </div>
                    {/each}
                  </div>
                {:else}
                  <div class="arr-empty">no upcoming arrivals</div>
                {/if}
                {#if selArrivals.data.stale}<div class="loading-line stale-line">stale cache</div>{/if}
              {:else}
                <div class="arr-loading" role="status">loading arrivals…</div>
              {/if}
            </div>
          {/if}

          {#if cityState?.street && !stops && !cityState?.stopsLoading && !cityState?.stopsError}
            <div class="loading-line">stops load at street zoom</div>
          {/if}
        </section>
      {:else}
        <p class="hint">Zoom in further for stops, routes and live arrivals.</p>
      {/if}

      <p class="hint">
        Click a vehicle, alert marker or stop · Esc clears · ref <kbd>LAYERS</kbd>
      </p>
    {/if}
  </div>
</aside>

<style>
  .panel {
    height: 100vh;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--panel);
    border-right: 1px solid var(--line);
    overflow: hidden;
  }

  .phead {
    flex: none;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.65rem 1rem 0.6rem;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }

  .htitles { min-width: 0; }

  .htitles h2 {
    margin: 0.15rem 0 0;
    font-size: 1rem;
    font-weight: normal;
    letter-spacing: 0.1em;
    line-height: 1.2;
    text-transform: uppercase;
    color: var(--accent);
  }

  .htitles p {
    margin: 0.28rem 0 0;
    font-size: 0.6rem;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .htitles .sep { margin: 0 0.1rem; color: var(--dim); }

  .controls {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.55rem 1rem 0.5rem;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }

  .metarow { display: flex; align-items: center; gap: 0.5rem; min-width: 0; }

  .mtext {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.1rem 0.3rem;
    font-size: 0.6rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .mtext .stale { color: var(--down); }

  .refresh {
    flex: none;
    font: inherit;
    font-size: 0.64rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--accent);
    background: var(--panel);
    border: 1px solid var(--accent-dim);
    padding: 0.24rem 0.5rem;
    cursor: pointer;
    white-space: nowrap;
  }

  .refresh:hover:not(:disabled), .refresh:focus-visible:not(:disabled) {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .refresh:disabled { color: var(--dim); border-color: var(--line); cursor: default; }

  .pbody {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.75rem 1rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    background: var(--panel);
  }

  .city-hint {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.45;
    color: var(--text);
  }

  .hint {
    margin: 0;
    font-size: 0.6rem;
    line-height: 1.5;
    letter-spacing: 0.04em;
    color: var(--dim);
  }

  .hint kbd {
    font: inherit;
    border: 1px solid var(--line);
    padding: 0 0.2rem;
    color: var(--dim);
  }

  .city-list { display: flex; flex-direction: column; border: 1px solid var(--line-soft); }

  .city-row {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    width: 100%;
    margin: 0;
    padding: 0.45rem 0.55rem;
    border: 0;
    border-bottom: 1px solid var(--line-soft);
    background: var(--panel);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .city-row:last-child { border-bottom: 0; }
  .city-row:hover { background: var(--panel-hi); }
  .city-row:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }

  .city-main { display: flex; flex-direction: column; gap: 0.1rem; min-width: 0; }
  .city-title { font-size: 0.78rem; letter-spacing: 0.05em; text-transform: uppercase; color: var(--text); }
  .city-ag { font-size: 0.62rem; letter-spacing: 0.04em; color: var(--dim); }
  .city-modes { display: flex; flex-wrap: wrap; gap: 0.2rem 0.45rem; }
  .mode-chip { display: inline-flex; align-items: center; gap: 0.22rem; font-size: 0.56rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--dim); }
  .mdot { width: 0.42rem; height: 0.42rem; display: inline-block; flex: none; }

  .city-card { display: flex; flex-direction: column; gap: 0.4rem; padding-bottom: 0.6rem; border-bottom: 1px solid var(--line-soft); }
  .city-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.5rem; }
  .live-dot { flex: none; width: 0.5rem; height: 0.5rem; margin-top: 0.25rem; background: var(--accent); display: inline-block; }

  .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0.3rem; }
  .stat { display: flex; flex-direction: column; gap: 0.05rem; padding: 0.26rem 0.32rem; background: var(--bg); border: 1px solid var(--line-soft); min-width: 0; }
  .sk { font-size: 0.52rem; letter-spacing: 0.11em; text-transform: uppercase; color: var(--dim); }
  .sv { font-size: 0.78rem; color: var(--text); }
  .mode-counts { display: flex; flex-wrap: wrap; gap: 0.15rem 0.5rem; font-size: 0.6rem; letter-spacing: 0.04em; color: var(--dim); }
  .mode-count { display: inline-flex; align-items: center; gap: 0.22rem; }

  .block { display: flex; flex-direction: column; min-width: 0; gap: 0.45rem; }
  .kicker { display: flex; align-items: center; gap: 0.5rem; }
  .kicker .micro { white-space: nowrap; }
  .rule { flex: 1 1 auto; height: 1px; background: var(--line-soft); }
  .lcount { font-size: 0.6rem; letter-spacing: 0.08em; color: var(--dim); }

  .loading-line { font-size: 0.62rem; letter-spacing: 0.05em; color: var(--dim); }
  .stale-line { color: var(--down); }
  .feed-note { font-size: 0.62rem; color: var(--dim); }

  .feed-err, .td-error, .arr-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.45rem;
    padding: 0.28rem 0.38rem;
    border: 1px solid var(--down);
    font-size: 0.62rem;
    line-height: 1.4;
    color: var(--down);
    overflow-wrap: anywhere;
  }

  .inline-retry {
    flex: none;
    font: inherit;
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    background: var(--panel);
    border: 1px solid var(--accent-dim);
    padding: 0.16rem 0.4rem;
    cursor: pointer;
  }

  .inline-retry:hover, .inline-retry:focus-visible { border-color: var(--accent); background: var(--panel-hi); outline: none; }

  .pstate { padding: 0.85rem 0.2rem; font-size: 0.68rem; letter-spacing: 0.09em; text-transform: uppercase; color: var(--dim); }
  .pstate.err { color: var(--down); }
  .sterr { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
  .stmsg { min-width: 0; overflow-wrap: anywhere; }

  .alerts-none { margin: 0; font-size: 0.64rem; color: var(--dim); }

  .alert-list { display: flex; flex-direction: column; border: 1px solid var(--line-soft); }
  .transit-alert-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    column-gap: 0.5rem;
    width: 100%;
    margin: 0;
    padding: 0.36rem 0.45rem;
    border: 0;
    border-bottom: 1px solid var(--line-soft);
    background: var(--panel);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .transit-alert-row:last-child { border-bottom: 0; }
  .transit-alert-row:hover { background: var(--panel-hi); }
  .transit-alert-row.selected { background: var(--panel-hi); outline: 1px solid var(--accent); outline-offset: -1px; }

  .aeffect {
    flex: none;
    display: inline-block;
    padding: 0 0.26rem;
    border: 1px solid var(--accent-dim);
    font-size: 0.52rem;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--accent);
    line-height: 1.5;
    white-space: nowrap;
  }

  .abody { min-width: 0; display: flex; flex-direction: column; gap: 0.08rem; }
  .atitle { font-size: 0.68rem; line-height: 1.35; color: var(--text); overflow-wrap: anywhere; }
  .asub { font-size: 0.58rem; letter-spacing: 0.04em; color: var(--dim); overflow-wrap: anywhere; }

  .transit-alert-detail, .transit-stop-card, .transit-vehicle-card, .transit-route-card {
    display: flex;
    flex-direction: column;
    gap: 0.32rem;
    padding: 0.5rem 0.55rem;
    border: 1px solid var(--line);
    background: var(--bg);
    min-width: 0;
  }

  .transit-alert-detail { border-left: 3px solid var(--down); }
  .transit-stop-card { border-left: 3px solid var(--accent); }
  .transit-vehicle-card { border-left: 3px solid var(--accent); }
  .transit-route-card { border-left: 3px solid var(--text); }

  .dhead { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.5rem; }
  .dtitle { min-width: 0; }
  .dtitle h3 { margin: 0; font-size: 0.76rem; font-weight: normal; letter-spacing: 0.04em; line-height: 1.3; color: var(--text); overflow-wrap: anywhere; }
  .dtags { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; margin-top: 0.25rem; }

  .dclose {
    flex: none;
    font: inherit;
    font-size: 0.8rem;
    line-height: 1;
    color: var(--dim);
    background: var(--panel);
    border: 1px solid var(--line);
    padding: 0.1rem 0.36rem;
    cursor: pointer;
  }

  .dclose.sm { font-size: 0.7rem; padding: 0.02rem 0.28rem; }
  .dclose:hover, .dclose:focus-visible { color: var(--accent); border-color: var(--accent-dim); outline: none; }

  .route-chip {
    flex: none;
    display: inline-block;
    padding: 0 0.3rem;
    min-width: 1.35rem;
    text-align: center;
    font-size: 0.6rem;
    letter-spacing: 0.04em;
    line-height: 1.55;
    color: #fff;
    background: var(--dim);
  }

  .td-loading { font-size: 0.64rem; color: var(--dim); }
  .td-desc { font-size: 0.66rem; line-height: 1.5; color: var(--text); white-space: pre-wrap; overflow-wrap: anywhere; }
  .td-meta { font-size: 0.6rem; line-height: 1.45; color: var(--dim); overflow-wrap: anywhere; }
  .td-meta .tk { text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim); }
  .td-meta a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }

  .vrow { display: flex; align-items: center; gap: 0.4rem; min-width: 0; }
  .vname { font-size: 0.72rem; color: var(--text); overflow-wrap: anywhere; }
  .vline { font-size: 0.62rem; line-height: 1.4; color: var(--dim); overflow-wrap: anywhere; }
  .est-note { font-size: 0.6rem; letter-spacing: 0.05em; color: var(--accent); }

  .mode-filters { display: flex; flex-wrap: wrap; gap: 0.28rem; }

  .mode-filter {
    font: inherit;
    font-size: 0.56rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--dim);
    background: var(--panel);
    border: 1px solid var(--line);
    padding: 0.2rem 0.42rem;
    cursor: pointer;
  }

  .mode-filter:hover { border-color: var(--accent-dim); color: var(--accent); }
  .mode-filter:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
  .mode-filter.active { color: var(--accent); border-color: var(--accent); background: var(--panel-hi); }

  .stop-search {
    width: 100%;
    font: inherit;
    font-size: 0.68rem;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
    padding: 0.32rem 0.45rem;
  }

  .stop-search:focus { outline: 1px solid var(--accent); outline-offset: -1px; border-color: var(--accent); }
  .stop-search::placeholder { color: var(--dim); }

  .stop-results { display: flex; flex-direction: column; border: 1px solid var(--line); background: var(--panel); max-height: 240px; overflow-y: auto; }
  .stop-result {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
    width: 100%;
    margin: 0;
    padding: 0.3rem 0.42rem;
    border: 0;
    border-bottom: 1px solid var(--line-soft);
    background: var(--panel);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .stop-result:last-child { border-bottom: 0; }
  .stop-result:hover { background: var(--panel-hi); }
  .stop-result .sname { font-size: 0.66rem; color: var(--text); min-width: 0; overflow-wrap: anywhere; }
  .stop-result .sid, .sid { font-size: 0.56rem; letter-spacing: 0.06em; color: var(--dim); flex: none; }
  .search-group + .search-group { border-top: 1px solid var(--line); }
  .sg-head { padding: 0.24rem 0.42rem 0.12rem; font-size: 0.52rem; letter-spacing: 0.12em; color: var(--dim); text-transform: uppercase; }
  .route-result {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 0.42rem;
    width: 100%;
    margin: 0;
    padding: 0.3rem 0.42rem;
    border: 0;
    border-top: 1px solid var(--line-soft);
    background: var(--panel);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .route-result:hover { background: var(--panel-hi); }
  .route-result .rname { font-size: 0.66rem; color: var(--text); min-width: 0; overflow-wrap: anywhere; }
  .route-result .rmode { font-size: 0.55rem; letter-spacing: 0.04em; color: var(--dim); white-space: nowrap; }
  .no-results { padding: 0.35rem 0.42rem; font-size: 0.62rem; color: var(--dim); }

  .arr-loading, .arr-empty { font-size: 0.64rem; color: var(--dim); }
  .arrival-list { display: flex; flex-direction: column; border-top: 1px solid var(--line-soft); }
  .arrival-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 0.45rem;
    padding: 0.32rem 0.1rem;
    border-bottom: 1px solid var(--line-soft);
    min-width: 0;
  }

  .arrival-row:last-child { border-bottom: 0; }
  .ahead { display: block; font-size: 0.66rem; color: var(--text); overflow-wrap: anywhere; }
  .asub { display: block; font-size: 0.56rem; color: var(--dim); }
  .atime { display: flex; flex-direction: column; align-items: flex-end; gap: 0.04rem; white-space: nowrap; }
  .due { font-size: 0.68rem; color: var(--accent); }
  .clock { font-size: 0.55rem; letter-spacing: 0.04em; color: var(--dim); }
</style>
