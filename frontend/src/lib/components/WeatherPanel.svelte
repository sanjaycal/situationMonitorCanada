<script>
  import {
    contrastText,
    formatExpiry,
    formatNumber,
    formatStatus,
    formatUtcClock,
    formatUtcStamp,
    safeHref
  } from '../format.js'
  import { WEATHER_TYPES, alertFill, alertType, provinceName } from '../weather.js'

  let {
    alertsDoc,
    weatherLoading,
    weatherRefreshing,
    weatherPreparing = false,
    weatherError,
    alertId,
    alertDetail = null,
    width = 360,
    oncollapse,
    onrefresh,
    onselect,
    onclear,
    onretrydetail
  } = $props()

  let listEl = $state(null)

  const alerts = $derived(alertsDoc?.alerts ?? [])
  const selected = $derived(alertId ? alerts.find((a) => a.id === alertId) ?? null : null)
  const updatedClock = $derived(alertsDoc?.fetched_at ? formatUtcClock(alertsDoc.fetched_at) : '—')
  const refreshing = $derived(weatherLoading || weatherRefreshing)
  const selectedFill = $derived(selected ? fillFor(selected.type) : '')
  // Detail payload for the selected alert: { id, loading, error, data }.
  // Summary fields render immediately; full text streams in from the detail
  // endpoint (older inline docs carry text_en directly on the summary).
  const inlineDetail = $derived(
    selected && !selected.detail_url && typeof selected.text_en === 'string'
      ? { loading: false, error: '', data: selected }
      : null
  )
  const detailState = $derived.by(() => {
    if (inlineDetail) return inlineDetail
    if (alertDetail && alertDetail.id === alertId) return alertDetail
    return { loading: true, error: '', data: null }
  })
  const detailText = $derived(
    detailState?.data?.text_en ?? detailState?.data?.text_fr ?? (inlineDetail ? selected?.text_en ?? '' : '')
  )
  const sourceHref = $derived(safeHref(alertsDoc?.source_url) ?? 'https://weather.gc.ca/')

  function fillFor(type) {
    return alertFill(type, alertsDoc?.colors)
  }

  function countFor(type) {
    if (!alertsDoc) return '—'
    return formatNumber(alertsDoc.counts?.[type] ?? 0)
  }

  // Keep the selected row visible inside the scrolling list (deep links,
  // map clicks, keyboard selection).
  $effect(() => {
    const id = alertId
    const doc = alertsDoc
    if (!id || !listEl || !doc) return
    const row = listEl.querySelector(`[data-alert-id="${CSS.escape(id)}"]`)
    if (row) row.scrollIntoView({ block: 'nearest' })
  })
</script>

