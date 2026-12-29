<script>
  let {
    enabledLayers = [],
    mapGroups = [],
    capabilities = { election: false, weather: false, temperature: false },
    baseLayers = { lakes: true, rivers: false, roads: false },
    baseAvailability = { lakes: true, rivers: false, roads: false },
    baseLoading = { lakes: false, rivers: false, roads: false, labels: false },
    statusLoading,
    statusError,
    tileStatus = null,
    width = 380,
    oncollapse,
    onselectmap,
    onbaselayer,
    onresetview,
    onrefreshstatus,
    onretrytiles
  } = $props()

  // Map click priority hint: transit marker / station dot / election riding /
  // alert / census boundary (census is newest only when no higher pick layer).
  const clickHint = $derived(
    capabilities?.election
      ? 'a riding'
      : capabilities?.temperature
        ? 'a station'
        : capabilities?.transit
          ? 'a map marker'
          : capabilities?.weather
            ? 'an alert'
            : capabilities?.census
              ? 'a census boundary'
              : ''
  )
  const clickable = $derived(!!clickHint)

  const BASE_LAYERS = [
    { key: 'lakes', label: 'Lakes' },
    { key: 'rivers', label: 'Rivers' },
    { key: 'roads', label: 'Roads' },
    { key: 'labels', label: 'Road labels', needsRoads: true }
  ]
  // ROAD LABELS is only shown while ROADS is on and the labels data loaded.
  const baseToggles = $derived(
    BASE_LAYERS.map((layer) => ({
      ...layer,
      available: baseAvailability?.[layer.key] === true,
      loading: baseLoading?.[layer.key] === true,
      on: baseLayers?.[layer.key] === true
    })).filter(
      (layer) => !layer.needsRoads || (layer.available && baseLayers?.roads === true)
    )
  )
</script>

