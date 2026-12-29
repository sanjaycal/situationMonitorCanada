<script>
  import { onDestroy } from 'svelte'
  import { formatNumber, safeHref } from '../format.js'
  import {
    CENSUS_DATASET_URL,
    CENSUS_LICENCE,
    CENSUS_LICENCE_URL,
    CENSUS_OPEN_DATA_URL,
    censusLevelGroups,
    censusLevelName,
    featureDisplayName,
    featureSubtitle,
    formatLandAreaKm2,
    searchCensusFeatures
  } from '../census.js'

  let {
    meta = null,
    metaLoading = false,
    metaError = '',
    level = 'cd',
    levels = [],
    bordersLoading = false,
    bordersError = '',
    features = null,
    featuresLoading = false,
    featuresError = '',
    selected = null,
    detail = null,
    tiled = false,
    tileManifestLoading = false,
    tileManifestError = '',
    tileZoomTooWide = false,
    tileWantedCount = 0,
    tileLoadingCount = 0,
    tileErrorCount = 0,
    tileErrorText = '',
    width = 360,
    oncollapse,
    onlevel,
    onselect,
    onclear,
    onretrymeta,
    onretryborders,
    onretryfeatures,
    onretrytilemanifest,
    onretrytiles,
    onretrydetail
  } = $props()

  let bodyEl = $state(null)
  let rawQuery = $state('')
  let query = $state('')
  let debounceTimer = null

  const metaLevels = $derived(Array.isArray(levels) ? levels : Array.isArray(meta?.levels) ? meta.levels : [])
  const groups = $derived(censusLevelGroups(metaLevels))
  const levelName = $derived(censusLevelName(level, metaLevels))
  const levelDef = $derived(metaLevels.find((l) => l && l.id === level) ?? null)
  const loadingMeta = $derived(!meta && !metaError && metaLoading)
  const noMeta = $derived(!meta && !metaError && !metaLoading)

  const source = $derived(meta?.source && typeof meta.source === 'object' ? meta.source : {})
  const datasetHref = $derived(safeHref(source.dataset_url) ?? CENSUS_DATASET_URL)
  const openDataHref = $derived(safeHref(source.open_data_url) ?? CENSUS_OPEN_DATA_URL)
  const licenceHref = $derived(safeHref(source.licence_url) ?? CENSUS_LICENCE_URL)
  const licence = $derived(source.licence || CENSUS_LICENCE)

  const selDetail = $derived(
    selected &&
    detail &&
    detail.level === selected.level &&
    detail.index === selected.index &&
    (detail.tile ?? null) === (selected.tile ?? null)
      ? detail
      : null
  )
  const selFeature = $derived(selDetail?.feature ?? selected?.feature ?? null)
  const selName = $derived(
    selected ? featureDisplayName(selDetail?.feature ?? selected.feature, selected.level) : ''
  )
  const selSub = $derived(
    selected ? featureSubtitle(selDetail?.feature ?? selected.feature, selected.level) : ''
  )

  const featureList = $derived(Array.isArray(features) ? features : null)
  const search = $derived(searchCensusFeatures(featureList, query, level, 80))
  const shownTotal = $derived(
    featureList ? featureList.length : Number.isFinite(Number(levelDef?.count)) ? Number(levelDef.count) : null
  )

  function handleInput(event) {
    rawQuery = event.currentTarget.value
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      query = rawQuery
    }, 140)
  }

  function chooseResult(index, feature) {
    rawQuery = ''
    query = ''
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    onselect(index, feature)
  }

  $effect(() => {
    // Reset search & scroll when the level or selection changes.
    const lv = level
    const sel = selected?.uid ?? selected?.index ?? null
    if (bodyEl) {
      void lv
      void sel
      bodyEl.scrollTop = 0
    }
    rawQuery = ''
    query = ''
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  })

  onDestroy(() => {
    if (debounceTimer) clearTimeout(debounceTimer)
  })
</script>

