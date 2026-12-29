// SMCG geometry buffer parsing, growable tile sinks, and 2D clipping.
//
// SMCG layout (little endian):
//   0..3   'SMCG'
//   4      version = 1
//   5      kind (u8)
//   6..7   reserved = 0 (u16)
//   8..11  vertex count (u32)
//   12..15 reserved = 0 (u32)
//   16..   count * 12-byte vertices: f32 x, f32 y, u8 r, u8 g, u8 b, u8 a
//
// Triangles are consecutive vertex triples; line layers are consecutive
// vertex pairs, each pair being one segment.

import fs from 'node:fs'
import { LINE_MARGIN_M, MIN_SEG_LEN_M, MIN_TRI_AREA_M2 } from './constants.mjs'

export const SMCG_HEADER_BYTES = 16
export const SMCG_VERTEX_BYTES = 12

export const LINE_KINDS = new Set([2, 4, 6, 8, 9, 10, 11, 14, 15, 17])
export const TRIANGLE_KINDS = new Set([1, 3, 5, 7, 12, 13, 16])

export function parseSmcgHeader(buf, name = 'buffer') {
  if (!buf || buf.length < SMCG_HEADER_BYTES) {
    throw new Error(`${name}: truncated (missing SMCG header)`)
  }
  if (buf[0] !== 0x53 || buf[1] !== 0x4d || buf[2] !== 0x43 || buf[3] !== 0x47) {
    throw new Error(`${name}: bad magic (expected SMCG)`)
  }
  const version = buf[4]
  if (version !== 1) throw new Error(`${name}: unsupported SMCG version ${version}`)
  const kind = buf[5]
  const count = buf.readUInt32LE(8)
  const expected = SMCG_HEADER_BYTES + count * SMCG_VERTEX_BYTES
  if (buf.length < expected) {
    throw new Error(`${name}: truncated (header says ${count} vertices, ${buf.length} bytes present)`)
  }
  if (buf.length !== expected) {
    throw new Error(`${name}: unexpected trailing bytes (${buf.length} != ${expected})`)
  }
  return { version, kind, count }
}

export function readSmcgFileHeader(filePath, { expectedKind = null } = {}) {
  const st = fs.statSync(filePath)
  if (st.size < SMCG_HEADER_BYTES) {
    throw new Error(`${filePath}: truncated (missing SMCG header)`)
  }
  const head = Buffer.allocUnsafe(SMCG_HEADER_BYTES)
  const fd = fs.openSync(filePath, 'r')
  try {
    fs.readSync(fd, head, 0, SMCG_HEADER_BYTES, 0)
  } finally {
    fs.closeSync(fd)
  }
  if (head[0] !== 0x53 || head[1] !== 0x4d || head[2] !== 0x43 || head[3] !== 0x47) {
    throw new Error(`${filePath}: bad magic (expected SMCG)`)
  }
  const version = head[4]
  if (version !== 1) throw new Error(`${filePath}: unsupported SMCG version ${version}`)
  const kind = head[5]
  if (expectedKind !== null && kind !== expectedKind) {
    throw new Error(`${filePath}: unexpected SMCG kind ${kind} (expected ${expectedKind})`)
  }
  const count = head.readUInt32LE(8)
  const expectedSize = SMCG_HEADER_BYTES + count * SMCG_VERTEX_BYTES
  if (st.size !== expectedSize) {
    throw new Error(
      `${filePath}: unexpected size ${st.size} (header says ${count} vertices -> ${expectedSize} bytes)`,
    )
  }
  return { kind, count, size: st.size }
}

export class SmcgSource {
  constructor(buf, { name = 'source', path = null } = {}) {
    const info = parseSmcgHeader(buf, name)
    let aligned = buf
    if ((aligned.byteOffset + SMCG_HEADER_BYTES) % 4 !== 0) {
      const copy = Buffer.allocUnsafeSlow(aligned.length)
      aligned.copy(copy)
      aligned = copy
    }
    this.name = name
    this.path = path
    this.buf = aligned
    this.kind = info.kind
    this.count = info.count
    this.floats = new Float32Array(
      aligned.buffer,
      aligned.byteOffset + SMCG_HEADER_BYTES,
      info.count * 3,
    )
  }

  static fromFile(filePath, { expectedKind = null } = {}) {
    const buf = fs.readFileSync(filePath)
    const src = new SmcgSource(buf, { name: filePath, path: filePath })
    if (expectedKind !== null && src.kind !== expectedKind) {
      throw new Error(`${filePath}: unexpected SMCG kind ${src.kind} (expected ${expectedKind})`)
    }
    return src
  }
}

