<script>
  import { safeHref } from '../format.js'

  let {
    layers = { lakes: true, rivers: false, roads: false, labels: true },
    availability = { lakes: true, rivers: false, roads: false, labels: false },
    sourceUrl = null,
    tileStatus = null,
    onretrytiles,
    width = 360,
    oncollapse
  } = $props()

  const href = $derived(safeHref(sourceUrl) ?? 'https://open.canada.ca/data/en/dataset/6a8e6c9f-72a7-4bae-8613-40d39c8a1520')

  const rows = $derived([
    {
      key: 'land',
      label: 'Land',
      color: '#e8e4d8',
      state: 'on',
      detail: 'NRCan Atlas of Canada 1:1M land fill'
    },
    {
      key: 'lakes',
      label: 'Lakes',
      color: '#6f7c76',
      state: availability.lakes ? (layers.lakes ? 'on' : 'off') : 'n/a',
      detail: layers.lakes
        ? 'Lakes cut out of the land · shore outlines drawn'
        : 'Lakes filled as land · no shore outlines'
    },
    {
      key: 'coastline',
      label: 'Coastline',
      color: '#6f7c76',
      state: 'on',
      detail: 'Ocean coastline, always drawn'
    },
    {
      key: 'provinces',
      label: 'Province borders',
      color: '#c3beaf',
      state: 'on',
      detail: 'Internal provincial and territorial borders'
    },
    {
      key: 'rivers',
      label: 'Rivers',
      color: '#4a90d9',
      state: !availability.rivers ? 'n/a' : layers.rivers ? 'on' : 'off',
      detail: 'Atlas of Canada 1:1M rivers and lake centerlines'
    },
    {
      key: 'roads',
      label: 'Roads',
      color: '#8c8c84',
      state: !availability.roads ? 'n/a' : layers.roads ? 'on' : 'off',
      detail: 'Statistics Canada 2026 Road Network File (RNF) streets and highways'
    },
    // Road labels only apply while ROADS is on.
    ...(layers.roads
      ? [
          {
            key: 'labels',
            label: 'Road labels',
            color: '#3f4642',
            state: !availability.labels ? 'n/a' : layers.labels ? 'on' : 'off',
            detail: '2026 RNF road names drawn along the roads'
          }
        ]
      : [])
  ])
</script>