<aside class="panel" style="width:{width}px">
  <header class="phead">
    <div class="brand">
      <h1>Situation Monitor <span class="slashes">//</span> Canada</h1>
      <p>System · settings &amp; info</p>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse system panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="pbody">
    <section class="block">
      <div class="kicker">
        <span class="micro">map</span><span class="rule" aria-hidden="true"></span><span class="idx">01</span>
      </div>
      {#if mapGroups.length}
        <div class="map-groups" role="group" aria-label="Map layers">
          {#each mapGroups as group (group.name)}
            <div class="map-group" data-group={group.name}>
              <div class="group-head">
                <span class="micro">{group.name}</span><span class="rule" aria-hidden="true"></span>
              </div>
              <div class="map-options">
                {#each group.options as option (option.id)}
                  <button
                    type="button"
                    class={['map-option', enabledLayers.includes(option.id) && 'active']}
                    aria-pressed={enabledLayers.includes(option.id) ? 'true' : 'false'}
                    onclick={() => onselectmap(option.id)}
                  >
                    <span class="indicator" aria-hidden="true"
                      ><span class="idot">{enabledLayers.includes(option.id) ? '✓' : ''}</span></span
                    >
                    <span class="otext">
                      <span class="otitle">{option.title}</span>
                      <span class="osub">{option.sub}</span>
                    </span>
                  </button>
                {/each}
              </div>
            </div>
          {/each}
        </div>
      {:else if statusLoading}
        <div class="sloading" role="status">loading maps…</div>
      {:else if statusError}
        <div class="maperr" role="status">
          <span>map selector unavailable — source status failed</span>
          <button class="mini" type="button" onclick={onrefreshstatus} disabled={statusLoading}>
            {statusLoading ? '◌ retrying…' : '↻ retry'}
          </button>
        </div>
      {:else}
        <div class="sloading">no map sources available</div>
      {/if}
    </section>

    <section class="block">
      <div class="kicker">
        <span class="micro">base map</span><span class="rule" aria-hidden="true"></span><span class="idx">02</span>
      </div>
      <div
        class={['base-toggles', baseToggles.length === 4 && 'four']}
        role="group"
        aria-label="Base map layers"
      >
        {#each baseToggles as layer (layer.key)}
          <button
            type="button"
            class={['base-toggle', layer.on && 'on', layer.loading && 'loading']}
            aria-pressed={layer.on ? 'true' : 'false'}
            aria-busy={layer.loading ? 'true' : undefined}
            disabled={!layer.available || layer.loading}
            onclick={() => onbaselayer(layer.key)}
            title={layer.loading
              ? `Loading ${layer.label.toLowerCase()}…`
              : layer.available
                ? `Toggle ${layer.label.toLowerCase()} on the base map`
                : `${layer.label} layer unavailable`}
          >
            <span class="bbox" aria-hidden="true"><span class="btick"></span></span>
            <span class="blabel">{layer.label}</span>
            <span class="bstate">{layer.loading ? '…' : !layer.available ? 'n/a' : layer.on ? 'on' : 'off'}</span>
          </button>
        {/each}
      </div>
      {#if tileStatus && (tileStatus.loading > 0 || tileStatus.failed > 0)}
        <p class="tile-status" role="status" data-tile-loading={tileStatus.loading} data-tile-failed={tileStatus.failed}>
          {#if tileStatus.loading > 0}map tiles · loading {tileStatus.loading}{/if}{#if tileStatus.loading > 0 && tileStatus.failed > 0} · {/if}{#if tileStatus.failed > 0}{tileStatus.failed} failed{/if}
          {#if tileStatus.failed > 0 && onretrytiles}
            <button class="tile-retry" type="button" onclick={onretrytiles}>↻ retry</button>
          {/if}
        </p>
      {/if}
    </section>

    <section class="block">
      <div class="kicker">
        <span class="micro">view</span><span class="rule" aria-hidden="true"></span><span class="idx">03</span>
      </div>
      <button
        class="reset"
        type="button"
        onclick={onresetview}
        title="Clear the current selection and fit all of Canada"
      >
        <span class="ricon" aria-hidden="true">↺</span>
        <span>reset view</span>
      </button>
      <div class="hints">
        {#if clickable}
          <span class="hint"><kbd>click</kbd> {clickHint}</span>
        {/if}
        <span class="hint"><kbd>scroll</kbd> to zoom</span>
        <span class="hint"><kbd>drag</kbd> to pan</span>
        {#if clickable}
          <span class="hint"><kbd>esc</kbd> to clear</span>
        {/if}
      </div>
    </section>

    <div class="credit-foot">
      <a class="credits-link" href="/credits">
        <span>Credits &amp; sources</span>
        <span aria-hidden="true">→</span>
      </a>
      <p class="credit-note">
        Data sources, live status, licences, software credits and about this dashboard.
      </p>
    </div>
  </div>
</aside>

<style>
  .panel {
    height: 100vh;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--panel);
    border-left: 1px solid var(--line);
    overflow: hidden;
  }

  .phead {
    flex: none;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.85rem 1rem 0.75rem;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }

  .brand {
    min-width: 0;
  }

  .brand h1 {
    margin: 0;
    font-size: 0.95rem;
    font-weight: normal;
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

  .pbody {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.85rem 1rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .block {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .block + .block {
    border-top: 1px solid var(--line-soft);
    padding-top: 0.85rem;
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

  .idx {
    font-size: 0.58rem;
    letter-spacing: 0.1em;
    color: var(--dim);
  }

  .map-groups {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .map-group {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .group-head {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-bottom: 0.3rem;
  }

  .group-head .micro {
    font-size: 0.55rem;
    letter-spacing: 0.15em;
    white-space: nowrap;
  }

  .group-head .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line-soft);
  }

  .map-options {
    display: flex;
    flex-direction: column;
    gap: 0.34rem;
  }

  .maperr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.36rem 0.45rem;
    border: 1px solid var(--down);
    font-size: 0.64rem;
    line-height: 1.4;
    color: var(--down);
  }

  .map-option {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    column-gap: 0.55rem;
    width: 100%;
    padding: 0.42rem 0.55rem;
    font: inherit;
    text-align: left;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
    cursor: pointer;
  }

  .map-option:hover {
    border-color: var(--accent-dim);
    background: var(--panel-hi);
  }

  .map-option:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: 1px;
  }

  .map-option.active {
    border-color: var(--accent);
    background: var(--panel-hi);
  }

  .map-option.active:hover {
    border-color: var(--accent);
  }

  .indicator {
    flex: none;
    width: 0.9rem;
    height: 0.9rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--dim);
    background: var(--panel);
  }

  .idot {
    width: 0.46rem;
    height: 0.46rem;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    color: var(--accent);
    font-size: 0.62rem;
    line-height: 1;
  }

  .map-option.active .indicator {
    border-color: var(--accent);
    background: var(--panel-hi);
  }

  .map-option.active .idot {
    width: 100%;
    height: 100%;
    background: var(--accent);
    color: #ffffff;
  }

  .otext {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }

  .otitle {
    font-size: 0.76rem;
    letter-spacing: 0.06em;
    line-height: 1.25;
    text-transform: uppercase;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .map-option.active .otitle {
    color: var(--accent);
  }

  .osub {
    font-size: 0.62rem;
    letter-spacing: 0.04em;
    line-height: 1.3;
    color: var(--dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .base-toggles {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.38rem;
  }

  .base-toggles.four {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .tile-status {
    margin: 0.5rem 0 0;
    font-size: 0.6rem;
    letter-spacing: 0.06em;
    line-height: 1.4;
    text-transform: uppercase;
    color: var(--dim);
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .tile-retry {
    font: inherit;
    font-size: 0.58rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    background: transparent;
    border: 1px solid var(--accent-dim);
    padding: 0.06rem 0.32rem;
    cursor: pointer;
  }

  .tile-retry:hover,
  .tile-retry:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .base-toggle {
    display: flex;
    align-items: center;
    gap: 0.32rem;
    min-width: 0;
    padding: 0.32rem 0.36rem;
    font: inherit;
    font-size: 0.64rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text);
    background: var(--panel);
    border: 1px solid var(--line);
    cursor: pointer;
    text-align: left;
  }

  .base-toggle:hover:not(:disabled) {
    border-color: var(--accent);
    background: var(--panel-hi);
  }

  .base-toggle:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: 1px;
  }

  .base-toggle.on {
    border-color: var(--accent-dim);
    background: var(--panel-hi);
  }

  .base-toggle.loading {
    cursor: progress;
  }

  .base-toggle:disabled {
    color: var(--dim);
    border-color: var(--line-soft);
    background: var(--bg);
    cursor: default;
    opacity: 0.65;
  }

  .bbox {
    flex: none;
    width: 0.9rem;
    height: 0.9rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--dim);
    background: var(--panel);
  }

  .btick {
    width: 0.46rem;
    height: 0.46rem;
    display: block;
    background: transparent;
  }

  .base-toggle.on .bbox {
    border-color: var(--accent);
  }

  .base-toggle.on .btick {
    background: var(--accent);
  }

  .base-toggle:disabled .bbox {
    border-color: var(--line);
  }

  .blabel {
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .base-toggle.on .blabel {
    color: var(--accent);
  }

  .bstate {
    flex: none;
    font-size: 0.55rem;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .base-toggle.on .bstate {
    color: var(--accent);
  }

  .reset {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    width: 100%;
    padding: 0.34rem 0.55rem;
    font: inherit;
    font-size: 0.68rem;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    color: var(--accent);
    background: var(--panel);
    border: 1px solid var(--accent-dim);
    cursor: pointer;
  }

  .reset:hover,
  .reset:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .ricon {
    font-size: 0.78rem;
    line-height: 1;
  }

  .hints {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem 0.7rem;
    margin-top: 0.6rem;
  }

  .hint {
    display: inline-flex;
    align-items: center;
    gap: 0.32rem;
    font-size: 0.66rem;
    letter-spacing: 0.04em;
    color: var(--dim);
    white-space: nowrap;
  }

  kbd {
    font: inherit;
    font-size: 0.58rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--line);
    padding: 0.08rem 0.3rem;
  }

  .mini {
    flex: none;
    font: inherit;
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--down);
    background: var(--panel);
    border: 1px solid var(--down);
    padding: 0.1rem 0.35rem;
    cursor: pointer;
    white-space: nowrap;
  }

  .mini:hover:not(:disabled),
  .mini:focus-visible:not(:disabled) {
    background: var(--down);
    color: #ffffff;
    outline: none;
  }

  .mini:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .sloading {
    padding: 0.3rem 0;
    font-size: 0.68rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .credit-foot {
    margin-top: auto;
    padding-top: 0.85rem;
    border-top: 1px solid var(--line-soft);
  }

  .credits-link {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.45rem 0.55rem;
    font-size: 0.68rem;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    text-decoration: none;
    color: var(--accent);
    background: var(--panel);
    border: 1px solid var(--accent-dim);
  }

  .credits-link:hover,
  .credits-link:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .credit-note {
    margin: 0.4rem 0 0;
    font-size: 0.62rem;
    line-height: 1.5;
    color: var(--dim);
    overflow-wrap: anywhere;
  }
</style>