const BLOCK_SIZE = 64 * 1024

/** Growable chunked writer for clipped tile vertices; avoids huge JS arrays. */
export class ByteSink {
  constructor() {
    this.blocks = []
    this.cur = null
    this.off = 0
    this.total = 0
  }

  writeVertex(x, y, r, g, b, a) {
    let cur = this.cur
    let off = this.off
    if (cur === null || off + SMCG_VERTEX_BYTES > cur.length) {
      if (cur !== null && off > 0) this.blocks.push(cur.subarray(0, off))
      cur = Buffer.allocUnsafeSlow(BLOCK_SIZE)
      this.cur = cur
      off = 0
    }
    cur.writeFloatLE(x, off)
    cur.writeFloatLE(y, off + 4)
    cur[off + 8] = r
    cur[off + 9] = g
    cur[off + 10] = b
    cur[off + 11] = a
    this.off = off + SMCG_VERTEX_BYTES
    this.total += SMCG_VERTEX_BYTES
  }

  get vertexCount() {
    return this.total / SMCG_VERTEX_BYTES
  }

  writeToFile(filePath, kind) {
    const header = Buffer.allocUnsafe(SMCG_HEADER_BYTES)
    header.write('SMCG', 0, 'ascii')
    header[4] = 1
    header[5] = kind
    header.writeUInt16LE(0, 6)
    header.writeUInt32LE(this.total / SMCG_VERTEX_BYTES, 8)
    header.writeUInt32LE(0, 12)
    const fd = fs.openSync(filePath, 'w')
    try {
      fs.writeSync(fd, header)
      for (const block of this.blocks) {
        if (block.length > 0) fs.writeSync(fd, block)
      }
      if (this.cur !== null && this.off > 0) fs.writeSync(fd, this.cur, 0, this.off)
    } finally {
      fs.closeSync(fd)
    }
    return SMCG_HEADER_BYTES + this.total
  }
}

function clampColor(v) {
  const n = Math.round(v)
  return n < 0 ? 0 : n > 255 ? 255 : n
}

// Liang-Barsky segment clip + append. Returns true if a non-degenerate
// segment was appended. Endpoints already inside the rect are copy-exact.
export function appendClippedSegment(
  sink,
  ax, ay, ar, ag, ab, aa,
  bx, by, br, bg, bb, ba,
  xmin, ymin, xmax, ymax,
) {
  if (
    ax >= xmin && ax <= xmax && ay >= ymin && ay <= ymax &&
    bx >= xmin && bx <= xmax && by >= ymin && by <= ymax
  ) {
    const dx = bx - ax
    const dy = by - ay
    if (dx * dx + dy * dy <= MIN_SEG_LEN_M * MIN_SEG_LEN_M) return false
    sink.writeVertex(ax, ay, ar, ag, ab, aa)
    sink.writeVertex(bx, by, br, bg, bb, ba)
    return true
  }

  const dx = bx - ax
  const dy = by - ay
  let t0 = 0
  let t1 = 1

  if (dx === 0) {
    if (ax < xmin || ax > xmax) return false
  } else {
    let t = (xmin - ax) / dx
    if (dx > 0) {
      if (t > t0) t0 = t
    } else if (t < t1) {
      t1 = t
    }
    t = (xmax - ax) / dx
    if (dx > 0) {
      if (t < t1) t1 = t
    } else if (t > t0) {
      t0 = t
    }
    if (t0 > t1) return false
  }

  if (dy === 0) {
    if (ay < ymin || ay > ymax) return false
  } else {
    let t = (ymin - ay) / dy
    if (dy > 0) {
      if (t > t0) t0 = t
    } else if (t < t1) {
      t1 = t
    }
    t = (ymax - ay) / dy
    if (dy > 0) {
      if (t < t1) t1 = t
    } else if (t > t0) {
      t0 = t
    }
    if (t0 > t1) return false
  }

  if (t0 < 0) t0 = 0
  if (t1 > 1) t1 = 1
  if (t0 > t1) return false

  const x0 = ax + dx * t0
  const y0 = ay + dy * t0
  const x1 = ax + dx * t1
  const y1 = ay + dy * t1
  const lx = x1 - x0
  const ly = y1 - y0
  if (lx * lx + ly * ly <= MIN_SEG_LEN_M * MIN_SEG_LEN_M) return false

  let c0r = ar, c0g = ag, c0b = ab, c0a = aa
  if (t0 > 0) {
    c0r = clampColor(ar + (br - ar) * t0)
    c0g = clampColor(ag + (bg - ag) * t0)
    c0b = clampColor(ab + (bb - ab) * t0)
    c0a = clampColor(aa + (ba - aa) * t0)
  }
  let c1r = br, c1g = bg, c1b = bb, c1a = ba
  if (t1 < 1) {
    c1r = clampColor(ar + (br - ar) * t1)
    c1g = clampColor(ag + (bg - ag) * t1)
    c1b = clampColor(ab + (bb - ab) * t1)
    c1a = clampColor(aa + (ba - aa) * t1)
  }
  sink.writeVertex(x0, y0, c0r, c0g, c0b, c0a)
  sink.writeVertex(x1, y1, c1r, c1g, c1b, c1a)
  return true
}

