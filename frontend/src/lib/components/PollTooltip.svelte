<script>
  import { formatNumber } from '../format.js'
  import { NO_DATA_COLOR, abbreviateParty, legendPartyName, partyColor } from '../parties.js'

  let { poll, x, y, insetLeft = 0, insetRight = 0 } = $props()

  let el = $state(null)
  let pos = $state({ left: -9999, top: -9999 })
  let placed = $state(false)

  const votes = $derived(
    Object.entries(poll?.votes ?? {})
      .map(([party, count]) => ({ party, count: Number(count) || 0 }))
      .filter((v) => Number.isFinite(v.count))
      .sort((a, b) => b.count - a.count || a.party.localeCompare(b.party))
  )
  const winner = $derived(typeof poll?.winner === 'string' && poll.winner ? poll.winner : null)
  const winnerColour = $derived(
    winner ? (winner === 'No winner' ? NO_DATA_COLOR : partyColor(winner)) : NO_DATA_COLOR
  )
  const hasElectors = $derived(poll?.electors != null)
  const hasRejected = $derived(poll?.rejected != null)

  // Place the tooltip near the cursor, flipping/clamping so it stays inside
  // the visible strip between the open panels (and the viewport).
  $effect(() => {
    const px = x
    const py = y
    const p = poll
    const il = insetLeft
    const ir = insetRight
    if (!el || !p) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    let minL = il + 8
    let maxL = vw - ir - w - 8
    if (maxL < minL) {
      minL = 8
      maxL = Math.max(8, vw - w - 8)
    }
    let left = px + 18
    if (left > maxL) left = px - 18 - w
    left = Math.max(minL, Math.min(left, maxL))
    let top = py + 16
    if (top + h > vh - 8) top = py - 16 - h
    top = Math.max(8, Math.min(top, vh - h - 8))
    pos = { left, top }
    placed = true
  })
</script>

<div
  class="poll-tip"
  bind:this={el}
  style="left:{pos.left}px; top:{pos.top}px; visibility:{placed ? 'visible' : 'hidden'}"
  role="tooltip"
>
  <div class="tip-head">
    <span class="tip-n">poll {poll.n}</span>
    {#if poll.name}
      <span class="tip-sep" aria-hidden="true">·</span>
      <span class="tip-name">{poll.name}</span>
    {/if}
  </div>

  {#if winner}
    <div class="tip-winner">
      <span class="sw" style="background:{winnerColour}" aria-hidden="true"></span>
      <span class="tip-k">winner</span>
      <span class="tip-wabbr">{abbreviateParty(winner)}</span>
      <span class="tip-wname">{legendPartyName(winner)}</span>
    </div>
  {:else}
    <div class="tip-winner nowin">
      <span class="sw" style="background:{NO_DATA_COLOR}" aria-hidden="true"></span>
      <span class="tip-k">no winner</span>
    </div>
  {/if}

  {#if votes.length}
    <ul class="tip-votes">
      {#each votes as v (v.party)}
        <li>
          <span class="sw" style="background:{partyColor(v.party)}" aria-hidden="true"></span>
          <span class="tv-abbr" title={v.party}>{abbreviateParty(v.party)}</span>
          <span class="tv-count">{formatNumber(v.count)}</span>
        </li>
      {/each}
    </ul>
  {:else}
    <div class="tip-empty">no votes recorded</div>
  {/if}

  {#if hasElectors || hasRejected}
    <div class="tip-foot">
      {#if hasElectors}<span>electors {formatNumber(poll.electors)}</span>{/if}
      {#if hasElectors && hasRejected}<span class="tip-sep" aria-hidden="true">·</span>{/if}
      {#if hasRejected}<span>rejected {formatNumber(poll.rejected)}</span>{/if}
    </div>
  {/if}
</div>

<style>
  .poll-tip {
    position: fixed;
    z-index: 25;
    width: max-content;
    max-width: 270px;
    min-width: 170px;
    padding: 0.45rem 0.55rem 0.45rem;
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--text);
    font-family: inherit;
    font-size: 0.68rem;
    line-height: 1.35;
    pointer-events: none;
  }

  .tip-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.1rem 0.3rem;
    font-size: 0.72rem;
    letter-spacing: 0.05em;
    line-height: 1.3;
    text-transform: uppercase;
    color: var(--text);
  }

  .tip-n {
    flex: none;
    color: var(--accent);
  }

  .tip-sep {
    color: var(--dim);
  }

  .tip-name {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .tip-winner {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    margin-top: 0.32rem;
    font-size: 0.66rem;
    min-width: 0;
    white-space: nowrap;
  }

  .tip-k {
    font-size: 0.56rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .tip-wabbr {
    color: var(--text);
    letter-spacing: 0.04em;
  }

  .tip-wname {
    min-width: 0;
    color: var(--dim);
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sw {
    width: 0.5rem;
    height: 0.5rem;
    flex: none;
    display: inline-block;
  }

  .tip-votes {
    list-style: none;
    margin: 0.34rem 0 0;
    padding: 0.3rem 0 0;
    border-top: 1px solid var(--line-soft);
    display: flex;
    flex-direction: column;
    gap: 0.12rem;
  }

  .tip-votes li {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    min-width: 0;
    font-size: 0.66rem;
    line-height: 1.35;
  }

  .tv-abbr {
    flex: none;
    min-width: 2.05rem;
    color: var(--text);
    letter-spacing: 0.04em;
  }

  .tv-count {
    margin-left: auto;
    padding-left: 1.1rem;
    color: var(--text);
    white-space: nowrap;
  }

  .tip-empty {
    margin-top: 0.34rem;
    padding-top: 0.3rem;
    border-top: 1px solid var(--line-soft);
    font-size: 0.62rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .tip-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.12rem 0.3rem;
    margin-top: 0.34rem;
    padding-top: 0.3rem;
    border-top: 1px solid var(--line-soft);
    font-size: 0.58rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dim);
  }
</style>
