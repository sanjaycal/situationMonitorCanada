#!/usr/bin/env node
// Reference implementation of the Environment Canada weather-alert pipeline,
// and seeder for backend/data/weather/ (alerts.json, fill.bin, borders.bin).
//
//   node scripts/weather_reference.mjs            # fetch live, process, write cache
//   node scripts/weather_reference.mjs --raw FILE # process a saved GeoJSON instead
//
// The Blood backend implements the same pipeline at runtime for refreshes.
// This file is the source of truth for: the LCC projection constants, the
// closed-ring Douglas-Peucker simplification (tolerance 150 m), the ear-clipping
// triangulator, alert colours, sort order and cache file formats.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const OUT_DIR = path.join(ROOT, 'data', 'weather')

export const API_URL = 'https://api.weather.gc.ca/collections/weather-alerts/items?f=json&limit=1000'
export const SOURCE = 'Environment and Climate Change Canada — weather.gc.ca'
export const SOURCE_URL = 'https://weather.gc.ca/'
export const SIMPLIFY_TOLERANCE = 150.0 // metres in map space

// Elections Canada 2025 LCC projection + the shared map-space origin.
const A = 6378137.0
const F = 1 / 298.257222101
const E2 = 2 * F - F * F
const E = Math.sqrt(E2)
const LAT0 = (63.390675 * Math.PI) / 180
const LON0 = (-91.86666666666666 * Math.PI) / 180
const LAT1 = (49.0 * Math.PI) / 180
const LAT2 = (77.0 * Math.PI) / 180
const FE = 6200000.0
const FN = 3000000.0
const ORIGIN_X = 6338679
const ORIGIN_Y = 3370939

const mFn = (phi) => Math.cos(phi) / Math.sqrt(1 - E2 * Math.sin(phi) ** 2)
const tFn = (phi) => {
  const s = Math.sin(phi)
  return Math.tan(Math.PI / 4 - phi / 2) / ((1 - E * s) / (1 + E * s)) ** (E / 2)
}
const M1 = mFn(LAT1)
const M2 = mFn(LAT2)
const T0 = tFn(LAT0)
const T1 = tFn(LAT1)
const T2 = tFn(LAT2)
const N = (Math.log(M1) - Math.log(M2)) / (Math.log(T1) - Math.log(T2))
const F_CONST = M1 / (N * T1 ** N)
const RHO0 = A * F_CONST * T0 ** N

/** lon/lat degrees -> origin-relative LCC map space [x, y]. */
export function project(lon, lat) {
  const phi = (lat * Math.PI) / 180
  const lam = (lon * Math.PI) / 180
  const rho = A * F_CONST * tFn(phi) ** N
  const theta = N * (lam - LON0)
  const x = FE + rho * Math.sin(theta)
  const y = FN + RHO0 - rho * Math.cos(theta)
  return [x - ORIGIN_X, y - ORIGIN_Y]
}

export const ALERT_STYLE = {
  warning: { fill: '#d64a2b', border: '#9f2d16' },
  watch: { fill: '#e0a020', border: '#a06a08' },
  advisory: { fill: '#3a7cc4', border: '#255c9c' },
  statement: { fill: '#788796', border: '#4f5d6b' },
}
export const SEVERITY = { warning: 0, watch: 1, advisory: 2, statement: 3 }
const FILL_ALPHA = 96

export function styleFor(type) {
  return ALERT_STYLE[type] ?? ALERT_STYLE.statement
}
export function severityFor(type) {
  return SEVERITY[type] ?? 4
}
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const round2 = (v) => Math.round(v * 100) / 100

// ------------------------------------------------------------ simplification

function perpDistSq(p, a, b) {
  let dx = b[0] - a[0]
  let dy = b[1] - a[1]
  let px = p[0] - a[0]
  let py = p[1] - a[1]
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return px * px + py * py
  let t = (px * dx + py * dy) / lenSq
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const cx = px - t * dx
  const cy = py - t * dy
  return cx * cx + cy * cy
}

/**
 * Douglas-Peucker on a closed ring of [x,y] points (no repeated closing point).
 * The ring is treated as a chain that starts and ends at points[0].
 */
