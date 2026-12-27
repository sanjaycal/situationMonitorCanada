#!/usr/bin/env node
// Download one or more official static GTFS zips for a transit city and
// extract ONLY stops.txt, routes.txt, trips.txt and shapes.txt into
// backend/data/transit/<city>/static/ (never inflating stop_times.txt).
//
//   node scripts/transit_static.mjs <city> <zip-url> [<zip-url> ...]
//
// Multiple zips (e.g. GRT bus + LRT) are merged by concatenating rows under a
// single header. Files are written atomically (temp names + rename) and
// meta.json is written last, so a failed download leaves any previous cache
// intact. Prints a one-line summary; exits non-zero on failure.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKEND = path.resolve(HERE, '..')
const TARGETS = ['stops.txt', 'routes.txt', 'trips.txt', 'shapes.txt']
const MAX_DOWNLOAD = 256 * 1024 * 1024
const TIMEOUT_MS = 180_000

function fail(msg) {
  console.error(`transit_static: ${msg}`)
  process.exit(1)
}

async function download(url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'situation-monitor-canada/0.1' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') || 0)
    if (len > MAX_DOWNLOAD) throw new Error(`too large: ${len} bytes`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) throw new Error('empty response')
    if (buf.length > MAX_DOWNLOAD) throw new Error(`too large: ${buf.length} bytes`)
    return buf
  } finally {
    clearTimeout(timer)
  }
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i
  }
  throw new Error('zip EOCD not found')
}

/** Extract selected entries from a zip using its central directory. */
function extractZipEntries(buf) {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('not a zip archive')
  }
  const eocd = findEocd(buf)
  const count = buf.readUInt16LE(eocd + 10)
  const cdOff = buf.readUInt32LE(eocd + 16)
  const out = new Map(TARGETS.map((t) => [t, null]))
  let p = cdOff
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('bad zip central directory')
    }
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen)
    const name = nameBytes.toString('utf8').replace(/\\/g, '/')
    const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase()
    p += 46 + nameLen + extraLen + commentLen
    if (!TARGETS.includes(base)) continue // never touch stop_times.txt etc.
    if (out.get(base) !== null) continue // first entry wins
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`bad local header for ${base}`)
    }
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const start = localOff + 30 + lNameLen + lExtraLen
    const end = start + compSize
    if (end > buf.length) throw new Error(`truncated data for ${base}`)
    if (uncompSize > 256 * 1024 * 1024) throw new Error(`${base} too large`)
    const comp = buf.subarray(start, end)
    let data
    if (method === 0) {
      data = Buffer.from(comp)
    } else if (method === 8) {
      data = zlib.inflateRawSync(comp, { maxOutputLength: 256 * 1024 * 1024 })
    } else {
      throw new Error(`unsupported zip method ${method} for ${base}`)
    }
    out.set(base, data)
  }
  return out
}

function stripBom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
    ? buf.subarray(3)
    : buf
}

function stripHeader(buf) {
  const nl = buf.indexOf(0x0a)
  if (nl >= 0) return buf.subarray(nl + 1)
  const cr = buf.indexOf(0x0d)
  return cr >= 0 ? buf.subarray(cr + 1) : Buffer.alloc(0)
}

async function main() {
  const args = process.argv.slice(2)
  const city = args[0]
  const urls = args.slice(1).filter(Boolean)
  if (!city || !/^[a-z0-9_-]+$/.test(city) || urls.length === 0) {
    fail('usage: transit_static.mjs <city> <zip-url> [...]')
  }
  const outDir = path.join(BACKEND, 'data', 'transit', city, 'static')
  fs.mkdirSync(outDir, { recursive: true })

  const merged = new Map(TARGETS.map((t) => [t, []]))
  const zipSizes = []
  // Sequential downloads keep memory/CPU modest (one zip at a time).
  for (const url of urls) {
    let zip
    try {
      zip = await download(url)
    } catch (e) {
      fail(`download failed for ${city}: ${e && e.name === 'AbortError' ? 'timeout' : e.message}`)
    }
    zipSizes.push(zip.length)
    let entries
    try {
      entries = extractZipEntries(zip)
    } catch (e) {
      fail(`zip parse failed for ${city}: ${e.message}`)
    }
    for (const target of TARGETS) {
      const data = entries.get(target)
      if (!data) continue
      const clean = stripBom(data)
      const parts = merged.get(target)
      if (parts.length === 0) {
        parts.push(clean)
      } else {
        const body = stripHeader(clean)
        if (body.length > 0) parts.push(body)
      }
    }
  }

  if (merged.get('stops.txt').length === 0) fail(`no stops.txt found for ${city}`)
  if (merged.get('routes.txt').length === 0) fail(`no routes.txt found for ${city}`)
  if (merged.get('trips.txt').length === 0) fail(`no trips.txt found for ${city}`)
  // shapes.txt is optional in validation but normally present; if absent write header empty.
  const nowMs = Date.now()
  const meta = {
    city,
    fetched_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    fetched_at_epoch: Math.floor(nowMs / 1000),
    source_urls: urls,
    files: {},
  }
  const tmpSuffix = `.tmp-${process.pid}`
  const written = []
  for (const target of TARGETS) {
    const parts = merged.get(target)
    let data
    if (parts.length === 0) {
      if (target === 'shapes.txt') data = Buffer.from('shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n')
      else fail(`missing ${target} for ${city}`)
    } else if (parts.length === 1) {
      data = parts[0]
    } else {
      const pieces = []
      for (let i = 0; i < parts.length; i++) {
        const b = parts[i]
        if (i > 0 && b.length > 0 && b[b.length - 1] !== 0x0a) pieces.push(Buffer.from('\n'))
        pieces.push(b)
      }
      data = Buffer.concat(pieces)
    }
    const tmp = path.join(outDir, `${target}${tmpSuffix}`)
    fs.writeFileSync(tmp, data)
    written.push([tmp, path.join(outDir, target)])
    meta.files[target] = data.length
  }
  // Rename data files first, meta.json last.
  for (const [tmp, dest] of written) fs.renameSync(tmp, dest)
  const metaTmp = path.join(outDir, `meta.json${tmpSuffix}`)
  fs.writeFileSync(metaTmp, JSON.stringify(meta))
  fs.renameSync(metaTmp, path.join(outDir, 'meta.json'))
  console.log(
    `transit_static: ${city} zips=${zipSizes.join('+')} B -> ` +
      TARGETS.map((t) => `${t}=${meta.files[t]}`).join(' ') +
      ` in ${((Date.now() - nowMs) / 1000).toFixed(1)}s`
  )
}

main().catch((e) => fail(e && e.stack ? e.stack : String(e)))
