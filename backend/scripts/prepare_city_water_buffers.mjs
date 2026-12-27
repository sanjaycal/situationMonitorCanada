#!/usr/bin/env node
// Build pre-triangulated city hydrography SMCG buffers from the delta-encoded
// city_water GeoJSON-style JSONs:
//   <city>.fill.bin    SMCG kind 13 triangles, map background #f4f3ee opaque
//   <city>.shore.bin   SMCG kind 14 line-pair vertices, LAND_BORDER #6f7c76
//   <city>.rivers.bin  SMCG kind 15 line-pair vertices, RIVER_LINE #4a90d9 a235
// Uses the vendored earcut + SMCG Geom helpers from scripts/land_fill.mjs.
// Updates data/derived/city_water/index.json with buffer metadata without
// changing existing fields. Run compress_assets.mjs afterwards for .br/.gz.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { Geom, signedAreaOpen, reverseRing } from './land_fill.mjs'
import earcut from './vendor/earcut.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKEND = path.resolve(HERE, '..')
const DIR = path.join(BACKEND, 'data', 'derived', 'city_water')
const INDEX = path.join(DIR, 'index.json')

const FILL_RGB = [244, 243, 238] // #f4f3ee map background
const SHORE_RGB = [111, 124, 118] // #6f7c76 LAND_BORDER
const RIVER_RGB = [74, 144, 217] // #4a90d9 RIVER_LINE
const SHORE_ALPHA = 255
const RIVER_ALPHA = 235
const LAND_RGB = [232, 228, 216] // #e8e4d8 land fill
const FILL_KIND = 13
const SHORE_KIND = 14
const RIVER_KIND = 15
const LAND_KIND = 16
const TARGET_FILL_BR = 350 * 1024

function decodeRing(enc) {
  const pts = []
  let x = 0
  let y = 0
  for (let i = 0; i + 1 < enc.length; i += 2) {
    x += enc[i]
    y += enc[i + 1]
    pts.push(x * 0.1, y * 0.1)
  }
  // strip closing duplicate if present
  const n = pts.length / 2
  if (n >= 2 && pts[0] === pts[2 * n - 2] && pts[1] === pts[2 * n - 1]) pts.length -= 2
  return pts
}

function brSize(buf) {
  const b = zlib.brotliCompressSync(buf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  })
  return b.length
}
function gzSize(buf) {
  return zlib.gzipSync(buf, { level: 9 }).length
}

function decodeCity(doc) {
  const polys = []
  for (const w of doc.water || []) {
    const outer = decodeRing(w.outer || [])
    if (outer.length < 6) continue
    const holes = []
    for (const h of w.holes || []) {
      const ring = decodeRing(h)
      if (ring.length >= 6) holes.push(ring)
    }
    polys.push({ outer, holes, area: Math.abs(signedAreaOpen(outer)) })
  }
  const rivers = []
  for (const r of doc.rivers || []) {
    const pts = decodeRing(r)
    if (pts.length >= 4) rivers.push(pts)
  }
  return { polys, rivers }
}

function buildFill(polys, minArea) {
  const g = new Geom(FILL_KIND)
  let triangles = 0
  let included = 0
  let holesIncluded = 0
  for (const poly of polys) {
    if (poly.area < minArea) continue
    const flat = []
    const holes = []
    let off = 0
    let ok = true
    const rings = [poly.outer, ...poly.holes]
    for (let k = 0; k < rings.length; k++) {
      let ring = rings[k].slice()
      if (ring.length < 6) {
        if (k === 0) { ok = false; break }
        continue
      }
      const ccw = signedAreaOpen(ring) > 0
      if (k === 0 ? !ccw : ccw) ring = reverseRing(ring)
      if (k > 0) holes.push(off >> 1)
      for (let m = 0; m < ring.length; m++) flat.push(ring[m])
      off += ring.length
    }
    if (!ok || flat.length < 6) continue
    const t = earcut(flat, holes, 2)
    if (!t.length) continue
    for (let i = 0; i < t.length; i++) {
      const vi = t[i] * 2
      g.vertex(flat[vi], flat[vi + 1], FILL_RGB[0], FILL_RGB[1], FILL_RGB[2], 255)
    }
    triangles += t.length / 3
    included += 1
    holesIncluded += poly.holes.length
  }
  return { buf: g.finish(), vertices: g.count, triangles, included, holesIncluded }
}