<aside class="panel" style="width:{width}px">
  <header class="phead">
    <div class="htitles">
      <div class="micro">census 2026</div>
      <h2>2026 CENSUS</h2>
      <p>Statistics Canada <span class="sep" aria-hidden="true">·</span> 2026 Census boundary files</p>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse census panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="controls">
    <div class="metarow">
      <span class="mtext">
        <span>{levelName}</span>
        {#if loadingMeta}
          <span class="dot" aria-hidden="true">·</span>
          <span>loading manifest…</span>
        {:else if meta}
          <span class="dot" aria-hidden="true">·</span>
          <span>{formatNumber(shownTotal ?? 0)} boundaries</span>
          {#if bordersLoading}
            <span class="dot" aria-hidden="true">·</span>
            <span class="loading-note">loading lines…</span>
          {/if}
        {/if}
      </span>
    </div>

    {#if metaError}
      <div class="werror" role="status">
        <span class="werror-k" aria-hidden="true">!</span>
        <span class="werror-t">census metadata — {metaError}</span>
        {#if onretrymeta}
          <button class="inline-retry" type="button" onclick={onretrymeta}>↻ retry</button>
        {/if}
      </div>
    {/if}
    {#if tileManifestError}
      <div class="werror tile-manifest-err" role="status">
        <span class="werror-k" aria-hidden="true">!</span>
        <span class="werror-t">tile manifest — {tileManifestError}</span>
        {#if onretrytilemanifest}
          <button class="inline-retry" type="button" onclick={onretrytilemanifest}>↻ retry</button>
        {/if}
      </div>
    {/if}
    {#if bordersError}
      <div class="fieldnote warn border-err" role="status">
        <span class="fmsg">boundaries — {bordersError}</span>
        {#if onretryborders}
          <button class="inline-retry" type="button" onclick={onretryborders}>↻ retry</button>
        {/if}
      </div>
    {/if}
    {#if featuresError}
      <div class="fieldnote warn feat-err" role="status">
        <span class="fmsg">features — {featuresError}</span>
        {#if onretryfeatures}
          <button class="inline-retry" type="button" onclick={onretryfeatures}>↻ retry</button>
        {/if}
      </div>
    {/if}
  </div>

  <div class="pbody" bind:this={bodyEl}>
    {#if loadingMeta || noMeta}
      <div class="pstate" role="status">loading 2026 Census boundaries…</div>
    {:else if metaError && !meta}
      <div class="pstate err" role="status">census boundaries unavailable</div>
    {:else if meta}
      <section class="block levels-block">
        <div class="kicker">
          <span class="micro">boundary levels</span><span class="rule" aria-hidden="true"></span>
          <span class="idx">{groups.reduce((n, g) => n + g.levels.length, 0)}</span>
        </div>
        {#each groups as group (group.name)}
          <div class="cl-group" data-level-group={group.name}>
            <div class="cl-gname micro">{group.name}</div>
            <div class="cl-chips">
              {#each group.levels as lv (lv.id)}
                <button
                  type="button"
                  class={['level-chip', lv.id === level && 'active']}
                  data-level={lv.id}
                  aria-pressed={lv.id === level ? 'true' : 'false'}
                  onclick={() => onlevel(lv.id)}
                  title={lv.description || lv.name}
                >
                  <span class="lc-name">{lv.name}</span>
                  {#if lv.count != null}
                    <span class="lc-count">{formatNumber(lv.count)}</span>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
        {/each}
      </section>

      <section class="block credit-block">
        <p class="census-credit">
          Statistics Canada, 2026 Census Boundary Files · generalized cartographic boundary files · {licence}{#if tiled} · tiled zoom loading{/if}.
          <a href={datasetHref} target="_blank" rel="noopener noreferrer" aria-label="Statistics Canada 2026 Census boundary files (opens in a new tab)">dataset ↗</a>
          <a href={openDataHref} target="_blank" rel="noopener noreferrer" aria-label="Open Government open data (opens in a new tab)">open data ↗</a>
          <a href={licenceHref} target="_blank" rel="noopener noreferrer" aria-label="Open Government Licence – Canada (opens in a new tab)">licence ↗</a>
        </p>
      </section>

      {#if tiled}
        {#if tileManifestLoading}
          <div class="pstate tile-loading" role="status">loading tile manifest…</div>
        {:else if tileManifestError}
          <div class="pstate err tile-manifest-state" role="status">tile manifest unavailable — retry above</div>
        {:else if tileZoomTooWide}
          <div class="tile-hint" role="status">Zoom in to see {levelName.toLowerCase()}</div>
          <p class="search-hint">
            {levelName} load as map tiles only when zoomed in (viewport width ≤ ~90 km); pan and zoom to
            load the visible map tiles.
          </p>
        {:else}
          {#if tileLoadingCount > 0}
            <div class="fieldnote tile-loading" role="status">
              <span class="fmsg">loading {tileLoadingCount} of {Math.max(tileWantedCount, tileLoadingCount)} {levelName.toLowerCase()} tiles…</span>
            </div>
          {/if}
          {#if tileErrorCount > 0}
            <div class="fieldnote warn tile-err" role="status">
              <span class="fmsg">tiles — {tileErrorText}</span>
              {#if onretrytiles}
                <button class="inline-retry" type="button" onclick={onretrytiles}>↻ retry</button>
              {/if}
            </div>
          {/if}
          {#if tileWantedCount > 0 && tileLoadingCount === 0 && tileErrorCount === 0}
            <div class="tile-status micro" role="status">{formatNumber(tileWantedCount)} map tiles in view</div>
          {/if}
        {/if}
      {/if}

      {#if selected}
        <section class="census-feature-card" data-level={selected.level} data-index={selected.index} data-tile={selected.tile ?? ''} aria-label="Selected census boundary">
          <div class="dhead">
            <div class="dtitle">
              <div class="micro">selected boundary</div>
              <h3>{selName}</h3>
              {#if selSub}<div class="dtags"><span class="ctype">{selSub}</span></div>{/if}
            </div>
            <button class="dclose" type="button" onclick={onclear} aria-label="Clear selected boundary" title="Clear selection">×</button>
          </div>
          {#if selFeature}
            <dl class="fmeta">
              <div><dt>UID</dt><dd class="mono">{selFeature.uid ?? '—'}</dd></div>
              <div><dt>DGUID</dt><dd class="mono">{selFeature.dguid ?? '—'}</dd></div>
              <div><dt>Province</dt><dd>{selFeature.province || '—'}</dd></div>
              <div><dt>Land area</dt><dd>{formatLandAreaKm2(selFeature.land_area_m2)}</dd></div>
            </dl>
          {/if}
          {#if selDetail?.loading}
            <div class="dloading" role="status">loading feature boundary…</div>
          {:else if selDetail?.error}
            <div class="derr" role="status">
              <span>boundary outline — {selDetail.error}</span>
              {#if onretrydetail}
                <button class="inline-retry" type="button" onclick={onretrydetail}>↻ retry</button>
              {/if}
            </div>
          {/if}
        </section>
      {/if}

      {#if tiled}
        <section class="block search-block tiled-search">
          <div class="kicker">
            <span class="micro">search {levelName}</span><span class="rule" aria-hidden="true"></span>
            <span class="idx">{formatNumber(shownTotal ?? 0)}</span>
          </div>
          <label class="search-wrap">
            <span class="sr-only">Search {levelName}</span>
            <input
              class="census-search"
              type="search"
              autocomplete="off"
              spellcheck="false"
              placeholder={`Search unavailable for ${levelName.toLowerCase()}`}
              disabled
            />
          </label>
          <p class="search-hint tiled-search-note">
            Search available for larger boundary levels — click a block on the map.
          </p>
        </section>
      {:else}
      <section class="block search-block">
        <div class="kicker">
          <span class="micro">search {levelName}</span><span class="rule" aria-hidden="true"></span>
          <span class="idx">{#if query}{formatNumber(search.total)} match{search.total === 1 ? '' : 'es'}{:else}{formatNumber(shownTotal ?? featureList?.length ?? 0)}{/if}</span>
        </div>
        <label class="search-wrap">
          <span class="sr-only">Search {levelName}</span>
          <input
            class="census-search"
            type="search"
            autocomplete="off"
            spellcheck="false"
            placeholder={`Search ${levelName} by name, UID or DGUID…`}
            value={rawQuery}
            oninput={handleInput}
            disabled={!featureList && (featuresLoading || !features)}
          />
        </label>
        {#if featuresLoading && !featureList}
          <div class="pstate loading" role="status">loading {levelName.toLowerCase()}…</div>
        {:else if featuresError && !featureList}
          <div class="pstate err" role="status">feature list unavailable — retry above</div>
        {:else if !featureList}
          <div class="pstate">feature list not loaded</div>
        {:else if query}
          {#if search.results.length}
            <div class="census-results" role="listbox" aria-label="Census feature results">
              {#each search.results as r (r.feature.uid ?? r.index)}
                <button
                  type="button"
                  class="census-result"
                  role="option"
                  data-index={r.index}
                  data-uid={r.feature.uid ?? ''}
                  onclick={() => chooseResult(r.index, r.feature)}
                >
                  <span class="cr-name">{featureDisplayName(r.feature, level)}</span>
                  <span class="cr-meta">
                    {featureSubtitle(r.feature, level)}{#if r.feature.uid != null} · UID {r.feature.uid}{/if}{#if r.feature.land_area_m2 != null} · {formatLandAreaKm2(r.feature.land_area_m2)}{/if}
                  </span>
                </button>
              {/each}
            </div>
            {#if search.total > search.results.length}
              <div class="census-more micro">showing first {search.results.length} of {formatNumber(search.total)} — refine your search</div>
            {/if}
          {:else}
            <div class="census-none" role="status">no {levelName.toLowerCase()} match “{query.trim()}”</div>
          {/if}
        {:else}
          <p class="search-hint">
            Search {formatNumber(featureList.length)} {levelName.toLowerCase()} by name, UID, DGUID, type or province.
            Click a result to zoom and select it; click the map boundary or hover for details.
          </p>
        {/if}
      </section>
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

  .loading-note {
    color: var(--accent);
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
    flex: 1 1 auto;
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
    min-width: 0;
  }

  .kicker {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.42rem;
  }

  .kicker .micro {
    flex: none;
  }

  .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line);
  }

  .idx {
    flex: none;
    font-size: 0.58rem;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .pstate {
    padding: 0.6rem 0;
    font-size: 0.66rem;
    letter-spacing: 0.06em;
    color: var(--dim);
  }

  .pstate.err {
    color: var(--down);
  }

  .cl-group {
    margin-top: 0.5rem;
  }

  .cl-gname {
    margin-bottom: 0.28rem;
    font-size: 0.56rem;
    letter-spacing: 0.12em;
    color: var(--dim);
  }

  .cl-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem;
  }

  .level-chip {
    display: inline-flex;
    align-items: baseline;
    gap: 0.3rem;
    max-width: 100%;
    padding: 0.26rem 0.45rem;
    font: inherit;
    font-size: 0.62rem;
    letter-spacing: 0.03em;
    line-height: 1.25;
    text-align: left;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
    cursor: pointer;
  }

  .level-chip:hover,
  .level-chip:focus-visible {
    border-color: var(--accent-dim);
    background: var(--panel-hi);
    outline: none;
  }

  .level-chip.active {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--panel-hi);
  }

  .lc-name {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .lc-count {
    flex: none;
    font-size: 0.54rem;
    color: var(--dim);
  }

  .level-chip.active .lc-count {
    color: var(--accent);
  }

  .census-credit {
    margin: 0;
    font-size: 0.6rem;
    line-height: 1.55;
    letter-spacing: 0.02em;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .census-credit a {
    color: var(--dim);
    text-decoration: underline;
    text-decoration-color: var(--accent-dim);
    text-underline-offset: 2px;
    margin-left: 0.24rem;
  }

  .census-credit a:hover,
  .census-credit a:focus-visible {
    color: var(--accent);
    outline: none;
  }

  .census-feature-card {
    border: 1px solid var(--line);
    border-left: 3px solid rgb(55, 65, 120);
    background: var(--panel-hi);
    padding: 0.55rem 0.65rem 0.6rem;
  }

  .dhead {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .dtitle {
    min-width: 0;
  }

  .dtitle h3 {
    margin: 0.14rem 0 0;
    font-size: 0.82rem;
    font-weight: normal;
    line-height: 1.25;
    letter-spacing: 0.04em;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .dtags {
    margin-top: 0.24rem;
    font-size: 0.58rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .dclose {
    flex: none;
    width: 1.2rem;
    height: 1.2rem;
    padding: 0;
    font: inherit;
    font-size: 0.72rem;
    line-height: 1;
    color: var(--dim);
    background: var(--panel);
    border: 1px solid var(--line);
    cursor: pointer;
  }

  .dclose:hover,
  .dclose:focus-visible {
    color: var(--text);
    border-color: var(--accent-dim);
    outline: none;
  }

  .fmeta {
    display: grid;
    grid-template-columns: 1fr;
    gap: 0.2rem;
    margin: 0.5rem 0 0;
    padding-top: 0.42rem;
    border-top: 1px solid var(--line-soft);
  }

  .fmeta > div {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .fmeta dt {
    flex: none;
    font-size: 0.55rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .fmeta dd {
    margin: 0;
    min-width: 0;
    font-size: 0.64rem;
    line-height: 1.4;
    color: var(--text);
    text-align: right;
    overflow-wrap: anywhere;
  }

  .dloading {
    margin-top: 0.45rem;
    font-size: 0.62rem;
    color: var(--dim);
  }

  .derr {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.4rem;
    margin-top: 0.45rem;
    padding-top: 0.4rem;
    border-top: 1px solid var(--line-soft);
    font-size: 0.62rem;
    line-height: 1.4;
    color: var(--down);
  }

  .search-wrap {
    display: block;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .census-search {
    width: 100%;
    box-sizing: border-box;
    padding: 0.34rem 0.5rem;
    font: inherit;
    font-size: 0.68rem;
    letter-spacing: 0.02em;
    color: var(--text);
    background: var(--input-bg, var(--panel));
    border: 1px solid var(--line);
    outline: none;
  }

  .census-search:focus {
    border-color: var(--accent);
  }

  .census-search:disabled {
    color: var(--dim);
    cursor: default;
  }

  .census-results {
    margin-top: 0.4rem;
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--line-soft);
  }

  .census-result {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.14rem;
    width: 100%;
    padding: 0.38rem 0.15rem;
    font: inherit;
    text-align: left;
    color: var(--text);
    background: transparent;
    border: 0;
    border-bottom: 1px solid var(--line-soft);
    cursor: pointer;
  }

  .census-result:hover,
  .census-result:focus-visible {
    background: var(--panel-hi);
    outline: none;
  }

  .cr-name {
    font-size: 0.7rem;
    line-height: 1.3;
    letter-spacing: 0.03em;
    overflow-wrap: anywhere;
  }

  .cr-meta {
    font-size: 0.56rem;
    line-height: 1.35;
    letter-spacing: 0.05em;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .census-more {
    margin-top: 0.3rem;
    font-size: 0.56rem;
    color: var(--dim);
  }

  .census-none {
    margin-top: 0.45rem;
    font-size: 0.64rem;
    line-height: 1.45;
    color: var(--dim);
  }

  .search-hint {
    margin: 0.45rem 0 0;
    font-size: 0.62rem;
    line-height: 1.55;
    color: var(--dim);
  }

  .tile-hint {
    padding: 0.45rem 0.55rem;
    border: 1px solid var(--accent-dim);
    background: var(--panel-hi);
    font-size: 0.68rem;
    line-height: 1.4;
    letter-spacing: 0.04em;
    color: var(--accent);
  }

  .tile-status {
    font-size: 0.56rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .tile-manifest-err .werror-t {
    flex: 1 1 auto;
  }

  .census-search:disabled {
    opacity: 0.7;
  }

  .mono {
    font-family: inherit;
  }
</style>