export function simplifyClosed(points, tolerance) {
  const n = points.length
  if (n <= 3) return points.slice()
  const tolSq = tolerance * tolerance
  const closed = points.concat([points[0]])
  const keep = new Uint8Array(closed.length)
  keep[0] = 1
  keep[closed.length - 1] = 1
  const stack = [[0, closed.length - 1]]
  while (stack.length) {
    const [first, last] = stack.pop()
    let maxDist = -1
    let index = -1
    for (let i = first + 1; i < last; i++) {
      const d = perpDistSq(closed[i], closed[first], closed[last])
      if (d > maxDist) {
        maxDist = d
        index = i
      }
    }
    if (index >= 0 && maxDist > tolSq) {
      keep[index] = 1
      stack.push([first, index], [index, last])
    }
  }
  const out = []
  for (let i = 0; i < closed.length - 1; i++) if (keep[i]) out.push(closed[i])
  return out
}

// ------------------------------------------------------------ ear clipping

function cross(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}
function signedArea(pts) {
  const n = pts.length
  let area = 0
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    area += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1]
  }
  return area / 2
}
function pointInTriangle(p, a, b, c) {
  return cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9
}

/**
 * Ear-clip a simple polygon ring. Returns an array of triangles [a,b,c].
 * Winding is normalised to CCW; when no clean ear exists the most convex
 * vertex is clipped anyway so the loop always terminates.
 */
export function earClip(ring) {
  let pts = ring.map((p) => [p[0], p[1]])
  if (signedArea(pts) < 0) pts.reverse()
  const idx = pts.map((_, i) => i)
  const tris = []
  let guard = idx.length * idx.length + 1000
  while (idx.length > 3 && guard > 0) {
    guard -= 1
    const n = idx.length
    let clipped = false
    for (let i = 0; i < n; i++) {
      const ip = idx[(i + n - 1) % n]
      const ic = idx[i]
      const inx = idx[(i + 1) % n]
      const a = pts[ip]
      const b = pts[ic]
      const c = pts[inx]
      if (cross(a, b, c) <= 1e-9) continue
      let ear = true
      for (let k = 0; k < n; k++) {
        const iv = idx[k]
        if (iv === ip || iv === ic || iv === inx) continue
        if (pointInTriangle(pts[iv], a, b, c)) {
          ear = false
          break
        }
      }
      if (ear) {
        tris.push([a, b, c])
        idx.splice(i, 1)
        clipped = true
        break
      }
    }
    if (!clipped) {
      // Degenerate / self-touching ring: clip the most convex vertex anyway.
      let best = 0
      let bestCross = -Infinity
      for (let i = 0; i < n; i++) {
        const a = pts[idx[(i + n - 1) % n]]
        const b = pts[idx[i]]
        const c = pts[idx[(i + 1) % n]]
        const cr = cross(a, b, c)
        if (cr > bestCross) {
          bestCross = cr
          best = i
        }
      }
      const a = pts[idx[(best + n - 1) % n]]
      const b = pts[idx[best]]
      const c = pts[idx[(best + 1) % n]]
      if (bestCross > 1e-9) tris.push([a, b, c])
      idx.splice(best, 1)
    }
  }
  if (idx.length === 3) {
    const a = pts[idx[0]]
    const b = pts[idx[1]]
    const c = pts[idx[2]]
    if (cross(a, b, c) > 1e-9) tris.push([a, b, c])
  }
  return tris
}

/** Triangulate one polygon (rings[0] = outer, rest holes). */
export function triangulatePolygon(rings) {
  let outer = rings[0].map((p) => [p[0], p[1]])
  if (signedArea(outer) < 0) outer.reverse()
  if (rings.length === 1) return earClip(outer)

  // Bridge each hole into the outer ring (simple ray-cast bridge). Holes are
  // not present in today's alert feed, but keep the reference complete.
  const holes = rings
    .slice(1)
    .filter((h) => h.length >= 3)
    .map((h) => {
      const pts = h.map((p) => [p[0], p[1]])
      if (signedArea(pts) > 0) pts.reverse()
      return pts
    })
    .sort((a, b) => Math.min(...a.map((p) => p[0])) - Math.min(...b.map((p) => p[0])))
  for (const hole of holes) {
    let hi = 0
    for (let i = 1; i < hole.length; i++) {
      if (hole[i][0] < hole[hi][0] || (hole[i][0] === hole[hi][0] && hole[i][1] < hole[hi][1])) hi = i
    }
    const h = hole[hi]
    // Cast +x ray, find nearest crossing outer edge; bridge to the edge's
    // endpoint with the larger x.
    let bestX = Infinity
    let bridge = 0
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i]
      const b = outer[(i + 1) % outer.length]
      if ((a[1] > h[1]) === (b[1] > h[1])) continue
      const x = a[0] + ((h[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1])
      if (x >= h[0] - 1e-9 && x < bestX) {
        bestX = x
        bridge = a[0] > b[0] ? i : (i + 1) % outer.length
      }
    }
    const rotated = hole.slice(hi).concat(hole.slice(0, hi))
    outer = outer
      .slice(0, bridge + 1)
      .concat(rotated, [[h[0], h[1]], [outer[bridge][0], outer[bridge][1]]], outer.slice(bridge + 1))
  }
  return earClip(outer)
}

