<script>
  import { contrastText, formatNumber, formatPct } from '../format.js'
  import { NO_DATA_COLOR, abbreviateParty, partyColor } from '../parties.js'
  import { barContrast, shortenIfNeeded } from '../partyLabel.js'

  let {
    summary,
    detail,
    detailLoading,
    detailError,
    pollInfo,
    pollsLoading,
    pollsError,
    onback,
    onretry
  } = $props()

  const ed = $derived(detail?.ed ?? summary?.ed ?? '—')
  const provAbbr = $derived(detail?.province_abbr ?? summary?.province_abbr ?? '—')
  const name = $derived(detail?.name ?? summary?.name ?? '—')
  const province = $derived(detail?.province ?? summary?.province ?? '')
  const hasPolls = $derived(summary?.has_polls !== false && detail?.has_polls !== false)

  const sorted = $derived(
    detail
      ? [...detail.candidates].sort((a, b) => b.votes - a.votes || b.pct - a.pct)
      : []
  )
  const top = $derived(sorted.slice(0, 5))
  const more = $derived(Math.max(0, sorted.length - top.length))

  const winnerColour = $derived(partyColor(detail?.winner ?? summary?.winner ?? ''))
  const winnerCandidate = $derived(
    detail
      ? sorted.find((c) => c.name === detail.winner_name) ??
        sorted.find((c) => c.elected) ??
        sorted[0] ??
        null
      : null
  )

  const pollEntries = $derived.by(() => {
    const winners = pollInfo?.winners ?? {}
    return Object.entries(winners)
      .map(([party, count]) => ({
        party,
        count: Number(count) || 0,
        label: party === 'No winner' ? 'No winner' : abbreviateParty(party),
        color: party === 'No winner' ? NO_DATA_COLOR : partyColor(party)
      }))
      .sort((a, b) => {
        const an = a.party === 'No winner' ? 1 : 0
        const bn = b.party === 'No winner' ? 1 : 0
        if (an !== bn) return an - bn
        return b.count - a.count
      })
  })
</script>

