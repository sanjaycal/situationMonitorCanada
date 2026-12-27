<script>
  import { formatNumber, formatUtcClock, safeHref } from '../format.js'
  import {
    formatTemp,
    normalizeTempScale,
    tempColorHex,
    tempGradientCss,
    tempTicks
  } from '../temperature.js'

  let {
    doc = null,
    stations = null,
    stationsLoading = false,
    stationsError = '',
    fieldNotice = '',
    fieldLoading = false,
    loading = false,
    refreshing = false,
    preparing = false,
    error = '',
    refreshError = '',
    selectedId = null,
    width = 360,
    oncollapse,
    onrefresh,
    onselect,
    onretrystations,
    onretryfield
  } = $props()

  let bodyEl = $state(null)

  // Stations stream in after the summary (staged load); old-style docs that
  // still inline `stations` on the doc work too.
  const rows = $derived(
    Array.isArray(stations) ? stations : Array.isArray(doc?.stations) ? doc.stations : null
  )
  // Provincial networks were added later: older cached docs have no
  // `providers` and no per-station `source` — fall back to MSC / hide counts.
  const providers = $derived(Array.isArray(doc?.providers) ? doc.providers : [])
  const norm = $derived(normalizeTempScale(doc?.scale))
  const gradient = $derived(tempGradientCss(norm))
  const ticks = $derived(tempTicks(norm, 10))
  const updatedClock = $derived(doc?.fetched_at ? formatUtcClock(doc.fetched_at) : '—')
  const busy = $derived(loading || refreshing)
  const sourceHref = $derived(safeHref(doc?.source_url) ?? 'https://weather.gc.ca/')
  const unit = $derived(doc?.unit || '°C')
  const minColor = $derived(doc ? tempColorHex(doc.min, norm) : '#7d8a84')
  const meanColor = $derived(doc ? tempColorHex(doc.mean, norm) : '#7d8a84')
  const maxColor = $derived(doc ? tempColorHex(doc.max, norm) : '#7d8a84')

  function stationSource(s) {
    const v = String(s?.source ?? '').trim().toUpperCase()
    return v || 'MSC'
  }

  function rowTemp(value) {
    const n = Number(value)
    return Number.isFinite(n) ? `${n.toFixed(1)}${unit}` : '—'
  }

  // Keep the selected station visible inside the scrolling body (row clicks,
  // map dot clicks, deep links).
  $effect(() => {
    const id = selectedId
    const list = rows
    if (!id || !bodyEl || !list) return
    const row = bodyEl.querySelector(`[data-station-id="${CSS.escape(id)}"]`)
    if (row) row.scrollIntoView({ block: 'nearest' })
  })
</script>