<aside class="panel" style="width:{width}px">
  <header class="phead">
    <div class="htitles">
      <div class="micro">weather alerts</div>
      <h2>Weather warnings</h2>
      <p>
        Environment Canada <span class="sep" aria-hidden="true">·</span>
        <a href={sourceHref} target="_blank" rel="noopener noreferrer" aria-label="weather.gc.ca (opens in a new tab)"
          >weather.gc.ca</a
        >
      </p>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse weather panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="controls">
    <div class="chips" aria-label="Active alerts by type">
      {#each WEATHER_TYPES as type (type)}
        <span class="chip">
          <span class="sw" style="background:{fillFor(type)}"></span>
          <span class="cl">{type}</span>
          <span class="cn">{countFor(type)}</span>
        </span>
      {/each}
    </div>

    <div class="metarow">
      <span class="mtext">
        <span>{#if alertsDoc}updated {updatedClock} UTC{:else}updated —{/if}</span>
        {#if alertsDoc}
          <span class="dot" aria-hidden="true">·</span>
          <span>{formatNumber(alertsDoc.total ?? alerts.length)} active</span>
          {#if alertsDoc.stale}
            <span class="dot" aria-hidden="true">·</span>
            <span class="stale">stale cache</span>
          {/if}
        {/if}
      </span>
      <button
        class="refresh"
        type="button"
        onclick={onrefresh}
        disabled={refreshing}
        title="Refresh alerts from the backend"
      >
        {#if refreshing}◌ refreshing…{:else if weatherError}↻ retry{:else}↻ refresh{/if}
      </button>
    </div>

    {#if weatherError}
      <div class="werror" role="status">
        <span class="werror-k" aria-hidden="true">!</span>
        <span class="werror-t">{weatherError}</span>
        <button class="inline-retry" type="button" onclick={onrefresh}>↻ retry</button>
      </div>
    {/if}
  </div>

  {#if selected}
    <section class="detail" style="--acol:{selectedFill}" aria-label="Selected alert">
      <div class="dhead">
        <div class="dtitle">
          <h3>{selected.name_en}</h3>
          <div class="dtags">
            <span class="type-tag" style="background:{selectedFill};color:{contrastText(selectedFill)}">
              {alertType(selected.type)}
            </span>
            {#if selected.code}<span class="code-tag">{selected.code}</span>{/if}
            <span class="dstatus">{formatStatus(selected.status)}</span>
          </div>
        </div>
        <button
          class="dclose"
          type="button"
          onclick={onclear}
          aria-label="Clear selected alert"
          title="Clear selected alert"
        >
          ×
        </button>
      </div>

      <dl class="dmeta">
        <div>
          <dt>Region</dt>
          <dd>
            {selected.region} <span class="dprov">· {provinceName(selected.province)} ({selected.province})</span>
          </dd>
        </div>
        <div>
          <dt>Issued</dt>
          <dd>{formatUtcStamp(selected.issued)}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{formatUtcStamp(selected.expires)}</dd>
        </div>
      </dl>

      <div class="dtext">
        {#if detailText}
          {detailText}
        {:else if detailState?.error}
          <div class="derr" role="status">
            <span class="dmsg">could not load alert text — {detailState.error}</span>
            <button class="dretry" type="button" onclick={() => onretrydetail?.(selected.id)}>↻ retry</button>
          </div>
        {:else}
          <span class="dloading" role="status">loading alert text…</span>
        {/if}
      </div>
    </section>
  {/if}

  <div class="listhead">
    <span class="micro">active alerts</span>
    <span class="rule" aria-hidden="true"></span>
    <span class="lcount">{alertsDoc ? formatNumber(alerts.length) : '—'}</span>
  </div>

  <div class="list" bind:this={listEl}>
    {#if !alertsDoc && weatherLoading}
      <div class="pstate" role="status">{weatherPreparing ? 'preparing live data…' : 'loading weather alerts…'}</div>
    {:else if !alertsDoc}
      <div class="pstate err" role="status">
        {#if weatherError}weather alerts unavailable{:else}no weather data{/if}
      </div>
    {:else if alerts.length === 0}
      <div class="pstate">no active alerts</div>
    {:else}
      {#each alerts as a (a.id)}
        <button
          type="button"
          class={['alert-row', alertId === a.id && 'selected']}
          data-alert-id={a.id}
          style="--acol:{fillFor(a.type)}"
          onclick={() => onselect(a.id)}
          aria-pressed={alertId === a.id}
        >
          <span class="stripe" aria-hidden="true"></span>
          <span class="abody">
            <span class="aline">
              <span class="aname" title={a.name_en}>{a.short_en || a.name_en}</span>
              <span class="aexp">exp {formatExpiry(a.expires)}</span>
            </span>
            <span class="aline">
              <span class="aregion" title={a.region}>{a.region}</span>
              <span class="aprov">{a.province}</span>
            </span>
          </span>
        </button>
      {/each}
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

  .chips {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.28rem 0.4rem;
  }

  .chip {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    padding: 0.14rem 0.4rem;
    background: var(--bg);
    border: 1px solid var(--line-soft);
    font-size: 0.62rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    white-space: nowrap;
  }

  .chip .sw {
    width: 0.55rem;
    height: 0.55rem;
    flex: none;
    display: inline-block;
  }

  .chip .cl {
    color: var(--dim);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .chip .cn {
    margin-left: auto;
    color: var(--text);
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

  .detail {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    max-height: 36vh;
    min-height: 0;
    margin: 0.55rem 0.75rem 0;
    padding: 0.55rem 0.6rem 0.6rem 0.65rem;
    background: var(--panel-hi);
    border: 1px solid var(--line);
    border-left: 4px solid var(--acol, var(--down));
  }

  .dhead {
    flex: none;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .dtitle {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .dtitle h3 {
    margin: 0;
    font-size: 0.95rem;
    font-weight: normal;
    letter-spacing: 0.05em;
    line-height: 1.2;
    text-transform: uppercase;
    overflow-wrap: anywhere;
  }

  .dtags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem 0.4rem;
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
  }

  .type-tag {
    padding: 0.08rem 0.3rem;
    font-size: 0.58rem;
    letter-spacing: 0.1em;
  }

  .code-tag {
    padding: 0.05rem 0.28rem;
    border: 1px solid var(--line);
    color: var(--dim);
  }

  .dstatus {
    color: var(--text);
  }

  .dclose {
    flex: none;
    width: 1.45rem;
    height: 1.45rem;
    padding: 0;
    font: inherit;
    font-size: 0.95rem;
    line-height: 1;
    color: var(--dim);
    background: var(--panel);
    border: 1px solid var(--line);
    cursor: pointer;
  }

  .dclose:hover,
  .dclose:focus-visible {
    color: var(--down);
    border-color: var(--down);
    outline: none;
  }

  .dmeta {
    flex: none;
    margin: 0.45rem 0 0;
    padding: 0.4rem 0 0;
    border-top: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .dmeta > div {
    display: flex;
    gap: 0.5rem;
    font-size: 0.66rem;
    line-height: 1.4;
  }

  .dmeta dt {
    flex: none;
    width: 3.5rem;
    padding-top: 0.05rem;
    font-size: 0.58rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .dmeta dd {
    margin: 0;
    min-width: 0;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .dmeta .dprov {
    color: var(--dim);
  }

  .dtext {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    margin-top: 0.45rem;
    padding-top: 0.45rem;
    border-top: 1px solid var(--line);
    font-size: 0.7rem;
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text);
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

  .dloading {
    color: var(--dim);
    font-style: normal;
    letter-spacing: 0.04em;
  }

  .derr {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem 0.5rem;
    color: var(--down);
    font-size: 0.66rem;
    line-height: 1.45;
  }

  .dretry {
    font: inherit;
    font-size: 0.62rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    background: var(--panel);
    border: 1px solid var(--accent-dim);
    padding: 0.18rem 0.42rem;
    cursor: pointer;
  }

  .dretry:hover,
  .dretry:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }


  .listhead {
    flex: none;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.55rem 1rem 0.45rem;
    border-bottom: 1px solid var(--line);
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
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    background: var(--panel);
  }

  .pstate {
    padding: 0.9rem 1rem;
    font-size: 0.68rem;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .pstate.err {
    color: var(--down);
  }

  .alert-row {
    display: flex;
    align-items: stretch;
    width: 100%;
    margin: 0;
    padding: 0;
    border: 0;
    border-bottom: 1px solid var(--line-soft);
    background: var(--panel);
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .alert-row:hover {
    background: var(--panel-hi);
  }

  .alert-row:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }

  .alert-row.selected {
    background: var(--panel-hi);
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }

  .stripe {
    flex: none;
    width: 4px;
    background: var(--acol, var(--dim));
  }

  .abody {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.16rem;
    padding: 0.4rem 0.65rem 0.42rem 0.55rem;
  }

  .aline {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.5rem;
    min-width: 0;
  }

  .aname {
    flex: 0 1 auto;
    min-width: 0;
    font-size: 0.78rem;
    letter-spacing: 0.05em;
    line-height: 1.25;
    text-transform: uppercase;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .alert-row.selected .aname {
    color: var(--accent);
  }

  .aexp {
    flex: none;
    font-size: 0.58rem;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--dim);
    white-space: nowrap;
  }

  .aregion {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 0.67rem;
    line-height: 1.3;
    color: var(--dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .aprov {
    flex: none;
    padding: 0 0.25rem;
    font-size: 0.58rem;
    line-height: 1.2;
    letter-spacing: 0.08em;
    color: var(--dim);
    border: 1px solid var(--line);
  }
</style>