<aside class="panel" style="width:{width}px">
  <header class="lhead">
    <div class="lhead-title">
      <span class="lmark" aria-hidden="true"></span>
      <span class="micro">base map</span>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse map panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="pbody">
    <section class="block">
      <div class="kicker"><span class="micro">base map</span><span class="rule" aria-hidden="true"></span></div>
      <h2 class="btitle">NRCan Atlas 1:1M</h2>
      <p class="bsub">Natural Resources Canada · Atlas 1:1M · no layers enabled</p>
      <p class="bnote">
        No layers enabled. Enable layers under <span class="mono">SYSTEM → MAP</span> to show
        election results, weather alerts or current temperatures.
      </p>
    </section>

    <section class="block">
      <div class="kicker">
        <span class="micro">base layers</span><span class="rule" aria-hidden="true"></span>
        <span class="bidx">{rows.length}</span>
      </div>
      <ul class="blist">
        {#each rows as row (row.key)}
          <li class="brow" title={row.detail}>
            <span class={['sw', row.key === 'land' && 'land']} style="background:{row.color}" aria-hidden="true"></span>
            <span class="blabel">{row.label}</span>
            <span class={['bstate', row.state === 'on' && 'on', row.state === 'n/a' && 'na']}>{row.state}</span>
          </li>
        {/each}
      </ul>
      <p class="bhint">
        Lakes, rivers, roads and road labels (when roads are on) can be toggled under
        <span class="mono">SYSTEM → BASE MAP</span>.
      </p>
      {#if tileStatus && (tileStatus.loading > 0 || tileStatus.failed > 0)}
        <p class="tile-status" role="status">
          {#if tileStatus.loading > 0}loading map tiles{/if}{#if tileStatus.loading > 0 && tileStatus.failed > 0} · {/if}{#if tileStatus.failed > 0}{tileStatus.failed} tile{tileStatus.failed === 1 ? '' : 's'} failed{/if}
          {#if tileStatus.failed > 0 && onretrytiles}
            <button class="tile-retry" type="button" onclick={onretrytiles}>↻ retry</button>
          {/if}
        </p>
      {/if}
    </section>

    <footer class="source">
      <div class="micro">source</div>
      <p>
        Natural Resources Canada Atlas of Canada 1:1M (Landmass, Waterbodies, Islands,
        BoundaryLines; Rivers) · Statistics Canada 2026 Road Network File (RNF roads &amp;
        road labels), Open Government Licence – Canada.
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title="Natural Resources Canada — Atlas of Canada 1:1M dataset (opens in a new tab)"
          aria-label="Natural Resources Canada dataset (opens in a new tab)">↗</a
        >
      </p>
    </footer>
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

  .lhead {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.55rem 1rem 0.5rem;
    border-bottom: 1px solid var(--line);
    background: var(--panel);
  }

  .lhead-title {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
  }

  .lhead-title .micro {
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .lmark {
    width: 0.5rem;
    height: 0.5rem;
    flex: none;
    display: inline-block;
    background: var(--accent);
  }

  .pbody {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.85rem 1rem 1.2rem;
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

  .bidx {
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .btitle {
    margin: 0;
    font-size: 1.5rem;
    font-weight: normal;
    letter-spacing: 0.04em;
    line-height: 1.15;
    text-transform: uppercase;
  }

  .bsub {
    margin: 0.3rem 0 0;
    font-size: 0.64rem;
    letter-spacing: 0.11em;
    line-height: 1.5;
    text-transform: uppercase;
    color: var(--dim);
  }

  .bnote {
    margin: 0.65rem 0 0;
    font-size: 0.7rem;
    line-height: 1.6;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .mono {
    font-family: inherit;
    color: var(--dim);
    letter-spacing: 0.04em;
  }

  .bnote .mono {
    color: var(--text);
    white-space: nowrap;
  }

  .blist {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
  }

  .brow {
    display: grid;
    grid-template-columns: 0.62rem minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 0.5rem;
    padding: 0.34rem 0;
    border-bottom: 1px solid var(--line-soft);
    font-size: 0.72rem;
    line-height: 1.35;
  }

  .brow:last-child {
    border-bottom: 0;
  }

  .sw {
    width: 0.62rem;
    height: 0.62rem;
    display: inline-block;
    flex: none;
  }

  .sw.land {
    border: 1px solid var(--line);
  }

  .blabel {
    color: var(--text);
    letter-spacing: 0.03em;
  }

  .bstate {
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .bstate.on {
    color: var(--accent);
  }

  .bstate.na {
    color: var(--dim);
  }

  .bhint {
    margin: 0.55rem 0 0;
    font-size: 0.64rem;
    line-height: 1.5;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .tile-status {
    margin: 0.45rem 0 0;
    font-size: 0.62rem;
    letter-spacing: 0.05em;
    color: var(--dim);
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .tile-retry {
    font: inherit;
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    background: transparent;
    border: 1px solid var(--accent-dim);
    padding: 0.08rem 0.34rem;
    cursor: pointer;
  }

  .tile-retry:hover,
  .tile-retry:focus-visible {
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .source {
    margin-top: auto;
    border-top: 1px solid var(--line);
    padding-top: 0.65rem;
  }

  .source p {
    margin: 0.3rem 0 0;
    font-size: 0.64rem;
    line-height: 1.55;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .source a {
    color: var(--accent);
    text-decoration: none;
    margin-left: 0.15rem;
  }

  .source a:hover,
  .source a:focus-visible {
    text-decoration: underline;
    outline: none;
  }
</style>