// ------------------------------------------------------------ binary output

class Geom {
  constructor(kind) {
    this.kind = kind
    this.count = 0
    this.parts = []
    this.buf = Buffer.allocUnsafe(12 * 16384)
    this.off = 0
  }
  vertex(x, y, r, g, b, a) {
    if (this.off + 12 > this.buf.length) {
      this.parts.push(this.buf.subarray(0, this.off))
      this.buf = Buffer.allocUnsafe(12 * 16384)
      this.off = 0
    }
    this.buf.writeFloatLE(x, this.off)
    this.buf.writeFloatLE(y, this.off + 4)
    this.buf[this.off + 8] = r
    this.buf[this.off + 9] = g
    this.buf[this.off + 10] = b
    this.buf[this.off + 11] = a
    this.off += 12
    this.count += 1
  }
  finish() {
    const header = Buffer.alloc(16)
    header.write('SMCG', 0, 'ascii')
    header[4] = 1
    header[5] = this.kind
    header.writeUInt32LE(this.count, 8)
    const chunks = [header]
    for (const p of this.parts) chunks.push(p)
    if (this.off > 0) chunks.push(this.buf.subarray(0, this.off))
    return Buffer.concat(chunks)
  }
}

// ------------------------------------------------------------ pipeline

export function processAlerts(raw, now = new Date()) {
  const fill = new Geom(5)
  const borders = new Geom(6)
  const alerts = []
  const counts = { warning: 0, watch: 0, advisory: 0, statement: 0 }
  const provinces = {}
  const nowMs = now.getTime()
  let expiresSoonest = null

  for (const feature of raw.features ?? []) {
    const p = feature.properties ?? {}
    if (p.status_en === 'ended') continue
    if (p.expiration_datetime) {
      const exp = Date.parse(p.expiration_datetime)
      if (!Number.isNaN(exp) && exp <= nowMs) continue
    }
    const g = feature.geometry
    if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) continue

    const type = ALERT_STYLE[p.alert_type] ? p.alert_type : 'statement'
    const style = styleFor(p.alert_type)
    const fillRgb = hexToRgb(style.fill)
    const borderRgb = hexToRgb(style.border)

    const polygons = g.type === 'Polygon' ? [g.coordinates] : g.coordinates
    const alertRings = []
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity

    for (const poly of polygons) {
      if (!Array.isArray(poly) || poly.length === 0) continue
      const ringList = []
      for (const rawRing of poly) {
        if (!Array.isArray(rawRing) || rawRing.length < 3) continue
        // Project + drop consecutive duplicates.
        let pts = []
        for (const c of rawRing) {
          if (!Array.isArray(c) || c.length < 2) continue
          const q = project(c[0], c[1])
          if (!Number.isFinite(q[0]) || !Number.isFinite(q[1])) continue
          const last = pts[pts.length - 1]
          if (last && last[0] === q[0] && last[1] === q[1]) continue
          pts.push(q)
        }
        if (pts.length > 1) {
          const first = pts[0]
          const last = pts[pts.length - 1]
          if (first[0] === last[0] && first[1] === last[1]) pts.pop()
        }
        if (pts.length < 3) continue
        pts = simplifyClosed(pts, SIMPLIFY_TOLERANCE)
        if (pts.length < 3) continue
        ringList.push(pts)
        for (const q of pts) {
          if (q[0] < x0) x0 = q[0]
          if (q[1] < y0) y0 = q[1]
          if (q[0] > x1) x1 = q[0]
          if (q[1] > y1) y1 = q[1]
        }
      }
      if (!ringList.length) continue
      // Fill triangles (ear clipping).
      for (const tri of triangulatePolygon(ringList)) {
        for (const q of tri) fill.vertex(q[0], q[1], fillRgb[0], fillRgb[1], fillRgb[2], FILL_ALPHA)
      }
      for (const ring of ringList) {
        alertRings.push(ring.map((q) => [round2(q[0]), round2(q[1])]))
        // Border segments (closed ring).
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i]
          const b = ring[(i + 1) % ring.length]
          borders.vertex(a[0], a[1], borderRgb[0], borderRgb[1], borderRgb[2], 255)
          borders.vertex(b[0], b[1], borderRgb[0], borderRgb[1], borderRgb[2], 255)
        }
      }
    }
    if (!alertRings.length) continue

    counts[type] += 1
    if (p.province) provinces[p.province] = (provinces[p.province] ?? 0) + 1
    if (p.expiration_datetime && (expiresSoonest === null || p.expiration_datetime < expiresSoonest)) {
      expiresSoonest = p.expiration_datetime
    }

    alerts.push({
      id: String(feature.id ?? p.feature_id ?? `${p.alert_code}-${p.feature_name_en}`),
      code: p.alert_code ?? '',
      type: p.alert_type ?? 'statement',
      name_en: p.alert_name_en ?? '',
      short_en: p.alert_short_name_en ?? '',
      name_fr: p.alert_name_fr ?? '',
      short_fr: p.alert_short_name_fr ?? '',
      region: p.feature_name_en ?? '',
      province: p.province ?? '',
      status: p.status_en ?? '',
      issued: p.publication_datetime ?? '',
      expires: p.expiration_datetime ?? '',
      text_en: p.alert_text_en ?? '',
      text_fr: p.alert_text_fr ?? '',
      bbox: [round2(x0), round2(y0), round2(x1), round2(y1)],
      center: [round2((x0 + x1) / 2), round2((y0 + y1) / 2)],
      rings: alertRings,
      color: style.fill,
    })
  }

  alerts.sort(
    (a, b) =>
      severityFor(a.type) - severityFor(b.type) ||
      a.province.localeCompare(b.province) ||
      a.region.localeCompare(b.region) ||
      a.id.localeCompare(b.id)
  )

  const fetchedAt = now.toISOString()
  const doc = {
    source: SOURCE,
    source_url: SOURCE_URL,
    api_url: API_URL,
    fetched_at: fetchedAt,
    fetched_at_epoch: Math.floor(nowMs / 1000),
    expires_soonest: expiresSoonest,
    total: alerts.length,
    counts,
    provinces,
    colors: ALERT_STYLE,
    stale: false,
    fill_url: '/api/weather/geometry/fill',
    borders_url: '/api/weather/geometry/borders',
    alerts,
  }
  return { doc, fill: fill.finish(), borders: borders.finish() }
}

