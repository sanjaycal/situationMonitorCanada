#!/usr/bin/env node
// Triangulate the projected Canada land polygons prepared by prepare_land.py
// (earcut, handling holes) into an SMCG kind 7 land fill buffer: land_fill.bin
// (lakes cut out) or land_fill_solid.bin (lakes as land).
//
//   node scripts/land_fill.mjs <land_geometry.json> <out.bin>
//
// Input JSON: { "polygons": [ [ [x,y,x,y,...], ...holes ], ... ] } in map space.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import earcut from './vendor/earcut.mjs'

const LAND_FILL = [232, 228, 216] // #e8e4d8

export function signedAreaOpen(pts) {
  const n = pts.length / 2
  let a = 0
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    a += pts[2 * i] * pts[2 * j + 1] - pts[2 * j] * pts[2 * i + 1]
  }
  return a / 2
}
export function reverseRing(ring) {
  const n = ring.length / 2
  const out = new Array(ring.length)
  for (let i = 0; i < n; i++) {
    const j = n - 1 - i
    out[2 * i] = ring[2 * j]
    out[2 * i + 1] = ring[2 * j + 1]
  }
  return out
}

export class Geom {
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const [, , inPath, outPath] = process.argv
if (!inPath || !outPath) {
  console.error('usage: node scripts/land_fill.mjs <land_geometry.json> <land_fill.bin>')
  process.exit(1)
}
const doc = JSON.parse(fs.readFileSync(inPath, 'utf8'))
const geom = new Geom(7)
let polys = 0
let skipped = 0
let tris = 0
for (const poly of doc.polygons) {
  const flat = []
  const holes = []
  let off = 0
  let ok = true
  for (let k = 0; k < poly.length; k++) {
    let ring = poly[k]
    if (ring.length < 6) {
      if (k === 0) { ok = false; break }
      continue
    }
    let pts = ring.slice()
    // strip closing duplicate if present
    const n = pts.length / 2
    if (pts[0] === pts[2 * n - 2] && pts[1] === pts[2 * n - 1]) pts = pts.slice(0, pts.length - 2)
    if (pts.length < 6) { if (k === 0) { ok = false; break } continue }
    const ccw = signedAreaOpen(pts) > 0
    if (k === 0 ? !ccw : ccw) pts = reverseRing(pts)
    if (k > 0) holes.push(off >> 1)
    for (let m = 0; m < pts.length; m++) flat.push(pts[m])
    off += pts.length
  }
  if (!ok || flat.length < 6) { skipped += 1; continue }
  const t = earcut(flat, holes, 2)
  if (!t.length) { skipped += 1; continue }
  for (let i = 0; i < t.length; i++) {
    const vi = t[i] * 2
    geom.vertex(flat[vi], flat[vi + 1], LAND_FILL[0], LAND_FILL[1], LAND_FILL[2], 255)
  }
  polys += 1
  tris += t.length / 3
}
const buf = geom.finish()
fs.writeFileSync(outPath, buf)
console.log(`land_fill.bin ${(buf.length / 1024).toFixed(1)} KB (${geom.count} verts, ${tris} triangles, ${polys} polygons, ${skipped} skipped)`)
}
