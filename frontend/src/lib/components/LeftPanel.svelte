<script>
  import { formatDateLong, formatNumber, formatPct, safeHref } from '../format.js'
  import { abbreviateParty, legendPartyName, partyColor } from '../parties.js'
  import RidingDetail from './RidingDetail.svelte'

  let {
    meta,
    year = '2025',
    electionLoading,
    electionError,
    bootError,
    selectedEd,
    summary,
    detail,
    detailLoading,
    detailError,
    pollInfo,
    pollsLoading,
    pollsError,
    width = 360,
    oncollapse,
    onback,
    onretry,
    onretryload
  } = $props()

  let bodyEl = $state(null)

  const parties = $derived(meta?.parties ?? [])
  const seatParties = $derived(parties.filter((p) => (p.seats ?? 0) > 0))
  const minorParties = $derived(parties.filter((p) => !(p.seats > 0)))
  const totals = $derived(meta?.totals ?? {})
  const dateLabel = $derived(meta ? formatDateLong(meta.date) : '')

  // The legend follows the active election's seat-holding parties (meta.parties
  // is sorted seats desc then votes desc), plus the shared fallback swatch.
  const legendItems = $derived([
    ...seatParties.map((p) => ({
      abbr: p.abbr ?? abbreviateParty(p.name),
      name: legendPartyName(p.name),
      full: p.name,
      color: p.color ?? partyColor(p.name)
    })),
    { abbr: 'OTH', name: 'Other / no data', full: 'Other / no data', color: '#7d8a84' }
  ])

  // Jump back to the top whenever the panel switches between summary and a
  // riding (or to another riding).
  $effect(() => {
    const key = selectedEd ?? 'summary'
    if (bodyEl) {
      void key
      bodyEl.scrollTop = 0
    }
  })
</script>