<div class="riding">
  <div class="rtop">
    <button class="back" type="button" onclick={onback} title="Back to national results">
      ◂ all ridings
    </button>
    <span class="edline">ED {ed} · {provAbbr}</span>
  </div>

  <div class="rtitle">
    <h2>{name}</h2>
    <p class="rprov">
      {province}{#if detail?.poll_count} · {formatNumber(detail.poll_count)} polling divisions{/if}
    </p>
  </div>

  {#if detailError}
    <div class="rerror" role="status">
      <div class="rerror-title">could not load riding results</div>
      <div class="rerror-msg">{detailError}</div>
      <button class="retry" type="button" onclick={onretry}>↻ retry</button>
    </div>
  {:else if !detail}
    <div class="rloading" role="status">
      {detailLoading ? 'loading official results…' : 'no result data available'}
    </div>
  {:else}
    <div class="winner">
      <span class="wchip" style="background:{winnerColour}" aria-hidden="true"></span>
      <div class="winfo">
        <div class="micro">winner</div>
        <div class="wname">{detail.winner_name}</div>
        <div class="wparty">
          {detail.winner} ({abbreviateParty(detail.winner)}){#if winnerCandidate} · {formatNumber(
              winnerCandidate.votes
            )} votes · {formatPct(winnerCandidate.pct)}{/if}
        </div>
      </div>
    </div>

    <dl class="stats">
      <div>
        <dt>Turnout</dt>
        <dd>{formatPct(detail.turnout)}</dd>
      </div>
      <div>
        <dt>Ballots cast</dt>
        <dd>{formatNumber(detail.ballots)}</dd>
      </div>
      <div>
        <dt>Valid votes</dt>
        <dd>{formatNumber(detail.valid)}</dd>
      </div>
      <div>
        <dt>Rejected</dt>
        <dd>{formatNumber(detail.rejected)}</dd>
      </div>
      <div>
        <dt>Electors</dt>
        <dd>{formatNumber(detail.electors)}</dd>
      </div>
      <div>
        <dt>Polling stations</dt>
        <dd>{formatNumber(detail.desks)}</dd>
      </div>
    </dl>

    <div class="shead">
      <span class="micro">candidates</span>
      <span class="rule" aria-hidden="true"></span>
      <span class="scount">{sorted.length}</span>
    </div>

    <ol class="cands">
      {#each top as c (c.party + '|' + c.name)}
        <li
          class="row"
          {@attach barContrast}
          style="--pct:{c.pct}%; --party:{partyColor(c.party)}; --on-fill:{contrastText(partyColor(c.party))}"
        >
          <span class="who" {@attach shortenIfNeeded}>
            <span class="cname bar-wrap" data-on-bar>
              <span class="bar-under">{c.name}</span>
              <span class="bar-over" aria-hidden="true">{c.name}</span>
            </span>
            <span class="cparty bar-wrap" data-on-bar>
              <span class="bar-under">
                <span class="full">{c.party}</span>
                <span class="abbr">{abbreviateParty(c.party)}</span>
              </span>
              <span class="bar-over" aria-hidden="true">
                <span class="full">{c.party}</span>
                <span class="abbr">{abbreviateParty(c.party)}</span>
              </span>
            </span>
          </span>
          <span class="votes bar-wrap" data-on-bar>
            <span class="bar-under">{formatNumber(c.votes)}</span>
            <span class="bar-over" aria-hidden="true">{formatNumber(c.votes)}</span>
          </span>
          <span class="pct bar-wrap" data-on-bar>
            <span class="bar-under">{formatPct(c.pct)}</span>
            <span class="bar-over" aria-hidden="true">{formatPct(c.pct)}</span>
          </span>
        </li>
      {/each}
      {#if more > 0}
        <li class="more">+{more} more candidate{more === 1 ? '' : 's'}</li>
      {/if}
    </ol>

    {#if pollInfo && pollEntries.length}
      <div class="pollwins">
        <span class="micro">polls won —</span>
        <span class="pwlist">
          {#each pollEntries as entry, i (entry.party)}
            {#if i > 0}<span class="sep" aria-hidden="true">·</span>{/if}
            <span class={['pw', entry.party === 'No winner' && 'nowin']}>
              <span class="sw" style="background:{entry.color}" aria-hidden="true"></span>
              <span class="pn">{entry.label}</span>
              <span class="pc">{formatNumber(entry.count)}</span>
            </span>
          {/each}
        </span>
      </div>
    {:else if pollsLoading && hasPolls}
      <div class="pollwins">
        <span class="micro">polls won —</span>
        <span class="pwlist dim">loading polling divisions…</span>
      </div>
    {/if}

    {#if pollInfo && pollsError}
      <p class="pnote err">
        <span class="pnote-k">polling divisions</span> Poll winners loaded, but the map layer could not be
        drawn — {pollsError}
      </p>
    {:else if pollInfo}
      <p class="pnote">
        <span class="pnote-k">polling divisions</span> {pollInfo.poll_count
          ? `${formatNumber(pollInfo.poll_count)} polls`
          : 'Polls'} coloured by the party that won each one. Advance and special ballots count in the
        totals above but have no polling-division geography.
      </p>
    {:else if !pollsLoading && !hasPolls}
      <p class="pnote">
        <span class="pnote-k">polling divisions</span> No polling-division breakdown is available for
        this riding.
      </p>
    {:else if !pollsLoading && pollsError}
      <p class="pnote err">
        <span class="pnote-k">polling divisions</span> Polling-division data unavailable — {pollsError}
      </p>
    {/if}
  {/if}
</div>

<style>
  .riding {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
    min-width: 0;
  }

  .rtop {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .back {
    font: inherit;
    font-size: 0.64rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--line);
    padding: 0.22rem 0.45rem;
    cursor: pointer;
    white-space: nowrap;
  }

  .back:hover,
  .back:focus-visible {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--panel-hi);
    outline: none;
  }

  .edline {
    font-size: 0.64rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--dim);
    white-space: nowrap;
  }

  .rtitle h2 {
    margin: 0;
    font-size: 1.5rem;
    font-weight: normal;
    letter-spacing: 0.03em;
    line-height: 1.15;
    text-transform: uppercase;
    overflow-wrap: anywhere;
  }

  .rprov {
    margin: 0.28rem 0 0;
    font-size: 0.64rem;
    letter-spacing: 0.11em;
    text-transform: uppercase;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .rloading,
  .rerror {
    padding: 0.65rem 0.7rem;
    border: 1px solid var(--line);
    background: var(--panel-hi);
    font-size: 0.7rem;
    line-height: 1.5;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .rerror {
    border-color: var(--down);
    color: var(--down);
  }

  .rerror-title {
    font-size: 0.68rem;
    letter-spacing: 0.1em;
    margin-bottom: 0.25rem;
  }

  .rerror-msg {
    text-transform: none;
    letter-spacing: 0.02em;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .retry {
    margin-top: 0.5rem;
    font: inherit;
    font-size: 0.64rem;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--down);
    background: var(--panel);
    border: 1px solid var(--down);
    padding: 0.2rem 0.45rem;
    cursor: pointer;
  }

  .retry:hover,
  .retry:focus-visible {
    background: var(--down);
    color: #ffffff;
    outline: none;
  }

  .winner {
    display: flex;
    align-items: stretch;
    gap: 0.7rem;
    padding: 0.65rem 0.7rem;
    background: var(--panel-hi);
    border: 1px solid var(--line);
  }

  .wchip {
    width: 0.7rem;
    flex: none;
  }

  .winfo {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.14rem;
  }

  .wname {
    font-size: 1.06rem;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }

  .wparty {
    font-size: 0.7rem;
    line-height: 1.4;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .stats {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem 1rem;
  }

  .stats > div {
    display: flex;
    flex-direction: column;
    gap: 0.08rem;
    padding-bottom: 0.28rem;
    border-bottom: 1px solid var(--line-soft);
    min-width: 0;
  }

  .stats dt {
    font-size: 0.6rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--dim);
    white-space: nowrap;
  }

  .stats dd {
    margin: 0;
    font-size: 0.88rem;
    color: var(--text);
  }

  .shead {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.1rem;
  }

  .shead .micro {
    white-space: nowrap;
  }

  .rule {
    flex: 1 1 auto;
    height: 1px;
    background: var(--line);
  }

  .scount {
    font-size: 0.62rem;
    color: var(--dim);
    letter-spacing: 0.08em;
  }

  .cands {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.24rem;
  }

  .cands li.row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 28px;
    padding: 0.24rem 0.5rem;
    overflow: hidden;
    background: linear-gradient(
      to right,
      var(--party) 0 var(--pct),
      var(--line) var(--pct) 100%
    );
  }

  .who {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    min-width: 0;
    overflow: hidden;
    flex: 1 1 auto;
  }

  .cname {
    font-size: 1rem;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 0 1 auto;
    min-width: 0;
  }

  .cname .bar-under {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cparty {
    display: inline-block;
    font-size: 0.68rem;
    line-height: 1.25;
    color: var(--dim);
    white-space: nowrap;
    overflow: hidden;
    flex: 0 0 auto;
    max-width: 100%;
  }

  .cparty .bar-under,
  .cparty .bar-over {
    gap: 0.3rem;
  }

  .cparty .full {
    flex: none;
  }

  .cparty .abbr {
    display: none;
  }

  /* `is-short` is toggled at runtime with classList, so :global() keeps the
     compiler from pruning these rules. */
  .cparty:global(.is-short) .full {
    position: absolute;
    left: 0;
    top: 0;
    width: max-content;
    visibility: hidden;
  }

  .cparty:global(.is-short) .abbr {
    display: inline;
  }

  .votes {
    flex: none;
    font-size: 0.82rem;
    line-height: 1.25;
    color: var(--text);
  }

  .pct {
    flex: none;
    font-size: 0.82rem;
    line-height: 1.25;
    color: var(--accent);
    min-width: 3.15rem;
    text-align: right;
  }

  .cands li.more {
    display: block;
    color: var(--dim);
    font-size: 0.68rem;
    letter-spacing: 0.04em;
    padding-top: 0.05rem;
  }

  .pollwins {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.25rem 0.45rem;
    padding-top: 0.6rem;
    border-top: 1px solid var(--line);
    font-size: 0.72rem;
    line-height: 1.4;
  }

  .pollwins .micro {
    white-space: nowrap;
  }

  .pwlist {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.15rem 0.38rem;
    min-width: 0;
  }

  .pwlist.dim {
    color: var(--dim);
    font-size: 0.68rem;
    letter-spacing: 0.04em;
  }

  .pw {
    display: inline-flex;
    align-items: baseline;
    gap: 0.25rem;
    white-space: nowrap;
  }

  .pw .sw {
    width: 0.48rem;
    height: 0.48rem;
    flex: none;
    display: inline-block;
    align-self: center;
  }

  .pw .pn {
    color: var(--text);
  }

  .pw .pc {
    color: var(--text);
  }

  .pw.nowin .pn,
  .pw.nowin .pc {
    color: var(--dim);
  }

  .sep {
    color: var(--line);
  }

  .pnote {
    margin: 0;
    font-size: 0.66rem;
    line-height: 1.55;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .pnote.err {
    color: var(--down);
  }

  .pnote-k {
    display: inline-block;
    margin-right: 0.3rem;
    font-size: 0.58rem;
    letter-spacing: 0.13em;
    text-transform: uppercase;
    color: var(--text);
  }

  .pnote.err .pnote-k {
    color: var(--down);
  }
</style>
