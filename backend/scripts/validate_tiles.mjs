#!/usr/bin/env node
// Validate the tiled store + catalog produced by build_tiles.mjs.
//
//   node backend/scripts/validate_tiles.mjs [--source <dataDir>] [--out <outDir>] [--deep]
//
// Checks tile headers/kinds/counts/vertex bounds/colour preservation, catalog
// schema/layers/levels, city tiles restricted to expanded city coverage,
// country whole-country counts vs source buffers, road-label tile assignment,
// sample city tiles (roads/ridings/census), .br/.gz siblings, and prints
// raw/br/gz totals per level/layer plus the largest .br tile and build time.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

import {
  MAP_EXTENT,
  REGION_GRID,
  REGION_DX,
  REGION_DY,
  CITY_ORIGIN,
  CITY_TILE_M,
  LINE_MARGIN_M,
  LEVEL_ORDER,
  expandCityCoverage,
  forEachCoveredCityCell,
} from './tile/constants.mjs'
import { parseSmcgHeader, LINE_KINDS, TRIANGLE_KINDS } from './tile/smcg.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_DIR = path.resolve(HERE, '..')
const DEFAULT_SOURCE = path.join(BACKEND_DIR, 'data')
const DEFAULT_OUT = path.join(BACKEND_DIR, 'data', 'tiled')

const CENSUS_LEVELS = ['pr', 'car', 'er', 'fed', 'cd', 'ccs', 'csd', 'ada', 'da']
const EXPECTED_KINDS = {
  'base/land-fill': 7,
  'base/land-fill-solid': 7,
  'base/coastline': 8,
  'base/lake-shores': 8,
  'base/province-borders': 9,
  'base/rivers': 10,
  'base/roads': 11,
  'elections/2025/ridings-fill': 1,
  'elections/2025/ridings-borders': 2,
  'elections/2021/ridings-fill': 1,
  'elections/2021/ridings-borders': 2,
  'weather/fill': 5,
  'weather/borders': 6,
  'temperature/fill': 12,
  'temperature/fill-low': 12,
}
for (const l of CENSUS_LEVELS) EXPECTED_KINDS[`census/2026/${l}/borders`] = 17

const SOURCE_CANDIDATES = {
  'base/land-fill': ['derived/land_fill.bin', 'land_fill.bin'],
  'base/land-fill-solid': ['derived/land_fill_solid.bin', 'land_fill_solid.bin'],
  'base/coastline': ['derived/coastline.bin', 'coastline.bin'],
  'base/lake-shores': ['derived/lake_shores.bin', 'lake_shores.bin'],
  'base/province-borders': ['derived/province_borders.bin', 'province_borders.bin'],
  'base/rivers': ['derived/rivers.bin', 'rivers.bin'],
  'base/roads': ['derived/roads.bin', 'roads.bin'],
  'elections/2025/ridings-fill': [
    'derived/elections/2025/ridings_fill.bin',
    'elections/2025/ridings_fill.bin',
  ],
  'elections/2025/ridings-borders': [
    'derived/elections/2025/ridings_borders.bin',
    'elections/2025/ridings_borders.bin',
  ],
  'elections/2021/ridings-fill': [
    'derived/elections/2021/ridings_fill.bin',
    'elections/2021/ridings_fill.bin',
  ],
  'elections/2021/ridings-borders': [
    'derived/elections/2021/ridings_borders.bin',
    'elections/2021/ridings_borders.bin',
  ],
  'weather/fill': ['weather/fill.bin', 'derived/weather/fill.bin'],
  'weather/borders': ['weather/borders.bin', 'derived/weather/borders.bin'],
  'temperature/fill': ['temperature/fill.bin', 'derived/temperature/fill.bin'],
  'temperature/fill-low': ['temperature/fill_low.bin', 'derived/temperature/fill_low.bin'],
}
for (const l of CENSUS_LEVELS) {
  SOURCE_CANDIDATES[`census/2026/${l}/borders`] = [
    `derived/census/2026/${l}/borders.bin`,
    `census/2026/${l}/borders.bin`,
  ]
}

const REQUIRED_LAYERS = [
  'base/land-fill',
  'base/land-fill-solid',
  'base/coastline',
  'base/lake-shores',
  'base/province-borders',
  'base/rivers',
  'base/roads',
  'base/road-labels',
  'elections/2025/ridings-fill',
  'elections/2025/ridings-borders',
  'elections/2021/ridings-fill',
  'elections/2021/ridings-borders',
  ...CENSUS_LEVELS.map((l) => `census/2026/${l}/borders`),
]

function parseArgs(argv) {
  const args = { source: null, out: null, deep: false, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--deep') args.deep = true
    else if (a === '--json') args.json = true
    else if (a === '--help' || a === '-h') args.help = true
    else if (a === '--source' || a === '--out') {
      i += 1
      if (i >= argv.length) throw new Error(`${a} requires a value`)
      args[a.slice(2)] = argv[i]
    } else if (a.startsWith('--source=')) args.source = a.slice('--source='.length)
    else if (a.startsWith('--out=')) args.out = a.slice('--out='.length)
    else throw new Error(`unexpected argument ${a}`)
  }
  return args
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function findFirst(sourceDir, candidates) {
  for (const rel of candidates) {
    const p = path.join(sourceDir, rel)
    if (isFile(p)) return p
  }
  return null
}

function findRnfRanks(sourceDir) {
  for (const relDir of ['derived/rnf', 'rnf']) {
    const dir = path.join(sourceDir, relDir)
    const ranks = [1, 2, 3, 4, 5].map((n) => path.join(dir, `rank${n}.bin`))
    if (ranks.every(isFile)) return ranks
  }
  return null
}

function fmtBytes(n) {
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function arrEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(Number(a[i]) - Number(b[i])) > 1e-6) return false
  }
  return true
}

