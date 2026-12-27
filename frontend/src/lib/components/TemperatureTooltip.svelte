<script>
  import { formatUtcClock } from '../format.js'
  import { formatTemp, normalizeTempScale, tempColorHex } from '../temperature.js'

  let { station, scale, x, y, insetLeft = 0, insetRight = 0 } = $props()

  let el = $state(null)
  let pos = $state({ left: -9999, top: -9999 })
  let placed = $state(false)

  const norm = $derived(normalizeTempScale(scale))
  const swatch = $derived(station ? tempColorHex(station.temp, norm) : '#7d8a84')
  const name = $derived(String(station?.name || station?.id || '').toUpperCase())
  // Older cached docs lack `source` — default to the federal MSC network.
  const source = $derived(String(station?.source ?? '').trim().toUpperCase() || 'MSC')

  // Place the tooltip near the cursor, flipping/clamping so it stays inside
  // the visible strip between the open panels (and the viewport).
  $effect(() => {
    const px = x
    const py = y
    const s = station
    const il = insetLeft
    const ir = insetRight
    if (!el || !s) return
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
  class="temp-tip"
  bind:this={el}
  style="left:{pos.left}px; top:{pos.top}px; visibility:{placed ? 'visible' : 'hidden'}"
  role="tooltip"
>
  <div class="tip-name">{name}</div>
  <div class="tip-temp">
    <span class="sw" style="background:{swatch}" aria-hidden="true"></span>
    <span class="tip-val">{formatTemp(station.temp)}</span>
  </div>
  <div class="tip-foot">
    <span>observed {formatUtcClock(station.observed)} UTC</span>
    <span class="tip-meta">
      <span class="tip-id">{station.id}</span>
      <span class={['tip-src', source !== 'MSC' && 'prov']} data-source={source}>{source}</span>
    </span>
  </div>
</div>

<style>
  .temp-tip {
    position: fixed;
    z-index: 25;
    width: max-content;
    max-width: 260px;
    min-width: 140px;
    padding: 0.42rem 0.55rem 0.42rem;
    background: var(--panel);
    border: 1px solid var(--line);
    color: var(--text);
    font-family: inherit;
    font-size: 0.68rem;
    line-height: 1.35;
    pointer-events: none;
  }

  .tip-name {
    font-size: 0.72rem;
    letter-spacing: 0.06em;
    line-height: 1.3;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .tip-temp {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-top: 0.28rem;
    padding-top: 0.28rem;
    border-top: 1px solid var(--line-soft);
  }

  .sw {
    width: 0.62rem;
    height: 0.62rem;
    flex: none;
    display: inline-block;
    border: 1px solid var(--line);
  }

  .tip-val {
    font-size: 1.05rem;
    letter-spacing: 0.04em;
    line-height: 1.15;
    color: var(--text);
    white-space: nowrap;
  }

  .tip-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.15rem 0.45rem;
    margin-top: 0.26rem;
    font-size: 0.58rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dim);
  }

  .tip-meta {
    display: inline-flex;
    align-items: center;
    gap: 0.28rem;
  }

  .tip-id {
    font-size: 0.56rem;
    letter-spacing: 0.08em;
    white-space: nowrap;
  }

  .tip-src {
    display: inline-block;
    padding: 0 0.2rem;
    border: 1px solid var(--line);
    font-size: 0.5rem;
    line-height: 1.45;
    letter-spacing: 0.08em;
    color: var(--dim);
  }

  .tip-src.prov {
    border-color: var(--accent-dim);
    color: var(--accent);
  }
</style>
