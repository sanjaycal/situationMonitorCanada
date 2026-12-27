<script>
  import { formatUtcClock } from '../format.js'
  import { modeColour, modeLabel, sanitizeColour } from '../transit.js'

  let { hover, insetLeft = 0, insetRight = 0 } = $props()

  let el = $state(null)
  let pos = $state({ left: -9999, top: -9999 })
  let placed = $state(false)

  const kind = $derived(hover?.kind ?? '')
  const data = $derived(hover?.data ?? null)
  const vColour = $derived(
    sanitizeColour(data?.colour) || modeColour(data?.mode)
  )
  const eta = $derived.by(() => {
    const ns = data?.next_stop
    if (!ns || ns.eta == null) return ''
    const n = Number(ns.eta)
    if (!Number.isFinite(n)) return String(ns.eta)
    // epoch seconds or milliseconds
    const d = new Date(n > 1e12 ? n : n * 1000)
    if (Number.isNaN(d.getTime())) return ''
    return formatUtcClock(d.toISOString()) + ' UTC'
  })

  $effect(() => {
    const px = hover?.x
    const py = hover?.y
    const k = kind
    const d = data
    const il = insetLeft
    const ir = insetRight
    if (!el || !k || !d || px == null || py == null) return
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
    let left = px + 16
    if (left > maxL) left = px - 16 - w
    left = Math.max(minL, Math.min(left, maxL))
    let top = py + 14
    if (top + h > vh - 8) top = py - 14 - h
    top = Math.max(8, Math.min(top, vh - h - 8))
    pos = { left, top }
    placed = true
  })
</script>

<div
  class="ttip"
  bind:this={el}
  style="left:{pos.left}px; top:{pos.top}px; visibility:{placed ? 'visible' : 'hidden'}"
  role="tooltip"
>
  {#if kind === 'vehicle' && data}
    <div class="trow">
      <span class="tbadge" style="background:{vColour}">{data.route_label || data.route_id || '?'}</span>
      <span class="tname">{data.headsign || data.route_name || 'Transit vehicle'}</span>
    </div>
    <div class="tmeta">
      vehicle {data.vehicle || data.id} · {modeLabel(data.mode)}{#if data.route_name && data.headsign}
        · {data.route_name}{/if}
    </div>
    {#if data.next_stop}
      <div class="tnext">next: {data.next_stop.name}{#if eta} · {eta}{/if}</div>
    {/if}
    {#if data.estimated}
      <div class="test">estimated from subway predictions</div>
    {/if}
  {:else if kind === 'stop' && data}
    <div class="tname">{data.name}</div>
    <div class="tmeta">{data.id}{#if data.code} · stop {data.code}{/if}</div>
    <div class="thint">click for live arrivals</div>
  {:else if kind === 'route' && data}
    <div class="trow">
      <span class="tbadge" style="background:{vColour}">{data.label || data.id || '?'}</span>
      <span class="tname">{data.name || 'Transit route'}</span>
    </div>
    <div class="tmeta">
      {modeLabel(data.mode)} · route {data.id}{#if data.vehicle_count != null}
        · {data.vehicle_count} live {Number(data.vehicle_count) === 1 ? 'vehicle' : 'vehicles'}{/if}
    </div>
    <div class="thint">click to select route</div>
  {:else if kind === 'alert' && data}
    <div class="trow">
      <span class="tbadge alert">!</span>
      <span class="tname">{data.title}</span>
    </div>
    <div class="tmeta">
      {data.effect_label || 'service alert'}{#if data.route_labels?.length} · {data.route_labels.join(', ')}{/if}
    </div>
    <div class="thint">click for alert details</div>
  {/if}
</div>

<style>
  .ttip {
    position: fixed;
    z-index: 26;
    width: max-content;
    max-width: 280px;
    min-width: 150px;
    padding: 0.42rem 0.55rem;
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--text);
    font-family: inherit;
    font-size: 0.68rem;
    line-height: 1.4;
    pointer-events: none;
  }

  .trow {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
  }

  .tbadge {
    flex: none;
    display: inline-block;
    min-width: 1.5rem;
    padding: 0 0.28rem;
    text-align: center;
    font-size: 0.62rem;
    letter-spacing: 0.04em;
    color: #fff;
    line-height: 1.5;
  }

  .tbadge.alert {
    background: var(--down);
    font-weight: bold;
  }

  .tname {
    font-size: 0.72rem;
    letter-spacing: 0.04em;
    line-height: 1.3;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .tmeta {
    margin-top: 0.26rem;
    padding-top: 0.26rem;
    border-top: 1px solid var(--line-soft);
    font-size: 0.6rem;
    letter-spacing: 0.05em;
    color: var(--dim);
    overflow-wrap: anywhere;
  }

  .tnext {
    margin-top: 0.2rem;
    font-size: 0.62rem;
    color: var(--text);
  }

  .test {
    margin-top: 0.24rem;
    font-size: 0.58rem;
    letter-spacing: 0.04em;
    color: var(--accent);
  }

  .thint {
    margin-top: 0.22rem;
    font-size: 0.58rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dim);
  }
</style>