<aside class="panel" style="width:{width}px">
  <header class="lhead">
    <div class="lhead-title">
      <span class="lmark" aria-hidden="true"></span>
      <span class="micro">election {year}</span>
    </div>
    <button
      class="sq-btn"
      type="button"
      onclick={oncollapse}
      aria-label="Collapse election panel"
      title="Collapse panel"
    >
      ×
    </button>
  </header>

  <div class="pbody" bind:this={bodyEl}>
    {#if selectedEd != null && summary}
      <RidingDetail
        {summary}
        {detail}
        {detailLoading}
        {detailError}
        {pollInfo}
        {pollsLoading}
        {pollsError}
        onback={onback}
        onretry={onretry}
      />
    {:else if meta}
      <section class="block">
        <div class="kicker"><span class="micro">federal election</span><span class="rule"></span></div>
        <h2 class="etitle">{meta.title}</h2>
        <p class="esub">{dateLabel} · {formatNumber(totals.ridings)} ridings · Elections Canada</p>

        <div class="seat-chips" aria-label="Seats by party">
          {#each seatParties as p (p.name)}
            <span class="seat-chip" title="{p.name}: {p.seats} seats">
              <span class="sw" style="background:{p.color ?? partyColor(p.name)}"></span>
              <span class="sc-abbr">{p.abbr ?? abbreviateParty(p.name)}</span>
              <span class="sc-n">{p.seats}</span>
            </span>
          {/each}
        </div>
      </section>

      <section class="block">
        <div class="kicker"><span class="micro">seats &amp; popular vote</span><span class="rule"></span></div>
        <div class="ptable">
          <div class="prow phead-row">
            <span></span>
            <span></span>
            <span>party</span>
            <span class="num">seats</span>
            <span class="num">vote</span>
          </div>
          {#each seatParties as p (p.name)}
            <div class="prow">
              <span class="sw" style="background:{p.color ?? partyColor(p.name)}"></span>
              <span class="pabbr">{p.abbr ?? abbreviateParty(p.name)}</span>
              <span class="pname" title={p.name}>{p.name}</span>
              <span class="num pseats">{p.seats ?? 0}</span>
              <span class="num ppct">{formatPct(p.pct)}</span>
            </div>
          {/each}
        </div>
        {#if minorParties.length}
          <details class="minor-parties">
            <summary>
              <span class="sum-box" aria-hidden="true"><span class="plus">+</span><span class="minus">−</span></span>
              <span class="sum-text">{minorParties.length} more parties on the ballot</span>
              <span class="sum-seats">0 seats</span>
            </summary>
            <div class="ptable minor-table">
              {#each minorParties as p (p.name)}
                <div class="prow minor">
                  <span class="sw" style="background:{p.color ?? partyColor(p.name)}"></span>
                  <span class="pabbr">{p.abbr ?? abbreviateParty(p.name)}</span>
                  <span class="pname" title={p.name}>{p.name}</span>
                  <span class="num pseats">{p.seats ?? 0}</span>
                  <span class="num ppct">{formatPct(p.pct)}</span>
                </div>
              {/each}
            </div>
          </details>
        {/if}
      </section>

      <section class="block">
        <div class="kicker"><span class="micro">national totals</span><span class="rule"></span></div>
        <dl class="totals">
          <div><dt>Ballots cast</dt><dd>{formatNumber(totals.ballots)}</dd></div>
          <div><dt>Valid votes</dt><dd>{formatNumber(totals.valid)}</dd></div>
          <div><dt>Rejected</dt><dd>{formatNumber(totals.rejected)}</dd></div>
          <div><dt>Electors</dt><dd>{formatNumber(totals.electors)}</dd></div>
          <div><dt>Turnout</dt><dd>{formatPct(totals.turnout)}</dd></div>
          <div><dt>Polling stations</dt><dd>{formatNumber(totals.polls)}</dd></div>
        </dl>
      </section>

      <section class="block">
        <div class="kicker"><span class="micro">base map</span><span class="rule"></span></div>
        <ul class="legend">
          {#each legendItems as item (item.abbr + '|' + item.full)}
            <li title={item.full}>
              <span class="sw" style="background:{item.color}"></span>
              <span class="lg-abbr">{item.abbr}</span>
              <span class="lg-name">{item.name}</span>
            </li>
          {/each}
        </ul>
        <p class="legend-note">
          Ridings are coloured by winning party; 1px borders outline all {formatNumber(
            totals.ridings ?? 0
          )} districts. Polling divisions appear when a riding is selected.
        </p>
      </section>

      <footer class="source">
        <div class="micro">source</div>
        <p>
          {meta.source}{#if safeHref(meta.source_url)}
            <a
              href={safeHref(meta.source_url)}
              target="_blank"
              rel="noopener noreferrer"
              title="Elections Canada (opens in a new tab)"
              aria-label="Elections Canada website (opens in a new tab)">↗</a
            >{/if}
        </p>
      </footer>
    {:else}
      <div class="placeholder" role="status">
        <div class="micro">{year} federal election</div>
        {#if electionError}
          <p class="ph-err">Election data could not be loaded.</p>
          <p class="ph-sub">{electionError}</p>
          <button class="ph-retry" type="button" onclick={onretryload}>↻ retry</button>
        {:else if bootError}
          <p class="ph-err">Election data could not be loaded.</p>
          <p class="ph-sub">See the banner on the map for details.</p>
        {:else}
          <p>{electionLoading === false ? 'no election data available' : 'loading election results…'}</p>
        {/if}
      </div>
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
    background: var(--accent);
    display: inline-block;
  }

  .pbody {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 0.8rem 1rem 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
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
    margin-bottom: 0.45rem;
  }

  .kicker .micro {
    white-space: nowrap;
  }

  .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line);
  }

  .etitle {
    margin: 0;
    font-size: 1.12rem;
    font-weight: normal;
    letter-spacing: 0.03em;
    line-height: 1.28;
    text-transform: uppercase;
    overflow-wrap: anywhere;
    text-wrap: balance;
  }

  .esub {
    margin: 0.3rem 0 0;
    font-size: 0.62rem;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    color: var(--dim);
    line-height: 1.5;
  }

  .seat-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.22rem;
    margin-top: 0.55rem;
  }

  .seat-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.26rem;
    padding: 0.15rem 0.3rem;
    background: var(--bg);
    border: 1px solid var(--line);
    font-size: 0.66rem;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }

  .sw {
    width: 0.55rem;
    height: 0.55rem;
    flex: none;
    display: inline-block;
  }

  .sc-abbr {
    color: var(--dim);
  }

  .sc-n {
    color: var(--text);
  }

  .ptable {
    display: flex;
    flex-direction: column;
  }

  .prow {
    display: grid;
    grid-template-columns: 0.6rem 1.9rem minmax(0, 1fr) 2.1rem 2.8rem;
    column-gap: 0.42rem;
    align-items: baseline;
    padding: 0.19rem 0;
    border-bottom: 1px solid var(--line-soft);
    font-size: 0.76rem;
    line-height: 1.35;
  }

  .prow:last-child {
    border-bottom: 0;
  }

  .prow .sw {
    align-self: center;
  }

  .phead-row {
    padding-top: 0;
    padding-bottom: 0.3rem;
    border-bottom: 1px solid var(--line);
    font-size: 0.58rem;
    letter-spacing: 0.13em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .num {
    text-align: right;
    white-space: nowrap;
  }

  .pabbr {
    color: var(--text);
    letter-spacing: 0.05em;
  }

  .pname {
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }

  .prow.minor .pabbr,
  .prow.minor .pname,
  .prow.minor .num {
    color: var(--dim);
  }

  .pseats {
    color: var(--text);
  }

  .ppct {
    color: var(--dim);
  }

  .minor-parties summary {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.36rem 0 0.05rem;
    list-style: none;
    cursor: pointer;
    font-size: 0.68rem;
    letter-spacing: 0.04em;
    color: var(--dim);
  }

  .minor-parties summary::-webkit-details-marker {
    display: none;
  }

  .minor-parties summary:hover .sum-text {
    color: var(--accent);
  }

  .minor-parties summary:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: 1px;
  }

  .sum-box {
    flex: none;
    width: 0.95rem;
    height: 0.95rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--line);
    background: var(--bg);
    color: var(--text);
    font-size: 0.72rem;
    line-height: 1;
  }

  .minor-parties summary:hover .sum-box {
    border-color: var(--accent);
    color: var(--accent);
  }

  .minus {
    display: none;
  }

  .minor-parties[open] .plus {
    display: none;
  }

  .minor-parties[open] .minus {
    display: inline;
  }

  .sum-text {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sum-seats {
    flex: none;
    margin-left: auto;
    color: var(--dim);
  }

  .minor-table {
    margin-top: 0.35rem;
    border-top: 1px solid var(--line-soft);
  }

  .totals {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem 1.1rem;
  }

  .totals > div {
    display: flex;
    flex-direction: column;
    gap: 0.08rem;
    padding-bottom: 0.28rem;
    border-bottom: 1px solid var(--line-soft);
    min-width: 0;
  }

  .totals dt {
    font-size: 0.6rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--dim);
    white-space: nowrap;
  }

  .totals dd {
    margin: 0;
    font-size: 0.9rem;
    color: var(--text);
  }

  .legend {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.3rem 0.8rem;
  }

  .legend li {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    font-size: 0.68rem;
    line-height: 1.3;
  }

  .lg-abbr {
    flex: none;
    color: var(--text);
    letter-spacing: 0.05em;
  }

  .lg-name {
    min-width: 0;
    color: var(--dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .legend-note {
    margin: 0.55rem 0 0;
    font-size: 0.64rem;
    line-height: 1.5;
    color: var(--dim);
    overflow-wrap: anywhere;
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

  .placeholder {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.4rem 0;
    font-size: 0.72rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .placeholder p {
    margin: 0;
  }

  .ph-err {
    color: var(--down);
  }

  .ph-sub {
    font-size: 0.64rem;
    letter-spacing: 0.04em;
    text-transform: none;
  }

  .ph-retry {
    align-self: flex-start;
    margin-top: 0.3rem;
    padding: 0.2rem 0.45rem;
    font: inherit;
    font-size: 0.64rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--down);
    background: var(--panel);
    border: 1px solid var(--down);
    cursor: pointer;
  }

  .ph-retry:hover,
  .ph-retry:focus-visible {
    background: var(--down);
    color: #ffffff;
    outline: none;
  }
</style>