function buildShore(polys) {
  const g = new Geom(SHORE_KIND)
  let segments = 0
  let rings = 0
  for (const poly of polys) {
    for (const ring of [poly.outer, ...poly.holes]) {
      const n = ring.length / 2
      if (n < 2) continue
      rings += 1
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n
        const x0 = ring[2 * i], y0 = ring[2 * i + 1]
        const x1 = ring[2 * j], y1 = ring[2 * j + 1]
        if (x0 === x1 && y0 === y1) continue
        g.vertex(x0, y0, SHORE_RGB[0], SHORE_RGB[1], SHORE_RGB[2], SHORE_ALPHA)
        g.vertex(x1, y1, SHORE_RGB[0], SHORE_RGB[1], SHORE_RGB[2], SHORE_ALPHA)
        segments += 1
      }
    }
  }
  return { buf: g.finish(), vertices: g.count, segments, rings }
}

function buildRivers(rivers) {
  const g = new Geom(RIVER_KIND)
  let segments = 0
  for (const pts of rivers) {
    const n = pts.length / 2
    for (let i = 0; i + 1 < n; i++) {
      const x0 = pts[2 * i], y0 = pts[2 * i + 1]
      const x1 = pts[2 * i + 2], y1 = pts[2 * i + 3]
      if (x0 === x1 && y0 === y1) continue
      g.vertex(x0, y0, RIVER_RGB[0], RIVER_RGB[1], RIVER_RGB[2], RIVER_ALPHA)
      g.vertex(x1, y1, RIVER_RGB[0], RIVER_RGB[1], RIVER_RGB[2], RIVER_ALPHA)
      segments += 1
    }
  }
  return { buf: g.finish(), vertices: g.count, segments, lines: rivers.length }
}

function ringBBox(ring) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i], y = ring[i + 1]
    if (x < minx) minx = x
    if (x > maxx) maxx = x
    if (y < miny) miny = y
    if (y > maxy) maxy = y
  }
  return [minx, miny, maxx, maxy]
}

function bboxContains(outer, inner) {
  return inner[0] >= outer[0] - 1e-6 && inner[1] >= outer[1] - 1e-6 &&
    inner[2] <= outer[2] + 1e-6 && inner[3] <= outer[3] + 1e-6
}