// ------------------------------------------------------------ CLI

async function cli() {
  const args = process.argv.slice(2)
  let raw
  const rawIdx = args.indexOf('--raw')
  if (rawIdx >= 0) {
    raw = JSON.parse(fs.readFileSync(args[rawIdx + 1], 'utf8'))
  } else {
    const res = await fetch(API_URL, { headers: { 'User-Agent': 'situation-monitor-canada/0.1' } })
    if (!res.ok) throw new Error(`weather API returned HTTP ${res.status}`)
    raw = await res.json()
  }
  const { doc, fill, borders } = processAlerts(raw)
  fs.mkdirSync(OUT_DIR, { recursive: true })
  fs.writeFileSync(path.join(OUT_DIR, 'alerts.json'), JSON.stringify(doc))
  fs.writeFileSync(path.join(OUT_DIR, 'fill.bin'), fill)
  fs.writeFileSync(path.join(OUT_DIR, 'borders.bin'), borders)
  console.log(
    `weather: ${doc.total} active alerts (${Object.entries(doc.counts).map(([k, v]) => `${v} ${k}`).join(', ')})`
  )
  console.log(`fill.bin ${(fill.length / 1024).toFixed(1)} KB, borders.bin ${(borders.length / 1024).toFixed(1)} KB`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().catch((err) => {
    console.error('weather_reference failed:', err?.message ?? err)
    process.exit(1)
  })
}