<aside class="panel" style="width:{width}px">
  <header class="phead">
    <div class="htitles">
      <div class="micro">current conditions</div>
      <h2>Temperature</h2>
      <p>
        Environment Canada <span class="sep" aria-hidden="true">·</span>
        <a
          href={sourceHref}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="weather.gc.ca (opens in a new tab)">weather.gc.ca</a
        >
      </p>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse temperature panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="controls">
    <div class="metarow">
      <span class="mtext">
        <span>{#if doc}updated {updatedClock} UTC{:else}updated —{/if}</span>
        {#if doc}
          <span class="dot" aria-hidden="true">·</span>
          <span>{formatNumber(doc.count ?? rows?.length ?? 0)} stations</span>
          {#if doc.stale}
            <span class="dot" aria-hidden="true">·</span>
            <span class="stale">stale cache</span>
          {/if}
        {/if}
      </span>
      <button
        class="refresh"
        type="button"
        onclick={onrefresh}
        disabled={busy}
        title="Refresh current temperatures from the backend"
      >
        {#if busy}◌ refreshing…{:else if error || refreshError}↻ retry{:else}↻ refresh{/if}
      </button>
    </div>

    {#if error}
      <div class="werror" role="status">
        <span class="werror-k" aria-hidden="true">!</span>
        <span class="werror-t">{error}</span>
      </div>
    {/if}

    {#if refreshError}
      <div class="fieldnote warn refresh-err" role="status">
        <span class="fmsg">{refreshError}</span>
        <button class="inline-retry" type="button" onclick={onrefresh}>↻ retry</button>
      </div>
    {/if}

    {#if fieldLoading}
      <div class="fieldnote" role="status">loading detailed temperature field…</div>
    {/if}
    {#if fieldNotice}
      <div class="fieldnote warn" role="status">
        <span class="fmsg">{fieldNotice}</span>
        {#if onretryfield}
          <button class="inline-retry" type="button" onclick={onretryfield}>↻ retry</button>
        {/if}
      </div>
    {/if}
  </div>

  <div class="pbody" bind:this={bodyEl}>
    {#if !doc && loading}
      <div class="pstate" role="status">{preparing ? 'preparing live data…' : 'loading current temperatures…'}</div>
    {:else if !doc}
      <div class="pstate err" role="status">
        {#if error}temperature data unavailable{:else}no temperature data{/if}
      </div>
    {:else}
      <section class="block">
        <div class="kicker"><span class="micro">summary</span><span class="rule" aria-hidden="true"></span></div>
        <dl class="stats">
          <div class="stat">
            <dt>min</dt>
            <dd><span class="sw" style="background:{minColor}" aria-hidden="true"></span><span class="sval">{formatTemp(doc.min, unit)}</span></dd>
          </div>
          <div class="stat">
            <dt>mean</dt>
            <dd><span class="sw" style="background:{meanColor}" aria-hidden="true"></span><span class="sval">{formatTemp(doc.mean, unit)}</span></dd>
          </div>
          <div class="stat">
            <dt>max</dt>
            <dd><span class="sw" style="background:{maxColor}" aria-hidden="true"></span><span class="sval">{formatTemp(doc.max, unit)}</span></dd>
          </div>
        </dl>
      </section>

      <section class="block network">
        <div class="kicker">
          <span class="micro">network</span><span class="rule" aria-hidden="true"></span>
        </div>
        <p class="prov-note">
          Stations from ECCC MSC SWOB real-time plus provincial networks: Québec MELCCFP RSCQ
          (Réseau de surveillance du climat du Québec) and Manitoba Agriculture.
        </p>
        {#if providers.length}
          <div class="prov-list" aria-label="Station providers">
            {#each providers as p, i (p.id ?? i)}
              {#if i > 0}<span class="dot" aria-hidden="true">·</span>{/if}
              <span
                class={['prov', p.ok === false && 'prov-failed']}
                data-provider={p.id}
                data-ok={p.ok === false ? 'false' : 'true'}
                title={p.name || p.id}
              >{p.id}{#if p.ok === false}{' '}failed{:else if p.count != null}{' '}{p.count}{/if}</span>
            {/each}
          </div>
        {/if}
      </section>

      <section class="block">
        <div class="kicker">
          <span class="micro">legend</span><span class="rule" aria-hidden="true"></span><span class="unit">{unit}</span>
        </div>
        <div
          class="legend-bar"
          style="background:{gradient}"
          role="img"
          aria-label="Temperature colour scale from {norm.min} to {norm.max} degrees Celsius"
        ></div>
        <div class="ticks" aria-hidden="true">
          {#each ticks as t (t)}<span>{t}</span>{/each}
        </div>
        <p class="legend-note">
          Fixed scale {norm.min} to {norm.max} {unit}; at or above {norm.max} {unit} the field saturates to
          white. The colour field is a Voronoi-style blend of each grid point's nearest stations (remote
          areas take the nearest station's reading, not a national average); lakes and ocean stay uncovered.
        </p>
      </section>

      <div class="listhead">
        <span class="micro">stations</span>
        <span class="rule" aria-hidden="true"></span>
        <span class="lcount">{rows ? formatNumber(rows.length) : '—'}</span>
      </div>

      {#if stationsError}
        <div class="pstate err sterr" role="status">
          <span class="stmsg">stations — {stationsError}</span>
          {#if onretrystations}
            <button class="inline-retry" type="button" onclick={onretrystations}>↻ retry</button>
          {/if}
        </div>
      {:else if rows === null}
        <div class="pstate loading" role="status">loading stations…</div>
      {:else if rows.length === 0}
        <div class="pstate">no stations reported</div>
      {:else}
        <div class="list">
          {#each rows as s (s.id)}
            <button
              type="button"
              class={['station-row', selectedId === s.id && 'selected']}
              data-station-id={s.id}
              onclick={() => onselect(s.id)}
              aria-pressed={selectedId === s.id}
            >
              <span class="swatch" style="background:{tempColorHex(s.temp, norm)}" aria-hidden="true"></span>
              <span class="sbody">
                <span class="sline">
                  <span class="sname" title={s.name}>{s.name}</span>
                  <span class="stemp">{rowTemp(s.temp)}</span>
                </span>
                <span class="sline">
                  <span class="sobs">observed {formatUtcClock(s.observed)} UTC</span>
                  <span class="sidwrap">
                    <span class="sid">{s.id}</span>
                    <span
                      class={['ssrc', stationSource(s) !== 'MSC' && 'prov']}
                      data-source={stationSource(s)}
                      title="Source: {stationSource(s)}"
                      >{stationSource(s)}</span
                    >
                  </span>
                </span>
              </span>
            </button>
          {/each}
        </div>
      {/if}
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

  .htitles {
    min-width: 0;
  }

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

  .htitles .sep {
    color: var(--dim);
    margin: 0 0.1rem;
  }

  .htitles a {
    color: var(--dim);
    text-decoration: underline;
    text-decoration-color: var(--accent-dim);
    text-underline-offset: 2px;
  }

  .htitles a:hover,
  .htitles a:focus-visible {
    color: var(--accent);
    outline: none;
  }

  .controls {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding: 0.6rem 1rem 0.55rem;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }

  .metarow {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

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

  .mtext .stale {
    color: var(--down);
  }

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

  .refresh:hover:not(:disabled),
  .refresh:focus-visible:not(:disabled) {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .refresh:disabled {
    color: var(--dim);
    border-color: var(--line);
    cursor: default;
  }

  .werror {
    display: flex;
    align-items: flex-start;
    gap: 0.4rem;
    padding: 0.32rem 0.45rem;
    border: 1px solid var(--down);
    background: var(--panel);
    font-size: 0.66rem;
    line-height: 1.4;
    color: var(--down);
  }

  .werror-k {
    flex: none;
    font-size: 0.78rem;
    line-height: 1.15;
  }

  .werror-t {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .fieldnote {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    font-size: 0.62rem;
    letter-spacing: 0.04em;
    line-height: 1.45;
    color: var(--dim);
  }

  .fieldnote.warn {
    color: var(--down);
  }

  .fmsg {
    min-width: 0;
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

  .inline-retry:hover,
  .inline-retry:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .pbody {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.8rem 1rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
    background: var(--panel);
  }

  .block {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .block + .block {
    border-top: 1px solid var(--line-soft);
    padding-top: 0.8rem;
  }

  .kicker {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }

  .kicker .micro {
    white-space: nowrap;
  }

  .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line);
  }

  .unit {
    font-size: 0.62rem;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .stats {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.35rem 0.5rem;
  }

  .stat {
    display: flex;
    flex-direction: column;
    gap: 0.14rem;
    padding: 0.3rem 0.4rem 0.34rem;
    background: var(--bg);
    border: 1px solid var(--line-soft);
    min-width: 0;
  }

  .stat dt {
    font-size: 0.56rem;
    letter-spacing: 0.13em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .stat dd {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 0.3rem;
    min-width: 0;
    white-space: nowrap;
  }

  .sw {
    width: 0.58rem;
    height: 0.58rem;
    flex: none;
    display: inline-block;
    border: 1px solid var(--line);
  }

  .sval {
    font-size: 0.82rem;
    letter-spacing: 0.02em;
    color: var(--text);
  }

  .legend-bar {
    height: 0.85rem;
    border: 1px solid var(--line);
  }

  .ticks {
    display: flex;
    justify-content: space-between;
    margin-top: 0.28rem;
    font-size: 0.55rem;
    letter-spacing: 0.02em;
    color: var(--dim);
    white-space: nowrap;
  }

  .prov-note {
    margin: 0;
    font-size: 0.63rem;
    line-height: 1.5;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .prov-list {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.15rem 0.35rem;
    margin-top: 0.4rem;
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text);
  }

  .prov-list .dot {
    color: var(--dim);
  }

  .prov-failed {
    color: var(--down);
    text-decoration: line-through;
    text-decoration-thickness: 1px;
  }

  .legend-note {
    margin: 0.5rem 0 0;
    font-size: 0.63rem;
    line-height: 1.5;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .listhead {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding-top: 0.15rem;
    border-top: 1px solid var(--line-soft);
    padding-top: 0.7rem;
  }

  .listhead .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line-soft);
  }

  .lcount {
    font-size: 0.62rem;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .list {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--line-soft);
  }

  .pstate {
    padding: 0.9rem 0.2rem;
    font-size: 0.68rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .pstate.err {
    color: var(--down);
  }

  .pstate.loading {
    color: var(--dim);
  }

  .sterr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .stmsg {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .station-row {
    display: flex;
    align-items: stretch;
    gap: 0.5rem;
    width: 100%;
    margin: 0;
    padding: 0.38rem 0.5rem 0.38rem 0.45rem;
    border: 0;
    border-bottom: 1px solid var(--line-soft);
    background: var(--panel);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }

  .station-row:last-child {
    border-bottom: 0;
  }

  .station-row:hover {
    background: var(--panel-hi);
  }

  .station-row:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }

  .station-row.selected {
    background: var(--panel-hi);
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }

  .swatch {
    flex: none;
    width: 0.62rem;
    height: 0.62rem;
    margin-top: 0.2rem;
    display: inline-block;
    border: 1px solid var(--line);
  }

  .sbody {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.12rem;
  }

  .sline {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
    min-width: 0;
  }

  .sname {
    flex: 0 1 auto;
    min-width: 0;
    font-size: 0.74rem;
    letter-spacing: 0.04em;
    line-height: 1.25;
    text-transform: uppercase;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .station-row.selected .sname {
    color: var(--accent);
  }

  .stemp {
    flex: none;
    font-size: 0.74rem;
    letter-spacing: 0.03em;
    color: var(--text);
    white-space: nowrap;
  }

  .sobs {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 0.58rem;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sidwrap {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 0.28rem;
    min-width: 0;
  }

  .sid {
    flex: none;
    font-size: 0.56rem;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .ssrc {
    flex: none;
    display: inline-block;
    padding: 0 0.2rem;
    border: 1px solid var(--line);
    font-size: 0.5rem;
    line-height: 1.45;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .ssrc.prov {
    border-color: var(--accent-dim);
    color: var(--accent);
  }
</style>
