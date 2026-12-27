// Live transit colour/mode helpers shared by the map overlay, panel and tooltip.
export const MODE_COLOURS = {
  bus: '#0b7a3d',
  streetcar: '#c2410c',
  subway: '#1d4ed8',
  rail: '#6d28d9',
  ferry: '#0369a1',
  other: '#374151'
}

export const MODE_LABELS = {
  bus: 'bus',
  streetcar: 'streetcar',
  subway: 'subway',
  rail: 'rail',
  ferry: 'ferry',
  other: 'transit'
}

/** Accept GTFS hex colours that stay readable on the pale base map. */
export function sanitizeColour(value) {
  if (typeof value !== 'string') return null
  const s = value.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return null
  const r = parseInt(s.slice(0, 2), 16)
  const g = parseInt(s.slice(2, 4), 16)
  const b = parseInt(s.slice(4, 6), 16)
  const lum = 0.299 * r + 0.587 * g + 0.114 * b
  if (lum > 180 || lum < 38) return null
  return '#' + s.toLowerCase()
}

export function modeColour(mode) {
  return MODE_COLOURS[String(mode || '').toLowerCase()] || MODE_COLOURS.other
}

export function routeColour(route) {
  return sanitizeColour(route?.colour) || modeColour(route?.mode)
}

export function routeColourFor(route, fallbackMode) {
  return sanitizeColour(route?.colour) || modeColour(route?.mode || fallbackMode)
}

export function modeLabel(mode) {
  return MODE_LABELS[String(mode || '').toLowerCase()] || 'transit'
}

/** Broad filter groups used by the mode chips (ALL is handled separately). */
export const MODE_GROUPS = [
  { key: 'all', label: 'ALL' },
  { key: 'buses', label: 'BUSES' },
  { key: 'trains', label: 'TRAINS' },
  { key: 'ferry', label: 'FERRY' }
]

export function modeGroup(mode) {
  const m = String(mode || '').toLowerCase()
  if (m === 'bus') return 'buses'
  if (m === 'subway' || m === 'rail' || m === 'streetcar') return 'trains'
  if (m === 'ferry') return 'ferry'
  return 'other'
}

export function modeMatchesFilter(mode, filter) {
  return !filter || filter === 'all' || modeGroup(mode) === filter
}

export function isRailish(mode) {
  const m = String(mode || '').toLowerCase()
  return m === 'subway' || m === 'rail' || m === 'streetcar'
}

/** Map-space bounding box of all polylines of a route, or null. */
export function routeBbox(route) {
  if (!route || !Array.isArray(route.polylines)) return null
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  let any = false
  for (const line of route.polylines) {
    if (!Array.isArray(line)) continue
    for (const pt of line) {
      if (!Array.isArray(pt) || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue
      any = true
      if (pt[0] < x0) x0 = pt[0]
      if (pt[0] > x1) x1 = pt[0]
      if (pt[1] < y0) y0 = pt[1]
      if (pt[1] > y1) y1 = pt[1]
    }
  }
  return any ? [x0, y0, x1, y1] : null
}

export function routeVehicleCount(vehicles, routeId) {
  if (!Array.isArray(vehicles) || routeId == null) return 0
  const rid = String(routeId)
  let n = 0
  for (const v of vehicles) if (v && String(v.route_id) === rid) n += 1
  return n
}