function walkFiles(dir, out, rel = '') {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    const abs = path.join(dir, ent.name)
    const r = rel ? `${rel}/${ent.name}` : ent.name
    if (ent.isDirectory()) walkFiles(abs, out, r)
    else if (ent.isFile()) out.push({ abs, rel: r, name: ent.name })
  }
}

function hashFileRange(filePath, start = 0) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  try {
    const end = fs.fstatSync(fd).size
    let pos = start
    while (pos < end) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos)
      if (n <= 0) break
      h.update(chunk.subarray(0, n))
      pos += n
    }
  } finally {
    fs.closeSync(fd)
  }
  return h.digest('hex')
}

function hashMergedSmcgBodies(paths) {
  const h = crypto.createHash('sha256')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  for (const p of paths) {
    const fd = fs.openSync(p, 'r')
    try {
      const end = fs.fstatSync(fd).size
      let pos = 16
      while (pos < end) {
        const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos)
        if (n <= 0) break
        h.update(chunk.subarray(0, n))
        pos += n
      }
    } finally {
      fs.closeSync(fd)
    }
  }
  return h.digest('hex')
}

function scanColorInfo(filePaths) {
  let strict = true
  const colors = new Set()
  const min = [255, 255, 255, 255]
  const max = [0, 0, 0, 0]
  for (const p of filePaths) {
    const buf = fs.readFileSync(p)
    const n = buf.readUInt32LE(8)
    for (let i = 0; i < n; i++) {
      const o = 16 + i * 12 + 8
      const r = buf[o]
      const g = buf[o + 1]
      const b = buf[o + 2]
      const a = buf[o + 3]
      if (r < min[0]) min[0] = r
      if (g < min[1]) min[1] = g
      if (b < min[2]) min[2] = b
      if (a < min[3]) min[3] = a
      if (r > max[0]) max[0] = r
      if (g > max[1]) max[1] = g
      if (b > max[2]) max[2] = b
      if (a > max[3]) max[3] = a
      if (strict) {
        const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0
        colors.add(key)
        if (colors.size > 64) {
          strict = false
          colors.clear()
        }
      }
    }
  }
  return { strict, colors, min, max }
}

