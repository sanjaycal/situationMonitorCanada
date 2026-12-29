<script>
  import { featureDisplayName, featureSubtitle } from '../census.js'

  let { hover = null, insetLeft = 0, insetRight = 0 } = $props()

  let el = $state(null)
  let pos = $state({ left: -9999, top: -9999 })
  let placed = $state(false)

  const feature = $derived(hover?.feature ?? null)
  const title = $derived(feature ? featureDisplayName(feature, hover?.level) : '')
  const sub = $derived(feature ? featureSubtitle(feature, hover?.level) : '')

  $effect(() => {
    const px = hover?.x
    const py = hover?.y
    const f = feature
    const il = insetLeft
    const ir = insetRight
    if (!el || !f || px == null || py == null) return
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
  class="ttip ctip"
  bind:this={el}
  style="left:{pos.left}px; top:{pos.top}px; visibility:{placed ? 'visible' : 'hidden'}"
  role="tooltip"
  data-kind="census"
>
  {#if feature}
    <div class="trow">
      <span class="cbadge" aria-hidden="true"></span>
      <span class="tname">{title}</span>
    </div>
    <div class="tmeta">
      {sub}{#if feature.uid != null} · UID {feature.uid}{/if}
    </div>
    <div class="thint">click to select boundary</div>
  {/if}
</div>

<style>
  .ttip {
    position: fixed;
    z-index: 26;
    width: max-content;
    max-width: 300px;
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

  .cbadge {
    flex: none;
    width: 0.55rem;
    height: 0.55rem;
    background: rgb(55, 65, 120);
    border: 1px solid rgba(27, 33, 29, 0.55);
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

  .thint {
    margin-top: 0.22rem;
    font-size: 0.58rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dim);
  }
</style>