function pointInRing(x, y, ring) {
  let inside = false
  const n = ring.length / 2
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[2 * i], yi = ring[2 * i + 1]
    const xj = ring[2 * j], yj = ring[2 * j + 1]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

// True when every vertex of `inner` lies inside `outer` (caller bbox-filters).
function ringContainsRing(outer, inner) {
  const step = inner.length > 64 ? 2 * Math.ceil(inner.length / 2 / 48) : 2
  for (let i = 0; i < inner.length; i += step) {
    if (!pointInRing(inner[i], inner[i + 1], outer)) return false
  }
  return true
}

// Island land fill: triangulate every water polygon hole ring as land. If a
// nested water polygon outer (pond on an island) or a nested hole ring is
// found, subtract it as a hole from the island triangulation so land never
// permanently covers nested water. Data currently has zero nesting.
function buildLand(polys) {
  const holes = []
  for (const poly of polys) {
    for (const h of poly.holes) {
      if (h.length >= 6) holes.push({ ring: h, bbox: ringBBox(h) })
    }
  }
  const waters = polys.map((p) => ({ ring: p.outer, bbox: ringBBox(p.outer) }))
  const g = new Geom(LAND_KIND)
  let triangles = 0
  let islands = 0
  let nestedHoles = 0
  let nestedWater = 0
  for (let i = 0; i < holes.length; i++) {
    const h = holes[i]
    // Ponds (separate water polygon outers) inside this island are cut out of
    // the land triangulation; the water fill drawn beneath shows through.
    const ponds = []
    for (const w of waters) {
      if (bboxContains(h.bbox, w.bbox) && ringContainsRing(h.ring, w.ring)) {
        ponds.push(w)
        nestedWater += 1
      }
    }
    // Island-in-island rings: if an islet lies inside a pond we cut out, skip it
    // here (the islet is triangulated as its own land polygon and drawn on top
    // of the pond); otherwise keep it as a land hole.
    const nested = []
    for (let j = 0; j < holes.length; j++) {
      if (j === i) continue
      const o = holes[j]
      if (!bboxContains(h.bbox, o.bbox) || !ringContainsRing(h.ring, o.ring)) continue
      nestedHoles += 1
      const inPond = ponds.some((w) => bboxContains(w.bbox, o.bbox) && ringContainsRing(w.ring, o.ring))
      if (!inPond) nested.push(o.ring)
    }
    const flat = []
    const holeIdx = []
    let off = 0
    let outer = h.ring.slice()
    if (signedAreaOpen(outer) < 0) outer = reverseRing(outer)
    for (let m = 0; m < outer.length; m++) flat.push(outer[m])
    off += outer.length
    for (const p of ponds) {
      if (p.ring.length < 6) continue
      let ring = p.ring.slice()
      if (signedAreaOpen(ring) > 0) ring = reverseRing(ring)
      holeIdx.push(off >> 1)
      for (let m = 0; m < ring.length; m++) flat.push(ring[m])
      off += ring.length
    }
    for (const ring0 of nested) {
      if (ring0.length < 6) continue
      let ring = ring0.slice()
      if (signedAreaOpen(ring) > 0) ring = reverseRing(ring)
      holeIdx.push(off >> 1)
      for (let m = 0; m < ring.length; m++) flat.push(ring[m])
      off += ring.length
    }
    const t = earcut(flat, holeIdx, 2)
    if (!t.length) continue
    for (let k = 0; k < t.length; k++) {
      const vi = t[k] * 2
      g.vertex(flat[vi], flat[vi + 1], LAND_RGB[0], LAND_RGB[1], LAND_RGB[2], 255)
    }
    triangles += t.length / 3
    islands += 1
  }
  return { buf: g.finish(), vertices: g.count, triangles, islands, nestedHoles, nestedWater }
}

function chooseFill(doc) {
  const { polys, rivers } = decodeCity(doc)
  let all = buildFill(polys, 0)
  let allBr = brSize(all.buf)
  let minArea = 0
  let fill = all
  if (allBr > TARGET_FILL_BR && polys.length > 1) {
    // Adaptive: omit the smallest water polygons from fill.bin only (index.json
    // original counts/metadata stay intact) until br fill fits the budget.
    const areas = polys.map((p) => p.area).sort((a, b) => a - b)
    let lo = 0
    let hi = areas.length - 1
    let best = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const th = areas[mid]
      const tryFill = buildFill(polys, th)
      const tryBr = brSize(tryFill.buf)
      if (tryBr <= TARGET_FILL_BR) {
        best = { fill: tryFill, br: tryBr, minArea: th }
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    if (!best) {
      // fall back to dropping everything below the largest polygon
      const th = areas[areas.length - 1]
      const tryFill = buildFill(polys, th)
      best = { fill: tryFill, br: brSize(tryFill.buf), minArea: th }
    }
    fill = best.fill
    allBr = best.br
    minArea = best.minArea
  }
  const land = buildLand(polys)
  const shore = buildShore(polys)
  const river = buildRivers(rivers)
  const dropped = polys.filter((p) => p.area < minArea).length
  return { fill, land, shore, river, fillBr: allBr, minArea, dropped, polysTotal: polys.length }
}

function main() {
  if (!fs.existsSync(INDEX)) {
    console.error('prepare_city_water_buffers: missing index.json')
    process.exit(1)
  }
  const doc = JSON.parse(fs.readFileSync(INDEX, 'utf8'))
  const byId = new Map()
  for (const c of doc.cities || []) byId.set(c.id, c)
  const summary = []
  for (const city of doc.cities || []) {
    const id = city.id
    const src = path.join(DIR, city.file || `${id}.json`)
    const cdoc = JSON.parse(fs.readFileSync(src, 'utf8'))
    const r = chooseFill(cdoc)
    const files = {
      fill: `${id}.fill.bin`,
      land: `${id}.land.bin`,
      shore: `${id}.shore.bin`,
      rivers: `${id}.rivers.bin`,
    }
    for (const [key, buf] of [['fill', r.fill.buf], ['land', r.land.buf], ['shore', r.shore.buf], ['rivers', r.river.buf]]) {
      fs.writeFileSync(path.join(DIR, files[key]), buf)
    }
    const buffers = {
      fill: {
        file: files.fill, kind: FILL_KIND, color: '#f4f3ee', alpha: 255,
        bytes: r.fill.buf.length, br_bytes: r.fillBr, gz_bytes: gzSize(r.fill.buf),
        vertices: r.fill.vertices, triangles: r.fill.triangles,
        water_polygons_included: r.fill.included,
        water_holes_included: r.fill.holesIncluded,
        water_polygons_dropped: r.dropped,
        min_outer_area_m2: r.minArea,
      },
      land: {
        file: files.land, kind: LAND_KIND, color: '#e8e4d8', alpha: 255,
        bytes: r.land.buf.length, br_bytes: brSize(r.land.buf), gz_bytes: gzSize(r.land.buf),
        vertices: r.land.vertices, triangles: r.land.triangles, islands: r.land.islands,
        nested_water_polygons_excluded: r.land.nestedWater,
        nested_hole_rings_excluded: r.land.nestedHoles,
      },
      shore: {
        file: files.shore, kind: SHORE_KIND, color: '#6f7c76', alpha: SHORE_ALPHA,
        bytes: r.shore.buf.length, br_bytes: brSize(r.shore.buf), gz_bytes: gzSize(r.shore.buf),
        vertices: r.shore.vertices, segments: r.shore.segments, rings: r.shore.rings,
      },
      rivers: {
        file: files.rivers, kind: RIVER_KIND, color: '#4a90d9', alpha: RIVER_ALPHA,
        bytes: r.river.buf.length, br_bytes: brSize(r.river.buf), gz_bytes: gzSize(r.river.buf),
        vertices: r.river.vertices, segments: r.river.segments, lines: r.river.lines,
      },
    }
    city.buffers = buffers
    summary.push({ id, ...buffers })
  }
  const fillOmissions = {}
  for (const s of summary) {
    if (s.fill.water_polygons_dropped > 0) {
      fillOmissions[s.id] = {
        water_polygons_dropped: s.fill.water_polygons_dropped,
        water_polygons_total: s.fill.water_polygons_included + s.fill.water_polygons_dropped,
        min_outer_area_m2: s.fill.min_outer_area_m2,
      }
    }
  }
  doc.buffers = {
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    format: 'SMCG',
    version: 1,
    kinds: { fill: FILL_KIND, shore: SHORE_KIND, rivers: RIVER_KIND, land: LAND_KIND },
    fill_color: '#f4f3ee',
    fill_alpha: 255,
    land_color: '#e8e4d8',
    land_alpha: 255,
    shore_color: '#6f7c76',
    shore_alpha: SHORE_ALPHA,
    river_color: '#4a90d9',
    river_alpha: RIVER_ALPHA,
    target_fill_br_bytes: TARGET_FILL_BR,
    draw_order: ['fill', 'land', 'shore', 'rivers'],
    fill_only_omissions: fillOmissions,
    omission_note: 'Only fill.bin may omit the smallest water polygons to keep its .br <= target; land.bin, shore.bin and rivers.bin always include all water polygons, rings and lines. Original official counts remain in each city counts metadata.',
    note: 'fill triangles use earcut with holes (small water polygons may be omitted from fill triangles only to keep fill .br <= target; see fill_only_omissions); land triangles use earcut over every water polygon hole (island = land, land fill #e8e4d8 opaque; nested water polygon outers/nested hole rings, if any, are excluded as holes); shore/rivers are consecutive vertex-pair SMCG line buffers built from all polygons/rings/lines (never filtered by the fill budget).',
  }
  const tmp = `${INDEX}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 1))
  fs.renameSync(tmp, INDEX)
  for (const s of summary) {
    console.log(
      `${s.id.padEnd(9)} fill raw=${s.fill.bytes}B br=${s.fill.br_bytes}B gz=${s.fill.gz_bytes}B tris=${s.fill.triangles} verts=${s.fill.vertices} poly=${s.fill.water_polygons_included}/${s.fill.water_polygons_included + s.fill.water_polygons_dropped} dropped=${s.fill.water_polygons_dropped}` +
      ` | land raw=${s.land.bytes}B br=${s.land.br_bytes}B gz=${s.land.gz_bytes}B tris=${s.land.triangles} verts=${s.land.vertices} islands=${s.land.islands} nested=${s.land.nested_water_polygons_excluded}/${s.land.nested_hole_rings_excluded}` +
      ` | shore raw=${s.shore.bytes}B br=${s.shore.br_bytes}B rings=${s.shore.rings} segs=${s.shore.segments} | rivers raw=${s.rivers.bytes}B br=${s.rivers.br_bytes}B segs=${s.rivers.segments}`
    )
  }
}

main()