function normalizeLabels(doc) {
  const raw = Array.isArray(doc) ? doc : doc.labels
  if (!Array.isArray(raw)) return null
  const out = []
  for (const l of raw) {
    if (!l || typeof l.text !== 'string') continue
    const x = Number(l.x)
    const y = Number(l.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    out.push({ text: l.text, x, y, angle: Number(l.angle), length: Number(l.length) })
  }
  return out
}

function expectedLayerNames(sourceDir) {
  const required = [...REQUIRED_LAYERS]
  const weatherAny =
    findFirst(sourceDir, SOURCE_CANDIDATES['weather/fill']) ||
    findFirst(sourceDir, SOURCE_CANDIDATES['weather/borders'])
  if (weatherAny) required.push('weather/fill', 'weather/borders')
  const tempAny =
    findFirst(sourceDir, SOURCE_CANDIDATES['temperature/fill']) ||
    findFirst(sourceDir, SOURCE_CANDIDATES['temperature/fill-low'])
  if (tempAny) required.push('temperature/fill', 'temperature/fill-low')
  return required
}

export async function validateTiles({
  source = null,
  out = null,
  deep = false,
  buildReport = null,
} = {}) {
  const t0 = Date.now()
  const sourceDir = path.resolve(source || DEFAULT_SOURCE)
  const outDir = path.resolve(out || DEFAULT_OUT)
  const v1Dir = path.join(outDir, 'tiles', 'v1')
  const errors = []
  const warnings = []
  const err = (msg) => {
    if (errors.length < 500) errors.push(msg)
  }

  if (!isFile(path.join(v1Dir, 'catalog.json'))) {
    return {
      ok: false,
      errors: [`missing catalog: ${path.join(v1Dir, 'catalog.json')}`],
      text: `validate_tiles: FAILED (missing catalog at ${v1Dir})`,
    }
  }

  let catalog
  try {
    const raw = fs.readFileSync(path.join(v1Dir, 'catalog.json'))
    for (const ext of ['.br', '.gz']) {
      const sib = path.join(v1Dir, `catalog.json${ext}`)
      if (!isFile(sib) || fs.statSync(sib).size === 0) {
        err(`catalog sibling missing/empty: catalog.json${ext}`)
      } else {
        try {
          const dec =
            ext === '.br'
              ? zlib.brotliDecompressSync(fs.readFileSync(sib))
              : zlib.gunzipSync(fs.readFileSync(sib))
          if (!dec.equals(raw)) err(`catalog.json${ext} does not decompress to catalog.json`)
        } catch (e) {
          err(`catalog.json${ext} decompression failed: ${e.message}`)
        }
      }
    }
    catalog = JSON.parse(raw.toString('utf8'))
  } catch (e) {
    return { ok: false, errors: [`catalog parse failed: ${e.message}`], text: 'validate_tiles: FAILED' }
  }

  // ---- Catalog schema checks
  if (catalog.version !== 1) err(`catalog.version expected 1, got ${catalog.version}`)
  if (typeof catalog.generated_at !== 'string' || !Number.isFinite(Date.parse(catalog.generated_at))) {
    err('catalog.generated_at missing/invalid ISO8601')
  }
  if (!arrEqual(catalog.map_extent, MAP_EXTENT)) err('catalog.map_extent mismatch')
  const lv = catalog.levels || {}
  if (!lv.country || lv.country.tile_id !== '0_0' || !arrEqual(lv.country.bbox, MAP_EXTENT)) {
    err('catalog.levels.country schema/tile_id/bbox mismatch')
  }
  if (
    !lv.region ||
    lv.region.grid !== REGION_GRID ||
    !arrEqual(lv.region.origin, [MAP_EXTENT[0], MAP_EXTENT[1]]) ||
    !arrEqual(lv.region.tile_size, [REGION_DX, REGION_DY])
  ) {
    err('catalog.levels.region schema/origin/tile_size mismatch')
  }
  if (
    !lv.city ||
    !arrEqual(lv.city.origin, CITY_ORIGIN) ||
    lv.city.tile_m !== CITY_TILE_M ||
    !Array.isArray(lv.city.coverage)
  ) {
    err('catalog.levels.city schema/origin/tile_m mismatch')
  }
  const coverage = lv.city && Array.isArray(lv.city.coverage) ? lv.city.coverage : []
  if (coverage.length !== 8) {
    err(`catalog.levels.city.coverage expected 8 cities, got ${coverage.length}`)
  }
  const cityIndexPath = findFirst(sourceDir, ['derived/city_water/index.json', 'city_water/index.json'])
  if (cityIndexPath) {
    try {
      const idx = JSON.parse(fs.readFileSync(cityIndexPath, 'utf8'))
      const expectedCov = expandCityCoverage(idx.cities || [])
      if (expectedCov.length !== coverage.length) {
        err('catalog city coverage count does not match city_water index')
      } else {
        for (let i = 0; i < expectedCov.length; i++) {
          if (
            coverage[i].id !== expectedCov[i].id ||
            !arrEqual(coverage[i].bbox, expectedCov[i].bbox)
          ) {
            err(`catalog city coverage mismatch for ${expectedCov[i].id}`)
          }
        }
      }
    } catch (e) {
      warnings.push(`could not compare city coverage to index: ${e.message}`)
    }
  }
  const allowedCityIds = new Set()
  forEachCoveredCityCell(coverage, (ix, iy) => allowedCityIds.add(`c${ix}_${iy}`))

  const layers = catalog.layers || {}
  const expectedLayers = expectedLayerNames(sourceDir)
  for (const name of expectedLayers) {
    if (!layers[name]) err(`catalog missing expected layer ${name}`)
  }
  for (const [name, entry] of Object.entries(layers)) {
    if (!entry || typeof entry !== 'object') {
      err(`catalog layer ${name} invalid`)
      continue
    }
    if (typeof entry.label !== 'string' || !entry.label) err(`catalog layer ${name} missing label`)
    if (entry.ext !== 'bin' && entry.ext !== 'json') err(`catalog layer ${name} invalid ext ${entry.ext}`)
    if (entry.url !== `/api/tiles/${name}/{level}/{tile}`) {
      err(`catalog layer ${name} url mismatch: ${entry.url}`)
    }
    if (entry.ext === 'bin') {
      if (!Number.isInteger(entry.kind)) err(`catalog layer ${name} missing kind`)
      if (EXPECTED_KINDS[name] !== undefined && entry.kind !== EXPECTED_KINDS[name]) {
        err(`catalog layer ${name} kind ${entry.kind} expected ${EXPECTED_KINDS[name]}`)
      }
    } else if (entry.kind !== undefined) {
      err(`catalog json layer ${name} should omit kind`)
    }
    if (!Array.isArray(entry.levels) || entry.levels.length === 0) {
      err(`catalog layer ${name} levels missing/empty`)
    } else {
      let lastIdx = -1
      for (const l of entry.levels) {
        const idx = LEVEL_ORDER.indexOf(l)
        if (idx < 0 || idx <= lastIdx) err(`catalog layer ${name} invalid level order ${entry.levels}`)
        lastIdx = idx
      }
    }
  }

  // ---- Walk tile files
  const files = []
  walkFiles(v1Dir, files)
  const rawTiles = []
  for (const f of files) {
    if (f.rel === 'catalog.json') continue
    if (f.rel.startsWith('catalog.json.') && (f.rel.endsWith('.br') || f.rel.endsWith('.gz'))) continue
    if (f.name.endsWith('.br') || f.name.endsWith('.gz')) continue
    rawTiles.push(f)
  }

  const layerStats = {}
  const levelStats = {}
  for (const l of LEVEL_ORDER) levelStats[l] = { tiles: 0, raw: 0, br: 0, gz: 0 }
  const totalStats = { tiles: 0, raw: 0, br: 0, gz: 0 }
  let maxBr = { size: 0, layer: null, level: null, tile_id: null }
  const sampleCompress = new Set()
  const expectedTileLevels = {}
  for (const name of Object.keys(layers)) {
    expectedTileLevels[name] = new Set()
  }
  const colorInfoCache = new Map()
  const layerSourcePaths = new Map()
  const rnfRanks = findRnfRanks(sourceDir)
  const LIVE_LAYERS = new Set([
    'weather/fill',
    'weather/borders',
    'temperature/fill',
    'temperature/fill-low',
  ])
  const catalogMs = Date.parse(catalog.generated_at)
  const liveStaleCache = new Map()
  const warnedLiveStale = new Set()

  function getLayerSources(name) {
    if (layerSourcePaths.has(name)) return layerSourcePaths.get(name)
    let paths = []
    if (name === 'base/roads' && rnfRanks) {
      paths = rnfRanks
    } else if (name === 'base/road-labels') {
      const p = findFirst(sourceDir, [
        'derived/rnf/road_labels.json',
        'rnf/road_labels.json',
        'derived/road_labels.json',
        'road_labels.json',
      ])
      paths = p ? [p] : []
    } else if (SOURCE_CANDIDATES[name]) {
      const p = findFirst(sourceDir, SOURCE_CANDIDATES[name])
      paths = p ? [p] : []
    }
    layerSourcePaths.set(name, paths)
    return paths
  }

  function isLiveStale(name) {
    if (!LIVE_LAYERS.has(name)) return false
    if (liveStaleCache.has(name)) return liveStaleCache.get(name)
    let stale = false
    if (Number.isFinite(catalogMs)) {
      for (const p of getLayerSources(name)) {
        try {
          if (fs.statSync(p).mtimeMs > catalogMs) stale = true
        } catch {
          // ignore
        }
      }
    }
    liveStaleCache.set(name, stale)
    if (stale && !warnedLiveStale.has(name)) {
      warnedLiveStale.add(name)
      warnings.push(
        `${name}: source refreshed after catalog generated_at; country/colour source checks skipped`,
      )
    }
    return stale
  }

  function getColorInfo(name) {
    if (colorInfoCache.has(name)) return colorInfoCache.get(name)
    const paths = getLayerSources(name).filter((p) => p.endsWith('.bin'))
    if (paths.length === 0) {
      colorInfoCache.set(name, null)
      return null
    }
    let info = null
    for (const p of paths) {
      const cur = scanColorInfo([p])
      if (!info) info = cur
      else {
        info.min = info.min.map((v, i) => Math.min(v, cur.min[i]))
        info.max = info.max.map((v, i) => Math.max(v, cur.max[i]))
        if (info.strict && cur.strict) {
          for (const c of cur.colors) info.colors.add(c)
          if (info.colors.size > 64) {
            info.strict = false
            info.colors.clear()
          }
        } else {
          info.strict = false
          info.colors.clear()
        }
      }
    }
    colorInfoCache.set(name, info)
    return info
  }

  function tileBBox(level, tileId) {
    if (level === 'country') return MAP_EXTENT
    if (level === 'region') {
      const m = /^r(\d+)_(\d+)$/.exec(tileId)
      if (!m) return null
      const ix = Number(m[1])
      const iy = Number(m[2])
      if (ix > 3 || iy > 3) return null
      const x0 = MAP_EXTENT[0] + ix * REGION_DX
      const y0 = MAP_EXTENT[1] + iy * REGION_DY
      return [x0, y0, x0 + REGION_DX, y0 + REGION_DY]
    }
    if (level === 'city') {
      const m = /^c(-?\d+)_(-?\d+)$/.exec(tileId)
      if (!m) return null
      const ix = Number(m[1])
      const iy = Number(m[2])
      const x0 = CITY_ORIGIN[0] + ix * CITY_TILE_M
      const y0 = CITY_ORIGIN[1] + iy * CITY_TILE_M
      return [x0, y0, x0 + CITY_TILE_M, y0 + CITY_TILE_M]
    }
    return null
  }

  const jsonLabelTiles = []

  for (const f of rawTiles) {
    const parts = f.rel.split('/')
    if (parts.length < 3) {
      err(`unexpected file path ${f.rel}`)
      continue
    }
    const fileName = parts[parts.length - 1]
    const level = parts[parts.length - 2]
    const layerName = parts.slice(0, -2).join('/')
    const ext = path.extname(fileName).slice(1)
    const tileId = fileName.slice(0, -(ext.length + 1))
    const entry = layers[layerName]
    if (!entry) {
      err(`tile layer not in catalog: ${layerName} (${f.rel})`)
      continue
    }
    if (!LEVEL_ORDER.includes(level)) {
      err(`invalid tile level ${level} (${f.rel})`)
      continue
    }
    if (!entry.levels || !entry.levels.includes(level)) {
      err(`tile level ${level} not listed for layer ${layerName} (${f.rel})`)
    }
    if (ext !== entry.ext) {
      err(`tile ext ${ext} != catalog ext ${entry.ext} (${f.rel})`)
    }
    expectedTileLevels[layerName].add(level)

    const bbox = tileBBox(level, tileId)
    if (!bbox) {
      err(`invalid tile id ${tileId} for level ${level} (${f.rel})`)
      continue
    }
    if (level === 'country' && tileId !== '0_0') {
      err(`country tile id must be 0_0 (${f.rel})`)
    }
    if (level === 'city' && !allowedCityIds.has(tileId)) {
      err(`city tile outside expanded city coverage: ${layerName}/${level}/${tileId}`)
    }

    const brPath = `${f.abs}.br`
    const gzPath = `${f.abs}.gz`
    let brSize = 0
    let gzSize = 0
    try {
      brSize = fs.statSync(brPath).size
      if (brSize === 0) err(`empty .br sibling: ${f.rel}.br`)
    } catch {
      err(`missing .br sibling: ${f.rel}.br`)
    }
    try {
      gzSize = fs.statSync(gzPath).size
      if (gzSize === 0) err(`empty .gz sibling: ${f.rel}.gz`)
    } catch {
      err(`missing .gz sibling: ${f.rel}.gz`)
    }
    const rawSize = fs.statSync(f.abs).size
    if (!layerStats[layerName]) {
      layerStats[layerName] = {
        tiles: { country: 0, region: 0, city: 0 },
        raw: 0,
        br: 0,
        gz: 0,
        maxBr: 0,
      }
    }
    const ls = layerStats[layerName]
    ls.tiles[level] = (ls.tiles[level] || 0) + 1
    ls.raw += rawSize
    ls.br += brSize
    ls.gz += gzSize
    if (brSize > ls.maxBr) ls.maxBr = brSize
    const lvs = levelStats[level]
    lvs.tiles += 1
    lvs.raw += rawSize
    lvs.br += brSize
    lvs.gz += gzSize
    totalStats.tiles += 1
    totalStats.raw += rawSize
    totalStats.br += brSize
    totalStats.gz += gzSize
    if (brSize > maxBr.size) maxBr = { size: brSize, layer: layerName, level, tile_id: tileId }
    const sk = `${layerName}|${level}`
    if (!sampleCompress.has(sk)) sampleCompress.add(sk)

    if (ext === 'json') {
      let doc
      try {
        doc = JSON.parse(fs.readFileSync(f.abs, 'utf8'))
      } catch (e) {
        err(`${f.rel}: invalid JSON: ${e.message}`)
        continue
      }
      if (!doc || !Array.isArray(doc.labels)) {
        err(`${f.rel}: expected {labels:[...]}`)
        continue
      }
      if (doc.labels.length === 0) err(`${f.rel}: empty labels tile should be skipped`)
      for (let i = 0; i < doc.labels.length; i++) {
        const l = doc.labels[i]
        if (
          !l ||
          typeof l.text !== 'string' ||
          !Number.isFinite(l.x) ||
          !Number.isFinite(l.y) ||
          !Number.isFinite(l.angle) ||
          !Number.isFinite(l.length)
        ) {
          err(`${f.rel}: invalid label at index ${i}`)
          break
        }
        if (l.x < bbox[0] - 1 || l.x > bbox[2] + 1 || l.y < bbox[1] - 1 || l.y > bbox[3] + 1) {
          err(`${f.rel}: label anchor outside tile bbox`)
          break
        }
      }
      if (layerName === 'base/road-labels') {
        jsonLabelTiles.push({ level, tileId, file: f.abs })
      }
    } else if (ext === 'bin') {
      let buf
      try {
        buf = fs.readFileSync(f.abs)
      } catch (e) {
        err(`${f.rel}: read failed: ${e.message}`)
        continue
      }
      let hdr
      try {
        hdr = parseSmcgHeader(buf, f.rel)
      } catch (e) {
        err(e.message)
        continue
      }
      if (hdr.kind !== entry.kind) err(`${f.rel}: kind ${hdr.kind} != catalog ${entry.kind}`)
      if (hdr.count === 0) err(`${f.rel}: empty geometry tile should be skipped`)
      const isLines = LINE_KINDS.has(hdr.kind)
      const isTris = TRIANGLE_KINDS.has(hdr.kind)
      if (!isLines && !isTris) err(`${f.rel}: unknown SMCG kind ${hdr.kind}`)
      if (isLines && hdr.count % 2 !== 0) err(`${f.rel}: line count ${hdr.count} odd`)
      if (isTris && hdr.count % 3 !== 0) err(`${f.rel}: triangle count ${hdr.count} not multiple of 3`)
      if (!buf.subarray(0, 4).equals(Buffer.from('SMCG'))) err(`${f.rel}: bad magic`)

      let aligned = buf
      if ((aligned.byteOffset + 16) % 4 !== 0) {
        aligned = Buffer.allocUnsafeSlow(aligned.length)
        buf.copy(aligned)
      }
      const floats = new Float32Array(aligned.buffer, aligned.byteOffset + 16, hdr.count * 3)
      const margin = level === 'country' ? 500 : (isLines ? LINE_MARGIN_M : 0) + 2
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
      let badBounds = 0
      let nonFinite = 0
      let badColor = 0
      const cinfo = isLiveStale(layerName) ? null : getColorInfo(layerName)
      for (let i = 0; i < hdr.count; i++) {
        const x = floats[i * 3]
        const y = floats[i * 3 + 1]
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          nonFinite += 1
          continue
        }
        if (x < minx) minx = x
        if (x > maxx) maxx = x
        if (y < miny) miny = y
        if (y > maxy) maxy = y
        if (
          x < bbox[0] - margin ||
          x > bbox[2] + margin ||
          y < bbox[1] - margin ||
          y > bbox[3] + margin
        ) {
          badBounds += 1
        }
        if (cinfo) {
          const o = 16 + i * 12 + 8
          const r = aligned[o]
          const g = aligned[o + 1]
          const b = aligned[o + 2]
          const a = aligned[o + 3]
          if (cinfo.strict) {
            const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0
            if (!cinfo.colors.has(key)) badColor += 1
          } else if (
            r < cinfo.min[0] ||
            r > cinfo.max[0] ||
            g < cinfo.min[1] ||
            g > cinfo.max[1] ||
            b < cinfo.min[2] ||
            b > cinfo.max[2] ||
            a < cinfo.min[3] ||
            a > cinfo.max[3]
          ) {
            badColor += 1
          }
        }
      }
      if (nonFinite) err(`${f.rel}: ${nonFinite} non-finite vertices`)
      if (badBounds) {
        err(
          `${f.rel}: ${badBounds} vertices outside tile bbox (margin ${margin}); ` +
            `bounds ${[minx, miny, maxx, maxy].map((v) => v.toFixed(1)).join(',')} ` +
            `tile ${bbox.map((v) => v.toFixed(1)).join(',')}`,
        )
      }
      if (badColor) {
        err(`${f.rel}: ${badColor} vertices with colours not preserved from source`)
      }
      if (level === 'country') {
        // Verify whole-country buffer matches source (normal) or merged RNF (checked below).
      }
    }

    if (deep) {
      verifySiblings(f.abs, f.rel, err)
    }
  }

  function verifySiblings(abs, rel, errFn) {
    try {
      const raw = fs.readFileSync(abs)
      const br = fs.readFileSync(`${abs}.br`)
      const gz = fs.readFileSync(`${abs}.gz`)
      const db = zlib.brotliDecompressSync(br)
      if (!db.equals(raw)) errFn(`${rel}.br decompressed content mismatch`)
      const dg = zlib.gunzipSync(gz)
      if (!dg.equals(raw)) errFn(`${rel}.gz decompressed content mismatch`)
    } catch (e) {
      errFn(`${rel}: sibling decompression failed: ${e.message}`)
    }
  }

  // Sample decompression checks: first tile per layer/level plus catalog.
  const sampleWanted = new Map()
  for (const f of rawTiles) {
    const parts = f.rel.split('/')
    if (parts.length < 3) continue
    const level = parts[parts.length - 2]
    const layerName = parts.slice(0, -2).join('/')
    const k = `${layerName}|${level}`
    if (!sampleWanted.has(k)) sampleWanted.set(k, f)
  }
  if (!deep) {
    for (const f of sampleWanted.values()) verifySiblings(f.abs, f.rel, err)
  }

  // ---- Level presence in catalog vs emitted levels
  for (const [name, entry] of Object.entries(layers)) {
    const emitted = [...(expectedTileLevels[name] || [])]
    const listed = entry.levels || []
    for (const l of listed) {
      if (!emitted.includes(l)) err(`catalog layer ${name} lists level ${l} but no tiles emitted`)
    }
    for (const l of emitted) {
      if (!listed.includes(l)) err(`layer ${name} has ${l} tiles not listed in catalog`)
    }
  }

  // ---- Country tile counts/bytes vs source
  let countryChecked = 0
  for (const [name, entry] of Object.entries(layers)) {
    if (entry.ext !== 'bin') continue
    if (isLiveStale(name)) continue
    const countryPath = path.join(v1Dir, ...name.split('/'), 'country', '0_0.bin')
    if (!isFile(countryPath)) {
      // missing country tile already caught via level presence if listed; report explicitly
      if ((entry.levels || []).includes('country')) err(`missing country tile for ${name}`)
      continue
    }
    let chdr
    try {
      chdr = parseSmcgHeader(fs.readFileSync(countryPath), `${name}/country/0_0.bin`)
    } catch (e) {
      err(e.message)
      continue
    }
    if (name === 'base/roads' && rnfRanks) {
      let matched = false
      let reason = ''
      try {
        const h1 = parseSmcgHeader(fs.readFileSync(rnfRanks[0]), 'rnf rank1')
        const h2 = parseSmcgHeader(fs.readFileSync(rnfRanks[1]), 'rnf rank2')
        const expected = h1.count + h2.count
        if (chdr.count === expected && chdr.kind === 11) {
          const a = hashFileRange(countryPath, 16)
          const b = hashMergedSmcgBodies([rnfRanks[0], rnfRanks[1]])
          if (a === b) matched = true
          else reason = 'country vertices do not match RNF ranks 1-2 merge'
        } else {
          reason =
            `country count ${chdr.count} kind ${chdr.kind} != RNF ranks 1-2 merged ` +
            `${expected} kind 11`
        }
      } catch (e) {
        reason = `RNF comparison failed: ${e.message}`
      }
      if (!matched) {
        // A build that ran before RNF arrived legitimately fallback-copied roads.bin.
        const fallback = findFirst(sourceDir, SOURCE_CANDIDATES['base/roads'])
        if (fallback) {
          try {
            const shdr = parseSmcgHeader(fs.readFileSync(fallback), fallback)
            if (
              shdr.kind === chdr.kind &&
              shdr.count === chdr.count &&
              hashFileRange(countryPath) === hashFileRange(fallback)
            ) {
              matched = true
              warnings.push('base/roads built from fallback roads.bin while RNF ranks are present')
            }
          } catch {
            // keep original reason
          }
        }
      }
      if (matched) countryChecked += 1
      else err(`base/roads: ${reason || 'country tile does not match source'}`)
    } else {
      const paths = getLayerSources(name)
      if (paths.length === 0) {
        err(`source file not found for catalog layer ${name}`)
      } else if (paths[0].endsWith('.bin')) {
        try {
          const shdr = parseSmcgHeader(fs.readFileSync(paths[0]), paths[0])
          if (shdr.kind !== chdr.kind || shdr.count !== chdr.count) {
            err(
              `${name}: country kind/count (${chdr.kind}/${chdr.count}) != source (${shdr.kind}/${shdr.count})`,
            )
          } else if (hashFileRange(countryPath) !== hashFileRange(paths[0])) {
            err(`${name}: country tile bytes differ from source buffer`)
          } else {
            countryChecked += 1
          }
        } catch (e) {
          err(`${name}: country/source comparison failed: ${e.message}`)
        }
      }
    }
  }

  // ---- Road labels expected exact assignment + duplicates
  if (layers['base/road-labels']) {
    const srcPath = findFirst(sourceDir, [
      'derived/rnf/road_labels.json',
      'rnf/road_labels.json',
      'derived/road_labels.json',
      'road_labels.json',
    ])
    const countryLabelsPath = path.join(v1Dir, 'base', 'road-labels', 'country', '0_0.json')
    if (!srcPath) {
      err('road-labels: source labels file not found')
    } else if (!isFile(countryLabelsPath)) {
      err('road-labels: missing country tile')
    } else {
      try {
        const srcLabels = normalizeLabels(JSON.parse(fs.readFileSync(srcPath, 'utf8')))
        const countryDoc = JSON.parse(fs.readFileSync(countryLabelsPath, 'utf8'))
        if (!srcLabels) err('road-labels: source labels malformed')
        else if (!countryDoc || !Array.isArray(countryDoc.labels)) {
          err('road-labels: country tile malformed')
        } else if (countryDoc.labels.length !== srcLabels.length) {
          err(
            `road-labels: country label count ${countryDoc.labels.length} != source ${srcLabels.length}`,
          )
        } else {
          // Build expected region/city assignments from country labels.
          const expectedRegion = new Map()
          const expectedCity = new Map()
          for (const l of srcLabels) {
            if (
              l.x >= MAP_EXTENT[0] &&
              l.x <= MAP_EXTENT[2] &&
              l.y >= MAP_EXTENT[1] &&
              l.y <= MAP_EXTENT[3]
            ) {
              let ix = Math.floor((l.x - MAP_EXTENT[0]) / REGION_DX)
              let iy = Math.floor((l.y - MAP_EXTENT[1]) / REGION_DY)
              if (ix < 0) ix = 0
              else if (ix >= REGION_GRID) ix = REGION_GRID - 1
              if (iy < 0) iy = 0
              else if (iy >= REGION_GRID) iy = REGION_GRID - 1
              const id = `r${ix}_${iy}`
              if (!expectedRegion.has(id)) expectedRegion.set(id, [])
              expectedRegion.get(id).push(l)
            }
            const ix = Math.floor((l.x - CITY_ORIGIN[0]) / CITY_TILE_M)
            const iy = Math.floor((l.y - CITY_ORIGIN[1]) / CITY_TILE_M)
            const id = `c${ix}_${iy}`
            if (allowedCityIds.has(id)) {
              if (!expectedCity.has(id)) expectedCity.set(id, [])
              expectedCity.get(id).push(l)
            }
          }
          for (const [level, expMap] of [
            ['region', expectedRegion],
            ['city', expectedCity],
          ]) {
            const actualIds = new Set(
              jsonLabelTiles.filter((t) => t.level === level).map((t) => t.tileId),
            )
            const expectedIds = new Set(expMap.keys())
            for (const id of expectedIds) {
              if (!actualIds.has(id)) err(`road-labels ${level} missing tile ${id}`)
            }
            for (const id of actualIds) {
              if (!expectedIds.has(id)) err(`road-labels ${level} unexpected tile ${id}`)
            }
            for (const [id, expLabels] of expMap) {
              const file = path.join(
                v1Dir,
                'base',
                'road-labels',
                level,
                `${id}.json`,
              )
              if (!isFile(file)) continue
              let doc
              try {
                doc = JSON.parse(fs.readFileSync(file, 'utf8'))
              } catch {
                continue
              }
              if (!doc || !Array.isArray(doc.labels)) continue
              if (doc.labels.length !== expLabels.length) {
                err(
                  `road-labels ${level}/${id}: ${doc.labels.length} labels != expected ${expLabels.length}`,
                )
              } else {
                const same =
                  JSON.stringify(doc.labels) === JSON.stringify(expLabels.map((l) => ({
                    text: l.text,
                    x: l.x,
                    y: l.y,
                    angle: l.angle,
                    length: l.length,
                  })))
                if (!same) err(`road-labels ${level}/${id}: labels differ from expected assignment`)
              }
            }
          }
        }
      } catch (e) {
        err(`road-labels validation failed: ${e.message}`)
      }
    }
  }

  // ---- Sample city tiles contain roads/ridings/census data
  const sampleCities = ['toronto', 'montreal', 'vancouver', 'calgary', 'ottawa']
  const sampleLayers = [
    'base/roads',
    'elections/2025/ridings-borders',
    'census/2026/da/borders',
  ]
  const sampleCityResults = []
  for (const cityId of sampleCities) {
    const cov = coverage.find((c) => c.id === cityId)
    if (!cov) {
      err(`sample city ${cityId} missing from catalog coverage`)
      continue
    }
    const cx = (cov.bbox[0] + cov.bbox[2]) / 2
    const cy = (cov.bbox[1] + cov.bbox[3]) / 2
    const ix = Math.floor((cx - CITY_ORIGIN[0]) / CITY_TILE_M)
    const iy = Math.floor((cy - CITY_ORIGIN[1]) / CITY_TILE_M)
    const tileId = `c${ix}_${iy}`
    if (!allowedCityIds.has(tileId)) {
      err(`sample city ${cityId} center cell ${tileId} not covered`)
      continue
    }
    for (const layerName of sampleLayers) {
      const entry = layers[layerName]
      if (!entry) continue
      const file = path.join(v1Dir, ...layerName.split('/'), 'city', `${tileId}.bin`)
      if (!isFile(file)) {
        err(`sample city tile missing: ${layerName}/city/${tileId} (${cityId})`)
        continue
      }
      try {
        const buf = fs.readFileSync(file)
        const hdr = parseSmcgHeader(buf, `${layerName}/city/${tileId}`)
        if (hdr.count === 0) err(`sample city tile empty: ${layerName}/city/${tileId}`)
        if (hdr.kind !== entry.kind) {
          err(`sample city tile kind mismatch: ${layerName}/city/${tileId}`)
        }
        if (layerName === 'base/roads') {
          sampleCityResults.push(`${cityId}:${tileId}:${hdr.count}v`)
        }
      } catch (e) {
        err(e.message)
      }
    }
  }

  // ---- Report text
  const reportFile = path.join(outDir, 'build-report.json')
  let reportData = buildReport
  if (!reportData && isFile(reportFile)) {
    try {
      reportData = JSON.parse(fs.readFileSync(reportFile, 'utf8'))
    } catch {
      reportData = null
    }
  }
  const buildSeconds = reportData && reportData.build_seconds
  const validateSeconds = Number(((Date.now() - t0) / 1000).toFixed(3))

  const lines = []
  lines.push(`Tile validation report`)
  lines.push(`  out: ${outDir}`)
  lines.push(`  source: ${sourceDir}`)
  lines.push(
    `  catalog: version=${catalog.version} generated_at=${catalog.generated_at} layers=${Object.keys(layers).length}` +
      (buildSeconds !== undefined ? ` build_time=${buildSeconds}s` : ''),
  )
  lines.push(
    `  tiles: ${totalStats.tiles}; raw ${fmtBytes(totalStats.raw)} -> br ${fmtBytes(totalStats.br)}, ` +
      `gz ${fmtBytes(totalStats.gz)}; max tile .br ${fmtBytes(maxBr.size)} ` +
      `(${maxBr.layer} ${maxBr.level}/${maxBr.tile_id})`,
  )
  for (const l of LEVEL_ORDER) {
    const s = levelStats[l]
    lines.push(
      `  level ${l.padEnd(7)}: tiles=${s.tiles} raw=${fmtBytes(s.raw)} br=${fmtBytes(s.br)} gz=${fmtBytes(s.gz)}`,
    )
  }
  lines.push(`  per-layer stats:`)
  lines.push(
    `    ${'layer'.padEnd(36)} ${'kind'.padEnd(4)} ${'cty'.padStart(3)} ${'reg'.padStart(4)} ${'city'.padStart(4)} ${'raw'.padStart(10)} ${'br'.padStart(10)} ${'gz'.padStart(10)}`,
  )
  for (const name of Object.keys(layers)) {
    const s = layerStats[name]
    if (!s) continue
    const entry = layers[name]
    lines.push(
      `    ${name.padEnd(36)} ${String(entry.kind ?? '-').padEnd(4)} ` +
        `${String(s.tiles.country || 0).padStart(3)} ${String(s.tiles.region || 0).padStart(4)} ` +
        `${String(s.tiles.city || 0).padStart(4)} ${fmtBytes(s.raw).padStart(10)} ` +
        `${fmtBytes(s.br).padStart(10)} ${fmtBytes(s.gz).padStart(10)}`,
    )
  }
  lines.push(
    `  checks: city_coverage_cells=${allowedCityIds.size} city_tiles_all_within_coverage=${errors.filter((e) => e.includes('outside expanded city coverage')).length === 0}; ` +
      `country_source_verified=${countryChecked}; sample_city_roads=[${sampleCityResults.join(' ')}]`,
  )
  if (warnings.length) {
    lines.push(`  warnings (${warnings.length}):`)
    for (const w of warnings.slice(0, 20)) lines.push(`    - ${w}`)
  }
  if (errors.length) {
    lines.push(`  ERRORS (${errors.length}):`)
    for (const e of errors.slice(0, 50)) lines.push(`    - ${e}`)
    if (errors.length > 50) lines.push(`    ... ${errors.length - 50} more`)
  } else {
    lines.push(`  RESULT: OK (${validateSeconds}s)`)
  }
  const text = lines.join('\n')
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    text,
    report: {
      generated_at: catalog.generated_at,
      build_seconds: buildSeconds ?? null,
      validate_seconds: validateSeconds,
      tiles: totalStats,
      by_level: levelStats,
      layers: layerStats,
      max_tile_br: maxBr,
      catalog_layers: Object.keys(layers),
    },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      'usage: node backend/scripts/validate_tiles.mjs [--source <dataDir>] [--out <outDir>] [--deep] [--json]',
    )
    return
  }
  const result = await validateTiles({ source: args.source, out: args.out, deep: args.deep })
  if (args.json) {
    console.log(JSON.stringify(result.report, null, 2))
    if (result.errors.length) console.error(result.errors.join('\n'))
  } else {
    console.log(result.text)
  }
  if (!result.ok) process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`validate_tiles failed: ${err && err.stack ? err.stack : err}`)
    process.exit(1)
  })
}
