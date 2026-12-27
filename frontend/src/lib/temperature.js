// Temperature colour ramp helpers (Addendum 6).
//
// The backend sends the fixed ramp in `doc.scale` ({ min, max, stops }) and
// the grid buffer is already coloured with it. Everything the frontend draws
// from the ramp — legend gradient, stat swatches, station rows and the
// tooltip swatch — is built from those exact stops so it can never drift:
// black → purple → blue → green → yellow → red → white over -60 … +50 °C.

export const DEFAULT_TEMP_SCALE = {
  min: -60,
  max: 50,
  stops: [
    { t: -60, color: '#000000' },
    { t: -45, color: '#4a1a8a' },
    { t: -30, color: '#7a3fd0' },
    { t: -15, color: '#2f6fd0' },
    { t: 0, color: '#2fa14a' },
    { t: 15, color: '#f0d020' },
    { t: 30, color: '#dc2a1e' },
    { t: 40, color: '#e0301f' },
    { t: 50, color: '#ffffff' }
  ]
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')
  return '#' + c(r) + c(g) + c(b)
}

/** Normalise doc.scale into { min, max, stops: [{ t, color, rgb }] } sorted by t. */
export function normalizeTempScale(scale) {
  const rawStops = Array.isArray(scale?.stops) ? scale.stops : DEFAULT_TEMP_SCALE.stops
  let stops = rawStops
    .map((s) => {
      const t = Number(s?.t)
      const rgb = hexToRgb(s?.color)
      if (!Number.isFinite(t) || !rgb) return null
      return { t, color: '#' + rgbToHex(rgb[0], rgb[1], rgb[2]).slice(1), rgb }
    })
    .filter(Boolean)
    .sort((a, b) => a.t - b.t)
  if (stops.length < 2) {
    stops = DEFAULT_TEMP_SCALE.stops.map((s) => ({ t: s.t, color: s.color, rgb: hexToRgb(s.color) }))
  }
  const minRaw = Number(scale?.min)
  const maxRaw = Number(scale?.max)
  const min = Number.isFinite(minRaw) ? minRaw : stops[0].t
  const max = Number.isFinite(maxRaw) ? maxRaw : stops[stops.length - 1].t
  return { min, max: Math.max(max, min), stops }
}

/** Ramp colour (hex) at a temperature: linear RGB between stops, clamped to
 *  [scale.min, scale.max] (so ≤ min → first stop, ≥ max → last stop). */
export function tempColorHex(temp, scale) {
  const norm = scale && Array.isArray(scale.stops) ? scale : normalizeTempScale(scale)
  const n = Number(temp)
  if (!Number.isFinite(n)) return '#7d8a84'
  const t = Math.max(norm.min, Math.min(norm.max, n))
  const stops = norm.stops
  if (t <= stops[0].t) return stops[0].color
  if (t >= stops[stops.length - 1].t) return stops[stops.length - 1].color
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1]
    const b = stops[i]
    if (t <= b.t) {
      if (b.t === a.t) return b.color
      const f = (t - a.t) / (b.t - a.t)
      return rgbToHex(
        a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f,
        a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f,
        a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f
      )
    }
  }
  return stops[stops.length - 1].color
}

/** CSS linear-gradient stops (%) for the legend bar, clamped to the scale. */
export function tempGradientStops(scale) {
  const norm = scale && Array.isArray(scale.stops) ? scale : normalizeTempScale(scale)
  const span = Math.max(norm.max - norm.min, 1e-9)
  const out = []
  const push = (t, color) => {
    const pct = Math.max(0, Math.min(100, ((t - norm.min) / span) * 100))
    const last = out[out.length - 1]
    if (last && Math.abs(last.pct - pct) < 1e-6) return
    out.push({ pct, color })
  }
  push(norm.min, tempColorHex(norm.min, norm))
  for (const s of norm.stops) {
    if (s.t > norm.min + 1e-9 && s.t < norm.max - 1e-9) push(s.t, s.color)
  }
  push(norm.max, tempColorHex(norm.max, norm))
  return out
}

export function tempGradientCss(scale) {
  return `linear-gradient(to right, ${tempGradientStops(scale)
    .map((s) => `${s.color} ${s.pct.toFixed(2)}%`)
    .join(', ')})`
}

/** Tick values from scale.min to scale.max every `step` degrees. */
export function tempTicks(scale, step = 10) {
  const norm = scale && Array.isArray(scale.stops) ? scale : normalizeTempScale(scale)
  const out = []
  const start = Math.ceil(norm.min / step - 1e-9) * step
  for (let t = start; t <= norm.max + 1e-9; t += step) out.push(Math.round(t))
  return out
}

/** "-3.6 °C" (1 dp). */
export function formatTemp(value, unit = '°C') {
  const n = Number(value)
  return Number.isFinite(n) ? `${n.toFixed(1)} ${unit}` : '—'
}