function lerpVertex(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    clampColor(a[2] + (b[2] - a[2]) * t),
    clampColor(a[3] + (b[3] - a[3]) * t),
    clampColor(a[4] + (b[4] - a[4]) * t),
    clampColor(a[5] + (b[5] - a[5]) * t),
  ]
}

// Clip convex polygon (flat vertices [x,y,r,g,b,a]) against one axis value.
function clipPolyEdge(poly, axis, value, keepGreater) {
  const n = poly.length
  if (n === 0) return poly
  const out = []
  for (let i = 0; i < n; i++) {
    const a = poly[i]
    const b = poly[(i + 1) % n]
    const av = a[axis]
    const bv = b[axis]
    const ain = keepGreater ? av >= value : av <= value
    const bin = keepGreater ? bv >= value : bv <= value
    if (ain) out.push(a)
    if (ain !== bin) {
      const denom = bv - av
      const t = denom === 0 ? 0 : (value - av) / denom
      out.push(lerpVertex(a, b, t))
    }
  }
  return out
}

// Sutherland-Hodgman clip of a triangle against the tile rect, emitted as a
// triangle fan preserving interpolated per-vertex RGBA. Returns true if any
// non-degenerate triangle was appended.
export function appendClippedTriangle(
  sink,
  ax, ay, ar, ag, ab, aa,
  bx, by, br, bg, bb, ba,
  cx, cy, cr, cg, cb, ca,
  xmin, ymin, xmax, ymax,
) {
  if (
    ax >= xmin && ax <= xmax && ay >= ymin && ay <= ymax &&
    bx >= xmin && bx <= xmax && by >= ymin && by <= ymax &&
    cx >= xmin && cx <= xmax && cy >= ymin && cy <= ymax
  ) {
    const area2 = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
    if (Math.abs(area2) * 0.5 <= MIN_TRI_AREA_M2) return false
    sink.writeVertex(ax, ay, ar, ag, ab, aa)
    sink.writeVertex(bx, by, br, bg, bb, ba)
    sink.writeVertex(cx, cy, cr, cg, cb, ca)
    return true
  }

  let poly = [
    [ax, ay, ar, ag, ab, aa],
    [bx, by, br, bg, bb, ba],
    [cx, cy, cr, cg, cb, ca],
  ]
  poly = clipPolyEdge(poly, 0, xmin, true)
  if (poly.length < 3) return false
  poly = clipPolyEdge(poly, 0, xmax, false)
  if (poly.length < 3) return false
  poly = clipPolyEdge(poly, 1, ymin, true)
  if (poly.length < 3) return false
  poly = clipPolyEdge(poly, 1, ymax, false)
  if (poly.length < 3) return false

  const v0 = poly[0]
  let wrote = false
  for (let i = 1; i + 1 < poly.length; i++) {
    const v1 = poly[i]
    const v2 = poly[i + 1]
    const area2 =
      (v1[0] - v0[0]) * (v2[1] - v0[1]) - (v2[0] - v0[0]) * (v1[1] - v0[1])
    if (Math.abs(area2) * 0.5 <= MIN_TRI_AREA_M2) continue
    sink.writeVertex(v0[0], v0[1], v0[2], v0[3], v0[4], v0[5])
    sink.writeVertex(v1[0], v1[1], v1[2], v1[3], v1[4], v1[5])
    sink.writeVertex(v2[0], v2[1], v2[2], v2[3], v2[4], v2[5])
    wrote = true
  }
  return wrote
}

export function expandedLineRect(bbox, margin = LINE_MARGIN_M) {
  return [bbox[0] - margin, bbox[1] - margin, bbox[2] + margin, bbox[3] + margin]
}
