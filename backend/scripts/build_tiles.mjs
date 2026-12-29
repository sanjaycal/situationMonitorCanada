#!/usr/bin/env node
// Build the map-space 3-level tile store + catalog (Addendum 31).
//
//   node backend/scripts/build_tiles.mjs [--source <dataDir>] [--out <outDir>]
//        [--layers <layer[,layer...]>] [--workers <n>] [--validate]
//
// Node built-ins only (no npm deps, no Python/Shapely). Reads canonical
// prepared data from --source (default backend/data) and writes:
//   <out>/tiles/v1/<layer>/<level>/<tileId>.bin|.json (+ .br/.gz)
//   <out>/tiles/v1/catalog.json (+ .br/.gz) written last / atomically
//
// Levels: country (one 0_0 tile), region (4x4 over MAP_EXTENT), city (30 km
// grid over the 8 city-water coverage boxes expanded by 45 km).
//
// --layers builds only the listed layers. When an existing catalog is present
// it updates those layer directories in place (incremental) and merges the
// catalog, writing the catalog last. A full build stages into a temp dir and
// swaps it into place after compression + catalog completion.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAP_EXTENT,
  REGION_GRID,
  REGION_DX,
  REGION_DY,
  CITY_ORIGIN,
  CITY_TILE_M,
  expandCityCoverage,
} from './tile/constants.mjs'
import {
  SmcgSource,
  readSmcgFileHeader,
  SMCG_HEADER_BYTES,
  SMCG_VERTEX_BYTES,
} from './tile/smcg.mjs'
import { makeRegionGrid, makeCityGrid, clipSourceToTiles } from './tile/clip.mjs'
import { compressFiles, compressBufferToSiblings, defaultCompressionWorkers } from './tile/compress.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_DIR = path.resolve(HERE, '..')
const DEFAULT_SOURCE = path.join(BACKEND_DIR, 'data')
const DEFAULT_OUT = path.join(BACKEND_DIR, 'data', 'tiled')
let ACTIVE_STAGING = null

const BASE_FILES = {
  landFill: ['derived/land_fill.bin', 'land_fill.bin'],
  landFillSolid: ['derived/land_fill_solid.bin', 'land_fill_solid.bin'],
  coastline: ['derived/coastline.bin', 'coastline.bin'],
  lakeShores: ['derived/lake_shores.bin', 'lake_shores.bin'],
  provinceBorders: ['derived/province_borders.bin', 'province_borders.bin'],
  rivers: ['derived/rivers.bin', 'rivers.bin'],
  roads: ['derived/roads.bin', 'roads.bin'],
}

const CENSUS_LEVELS = [
  ['pr', 'Provinces and territories'],
  ['car', 'Census agricultural regions'],
  ['er', 'Economic regions'],
  ['fed', 'Federal electoral districts'],
  ['cd', 'Census divisions'],
  ['ccs', 'Census consolidated subdivisions'],
  ['csd', 'Census subdivisions'],
  ['ada', 'Aggregate dissemination areas'],
  ['da', 'Dissemination areas'],
]

function parseArgs(argv) {
  const args = {
    source: null,
    out: null,
    layers: null,
    workers: null,
    validate: false,
    help: false,
  }
  const takesValue = new Set(['source', 'out', 'layers', 'workers'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--validate') {
      args.validate = true
      continue
    }
    if (a === '--help' || a === '-h') {
      args.help = true
      continue
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const key = eq >= 0 ? a.slice(2, eq) : a.slice(2)
      if (!takesValue.has(key)) throw new Error(`unknown option --${key}`)
      let val
      if (eq >= 0) val = a.slice(eq + 1)
      else {
        i += 1
        if (i >= argv.length) throw new Error(`--${key} requires a value`)
        val = argv[i]
      }
      if (key === 'workers') {
        const n = Number(val)
        if (!Number.isFinite(n) || n < 1) throw new Error(`--workers must be a positive integer`)
        args.workers = Math.floor(n)
      } else {
        args[key] = val
      }
      continue
    }
    throw new Error(`unexpected argument ${a}`)
  }
  if (args.layers !== null) {
    const list = args.layers
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (list.length === 0) throw new Error('--layers requires at least one layer name')
    args.layers = [...new Set(list)]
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

function findFirst(sourceDir, relCandidates) {
  for (const rel of relCandidates) {
    const p = path.isAbsolute(rel) ? rel : path.join(sourceDir, rel)
    if (isFile(p)) return p
  }
  return null
}

function loadCityCoverage(sourceDir) {
  const p = findFirst(sourceDir, [
    'derived/city_water/index.json',
    'city_water/index.json',
  ])
  if (!p) {
    throw new Error(
      `city coverage index not found under ${sourceDir} (expected derived/city_water/index.json)`,
    )
  }
  const doc = JSON.parse(fs.readFileSync(p, 'utf8'))
  const cities = Array.isArray(doc.cities) ? doc.cities : null
  if (!cities || cities.length === 0) {
    throw new Error(`${p}: missing cities[] with map_bbox`)
  }
  for (const c of cities) {
    if (!c || typeof c.id !== 'string' || !Array.isArray(c.map_bbox) || c.map_bbox.length !== 4) {
      throw new Error(`${p}: invalid city record ${JSON.stringify(c && c.id)}`)
    }
  }
  return {
    indexPath: p,
    coverage: expandCityCoverage(cities),
  }
}

function findRnfRanks(sourceDir) {
  for (const relDir of ['derived/rnf', 'rnf']) {
    const dir = path.join(sourceDir, relDir)
    const ranks = [1, 2, 3, 4, 5].map((n) => path.join(dir, `rank${n}.bin`))
    if (ranks.every(isFile)) return ranks
  }
  return null
}

function makeLayerDefs(sourceDir, rnfRanks) {
  const defs = [
    {
      name: 'base/land-fill',
      label: 'Land fill',
      kind: 7,
      mode: 'triangles',
      sources: BASE_FILES.landFill,
    },
    {
      name: 'base/land-fill-solid',
      label: 'Land fill (solid)',
      kind: 7,
      mode: 'triangles',
      sources: BASE_FILES.landFillSolid,
    },
    {
      name: 'base/coastline',
      label: 'Coastline',
      kind: 8,
      mode: 'lines',
      sources: BASE_FILES.coastline,
    },
    {
      name: 'base/lake-shores',
      label: 'Lake shores',
      kind: 8,
      mode: 'lines',
      sources: BASE_FILES.lakeShores,
    },
    {
      name: 'base/province-borders',
      label: 'Province borders',
      kind: 9,
      mode: 'lines',
      sources: BASE_FILES.provinceBorders,
    },
    {
      name: 'base/rivers',
      label: 'Rivers',
      kind: 10,
      mode: 'lines',
      sources: BASE_FILES.rivers,
    },
    {
      name: 'base/roads',
      label: 'Roads',
      kind: 11,
      mode: 'lines',
      sources: BASE_FILES.roads,
      type: 'roads',
      rnfRanks,
    },
    {
      name: 'base/road-labels',
      label: 'Road labels',
      type: 'labels',
    },
    {
      name: 'elections/2025/ridings-fill',
      label: '2025 federal election ridings fill',
      kind: 1,
      mode: 'triangles',
      sources: [
        'derived/elections/2025/ridings_fill.bin',
        'elections/2025/ridings_fill.bin',
      ],
    },
    {
      name: 'elections/2025/ridings-borders',
      label: '2025 federal election ridings borders',
      kind: 2,
      mode: 'lines',
      sources: [
        'derived/elections/2025/ridings_borders.bin',
        'elections/2025/ridings_borders.bin',
      ],
    },
    {
      name: 'elections/2021/ridings-fill',
      label: '2021 federal election ridings fill',
      kind: 1,
      mode: 'triangles',
      sources: [
        'derived/elections/2021/ridings_fill.bin',
        'elections/2021/ridings_fill.bin',
      ],
    },
    {
      name: 'elections/2021/ridings-borders',
      label: '2021 federal election ridings borders',
      kind: 2,
      mode: 'lines',
      sources: [
        'derived/elections/2021/ridings_borders.bin',
        'elections/2021/ridings_borders.bin',
      ],
    },
    {
      name: 'weather/fill',
      label: 'Weather alert fill',
      kind: 5,
      mode: 'triangles',
      optional: true,
      sources: ['weather/fill.bin', 'derived/weather/fill.bin'],
    },
    {
      name: 'weather/borders',
      label: 'Weather alert borders',
      kind: 6,
      mode: 'lines',
      optional: true,
      sources: ['weather/borders.bin', 'derived/weather/borders.bin'],
    },
    {
      name: 'temperature/fill',
      label: 'Temperature fill',
      kind: 12,
      mode: 'triangles',
      optional: true,
      sources: ['temperature/fill.bin', 'derived/temperature/fill.bin'],
    },
    {
      name: 'temperature/fill-low',
      label: 'Temperature fill (coarse)',
      kind: 12,
      mode: 'triangles',
      optional: true,
      sources: ['temperature/fill_low.bin', 'derived/temperature/fill_low.bin'],
    },
  ]
  for (const [level, title] of CENSUS_LEVELS) {
    defs.push({
      name: `census/2026/${level}/borders`,
      label: `2026 Census ${title.toLowerCase()} borders`,
      kind: 17,
      mode: 'lines',
      sources: [
        `derived/census/2026/${level}/borders.bin`,
        `census/2026/${level}/borders.bin`,
      ],
    })
  }
  return defs
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function layerLevelDir(v1Dir, layer, level) {
  const dir = path.join(v1Dir, ...layer.split('/'), level)
  ensureDir(dir)
  return dir
}

function addTileRecord(ctx, { layer, level, tileId, ext, file, rawSize }) {
  ctx.tileRecords.push({ layer, level, tileId, ext, file, rawSize })
}

function flushSinks(ctx, layer, level, map, kind) {
  const entries = [...map.values()].filter((e) => e.sink.total > 0)
  entries.sort((a, b) => a.ix - b.ix || a.iy - b.iy)
  if (entries.length === 0) {
    map.clear()
    return { count: 0, bytes: 0 }
  }
  const dir = layerLevelDir(ctx.v1Dir, layer, level)
  let bytes = 0
  for (const e of entries) {
    const file = path.join(dir, `${e.tileId}.bin`)
    const rawSize = e.sink.writeToFile(file, kind)
    bytes += rawSize
    e.sink.blocks = []
    e.sink.cur = null
    addTileRecord(ctx, { layer, level, tileId: e.tileId, ext: 'bin', file, rawSize })
  }
  map.clear()
  return { count: entries.length, bytes }
}

function writeBinaryCountryCopy(ctx, layer, srcPath) {
  const dir = layerLevelDir(ctx.v1Dir, layer, 'country')
  const file = path.join(dir, '0_0.bin')
  fs.copyFileSync(srcPath, file)
  const rawSize = fs.statSync(file).size
  addTileRecord(ctx, { layer, level: 'country', tileId: '0_0', ext: 'bin', file, rawSize })
}

function appendFileFromOffset(outFd, srcPath, offset) {
  const inFd = fs.openSync(srcPath, 'r')
  const chunk = Buffer.allocUnsafeSlow(1024 * 1024)
  try {
    const end = fs.fstatSync(inFd).size
    let pos = offset
    while (pos < end) {
      const want = Math.min(chunk.length, end - pos)
      const n = fs.readSync(inFd, chunk, 0, want, pos)
      if (n <= 0) break
      let off = 0
      while (off < n) {
        const w = fs.writeSync(outFd, chunk, off, n - off)
        off += w
      }
      pos += n
    }
    if (pos !== end) throw new Error(`${srcPath}: short copy (${pos}/${end})`)
  } finally {
    fs.closeSync(inFd)
  }
}

function writeMergedCountry(ctx, layer, srcPaths, kind, totalCount) {
  const dir = layerLevelDir(ctx.v1Dir, layer, 'country')
  const file = path.join(dir, '0_0.bin')
  const header = Buffer.allocUnsafe(SMCG_HEADER_BYTES)
  header.write('SMCG', 0, 'ascii')
  header[4] = 1
  header[5] = kind
  header.writeUInt16LE(0, 6)
  header.writeUInt32LE(totalCount, 8)
  header.writeUInt32LE(0, 12)
  const outFd = fs.openSync(file, 'w')
  try {
    fs.writeSync(outFd, header)
    for (const p of srcPaths) appendFileFromOffset(outFd, p, SMCG_HEADER_BYTES)
  } finally {
    fs.closeSync(outFd)
  }
  const rawSize = fs.statSync(file).size
  addTileRecord(ctx, { layer, level: 'country', tileId: '0_0', ext: 'bin', file, rawSize })
}

function catalogEntry(def, kind, levels) {
  if (def.type === 'labels') {
    return {
      label: def.label,
      ext: 'json',
      levels,
      url: `/api/tiles/${def.name}/{level}/{tile}`,
    }
  }
  return {
    label: def.label,
    kind,
    ext: 'bin',
    levels,
    url: `/api/tiles/${def.name}/{level}/{tile}`,
  }
}

function logLayer(ctx, def, levels, counts, rawBytes, extra = '') {
  const elapsed = ((Date.now() - ctx.t0) / 1000).toFixed(1)
  const parts = levels.map((l) => `${l}=${counts[l] || 0}`).join(' ')
  const mb = (rawBytes / (1024 * 1024)).toFixed(2)
  console.log(
    `[build_tiles ${elapsed}s] ${def.name}: ${parts} raw=${mb} MB${extra ? ' ' + extra : ''}`,
  )
}

function buildStandardBinaryLayer(def, ctx) {
  const srcPath = findFirst(ctx.sourceDir, def.sources)
  if (!srcPath) {
    if (def.optional) {
      console.log(`[build_tiles] skip ${def.name}: source absent`)
      return null
    }
    throw new Error(`missing source for ${def.name}; tried ${def.sources.join(', ')}`)
  }
  const src = SmcgSource.fromFile(srcPath, { expectedKind: def.kind })
  if (src.count === 0) {
    console.log(`[build_tiles] skip ${def.name}: empty source ${srcPath}`)
    return null
  }
  const kind = src.kind

  // Country tile is an exact copy of the full source buffer (whole-country
  // counts/colours unchanged).
  writeBinaryCountryCopy(ctx, def.name, srcPath)
  let rawBytes = fs.statSync(srcPath).size

  const maps = { region: new Map(), city: new Map() }
  clipSourceToTiles(src, def.mode, { region: true, city: true }, maps, ctx.grids)
  const regionRes = flushSinks(ctx, def.name, 'region', maps.region, kind)
  const cityRes = flushSinks(ctx, def.name, 'city', maps.city, kind)
  const regionTiles = regionRes.count
  const cityTiles = cityRes.count
  const levels = ['country']
  if (regionTiles > 0) levels.push('region')
  if (cityTiles > 0) levels.push('city')
  rawBytes += regionRes.bytes + cityRes.bytes

  logLayer(ctx, def, levels, { country: 1, region: regionTiles, city: cityTiles }, rawBytes)
  return catalogEntry(def, kind, levels)
}

function buildRnfRoadsLayer(def, ctx) {
  const ranks = ctx.rnfRanks
  if (!ranks) {
    const fallback = findFirst(ctx.sourceDir, def.sources) || 'roads.bin'
    console.log(
      `[build_tiles] base/roads: RNF ranks absent, using fallback ${path.relative(ctx.sourceDir, fallback)}`,
    )
    return buildStandardBinaryLayer(def, ctx)
  }

  const headers = ranks.map((p) => readSmcgFileHeader(p, { expectedKind: def.kind }))
  for (const h of headers) {
    if (h.count % 2 !== 0) throw new Error('RNF rank buffer has odd vertex count')
  }

  // country = ranks 1-2 merged; region = ranks 1-3; city = ranks 1-5.
  const countryRanks = [ranks[0], ranks[1]]
  const countryCount = headers[0].count + headers[1].count
  writeMergedCountry(ctx, def.name, countryRanks, def.kind, countryCount)
  let rawBytes = SMCG_HEADER_BYTES + countryCount * SMCG_VERTEX_BYTES

  const maps = { region: new Map(), city: new Map() }
  for (let i = 0; i < 3; i++) {
    let src = SmcgSource.fromFile(ranks[i], { expectedKind: def.kind })
    clipSourceToTiles(src, 'lines', { region: true, city: true }, maps, ctx.grids)
    src = null
  }
  for (let i = 3; i < 5; i++) {
    let src = SmcgSource.fromFile(ranks[i], { expectedKind: def.kind })
    clipSourceToTiles(src, 'lines', { region: false, city: true }, maps, ctx.grids)
    src = null
  }

  const regionRes = flushSinks(ctx, def.name, 'region', maps.region, def.kind)
  const cityRes = flushSinks(ctx, def.name, 'city', maps.city, def.kind)
  const regionTiles = regionRes.count
  const cityTiles = cityRes.count
  const levels = ['country']
  if (regionTiles > 0) levels.push('region')
  if (cityTiles > 0) levels.push('city')
  rawBytes += regionRes.bytes + cityRes.bytes

  logLayer(
    ctx,
    def,
    levels,
    { country: 1, region: regionTiles, city: cityTiles },
    rawBytes,
    `(RNF ranks: country 1-2, region 1-3, city 1-5)`,
  )
  return catalogEntry(def, def.kind, levels)
}

function writeJsonTile(ctx, layer, level, tileId, obj) {
  const dir = layerLevelDir(ctx.v1Dir, layer, level)
  const file = path.join(dir, `${tileId}.json`)
  const data = Buffer.from(JSON.stringify(obj))
  fs.writeFileSync(file, data)
  addTileRecord(ctx, { layer, level, tileId, ext: 'json', file, rawSize: data.length })
  return data.length
}

function buildRoadLabelsLayer(def, ctx) {
  const srcPath = ctx.labelsPath
  if (!srcPath) {
    console.log(`[build_tiles] skip ${def.name}: no road_labels.json source`)
    return null
  }
  const doc = JSON.parse(fs.readFileSync(srcPath, 'utf8'))
  const rawLabels = Array.isArray(doc) ? doc : doc.labels
  if (!Array.isArray(rawLabels)) {
    throw new Error(`${srcPath}: expected {labels:[...]}`)
  }
  const labels = []
  for (const l of rawLabels) {
    if (!l || typeof l.text !== 'string') continue
    const x = Number(l.x)
    const y = Number(l.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    labels.push({
      text: l.text,
      x,
      y,
      angle: Number(l.angle),
      length: Number(l.length),
    })
  }
  if (labels.length === 0) {
    console.log(`[build_tiles] skip ${def.name}: no labels`)
    return null
  }

  let rawBytes = writeJsonTile(ctx, def.name, 'country', '0_0', { labels })

  // Region tiles: anchor point falls in cell bbox; each label assigned once.
  const regionGroups = new Map()
  for (const l of labels) {
    if (
      l.x < MAP_EXTENT[0] ||
      l.x > MAP_EXTENT[2] ||
      l.y < MAP_EXTENT[1] ||
      l.y > MAP_EXTENT[3]
    ) {
      continue
    }
    let ix = Math.floor((l.x - MAP_EXTENT[0]) / REGION_DX)
    let iy = Math.floor((l.y - MAP_EXTENT[1]) / REGION_DY)
    if (ix < 0) ix = 0
    else if (ix >= REGION_GRID) ix = REGION_GRID - 1
    if (iy < 0) iy = 0
    else if (iy >= REGION_GRID) iy = REGION_GRID - 1
    const id = `r${ix}_${iy}`
    let g = regionGroups.get(id)
    if (!g) {
      g = { ix, iy, id, labels: [] }
      regionGroups.set(id, g)
    }
    g.labels.push(l)
  }

  // City tiles: only allowed coverage cells; anchor point cell assignment.
  const cityGroups = new Map()
  for (const l of labels) {
    const ix = Math.floor((l.x - CITY_ORIGIN[0]) / CITY_TILE_M)
    const iy = Math.floor((l.y - CITY_ORIGIN[1]) / CITY_TILE_M)
    const cell = ctx.grids.city.cellMap.get(`${ix}_${iy}`)
    if (!cell) continue
    let g = cityGroups.get(cell.id)
    if (!g) {
      g = { ix: cell.ix, iy: cell.iy, id: cell.id, labels: [] }
      cityGroups.set(cell.id, g)
    }
    g.labels.push(l)
  }

  const regionList = [...regionGroups.values()].sort((a, b) => a.ix - b.ix || a.iy - b.iy)
  for (const g of regionList) {
    rawBytes += writeJsonTile(ctx, def.name, 'region', g.id, { labels: g.labels })
  }
  const cityList = [...cityGroups.values()].sort((a, b) => a.ix - b.ix || a.iy - b.iy)
  for (const g of cityList) {
    rawBytes += writeJsonTile(ctx, def.name, 'city', g.id, { labels: g.labels })
  }

  const levels = ['country']
  if (regionList.length > 0) levels.push('region')
  if (cityList.length > 0) levels.push('city')
  logLayer(
    ctx,
    def,
    levels,
    { country: 1, region: regionList.length, city: cityList.length },
    rawBytes,
    `(${labels.length} labels from ${path.relative(ctx.sourceDir, srcPath)})`,
  )
  return catalogEntry(def, null, levels)
}

function buildLayer(def, ctx) {
  if (def.type === 'labels') return buildRoadLabelsLayer(def, ctx)
  if (def.type === 'roads') return buildRnfRoadsLayer(def, ctx)
  return buildStandardBinaryLayer(def, ctx)
}

function makeCatalog(generatedAt, coverage, layers) {
  return {
    version: 1,
    generated_at: generatedAt,
    map_extent: [...MAP_EXTENT],
    levels: {
      country: {
        tile_id: '0_0',
        bbox: [...MAP_EXTENT],
      },
      region: {
        grid: REGION_GRID,
        origin: [MAP_EXTENT[0], MAP_EXTENT[1]],
        tile_size: [REGION_DX, REGION_DY],
      },
      city: {
        origin: [...CITY_ORIGIN],
        tile_m: CITY_TILE_M,
        coverage: coverage.map((c) => ({ id: c.id, bbox: [...c.bbox] })),
      },
    },
    layers,
  }
}

function writeCatalog(v1Dir, catalog) {
  const file = path.join(v1Dir, 'catalog.json')
  const raw = Buffer.from(JSON.stringify(catalog) + '\n')
  compressBufferToSiblings(file, raw)
  return raw.length
}

function fmtBytes(n) {
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(
      'usage: node backend/scripts/build_tiles.mjs [--source <dataDir>] [--out <outDir>] ' +
        '[--layers <layer[,layer...]>] [--workers <n>] [--validate]',
    )
    return
  }
  const t0 = Date.now()
  const sourceDir = path.resolve(args.source || DEFAULT_SOURCE)
  const outDir = path.resolve(args.out || DEFAULT_OUT)
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(`source data directory not found: ${sourceDir}`)
  }

  const { coverage } = loadCityCoverage(sourceDir)
  const rnfRanks = findRnfRanks(sourceDir)
  const defs = makeLayerDefs(sourceDir, rnfRanks)
  const allDefNames = new Set(defs.map((d) => d.name))
  const selected = args.layers ? new Set(args.layers) : null
  if (selected) {
    const unknown = [...selected].filter((n) => !allDefNames.has(n))
    if (unknown.length > 0) {
      throw new Error(
        `unknown layer(s) for --layers: ${unknown.join(', ')}\nknown layers:\n  ${[...allDefNames].join('\n  ')}`,
      )
    }
  }
  const labelsPath = findFirst(sourceDir, [
    'derived/rnf/road_labels.json',
    'rnf/road_labels.json',
    'derived/road_labels.json',
    'road_labels.json',
  ])

  const tilesRoot = path.join(outDir, 'tiles')
  ensureDir(tilesRoot)
  const finalV1 = path.join(tilesRoot, 'v1')
  const incremental = !!(selected && fs.existsSync(path.join(finalV1, 'catalog.json')))
  let oldCatalog = null
  let v1Dir
  let stagingDir = null
  if (incremental) {
    oldCatalog = JSON.parse(fs.readFileSync(path.join(finalV1, 'catalog.json'), 'utf8'))
    v1Dir = finalV1
    for (const name of selected) {
      fs.rmSync(path.join(v1Dir, ...name.split('/')), { recursive: true, force: true })
    }
  } else {
    const stamp = `${process.pid}-${Date.now()}`
    stagingDir = path.join(tilesRoot, `.v1-build-${stamp}`)
    fs.mkdirSync(stagingDir, { recursive: true })
    ACTIVE_STAGING = stagingDir
    v1Dir = stagingDir
  }

  const ctx = {
    t0,
    sourceDir,
    v1Dir,
    rnfRanks,
    labelsPath,
    tileRecords: [],
    grids: {
      region: makeRegionGrid(),
      city: makeCityGrid(coverage),
    },
  }

  const newLayers = {}
  let failed = null
  try {
    for (const def of defs) {
      if (selected && !selected.has(def.name)) continue
      const entry = buildLayer(def, ctx)
      if (entry) newLayers[def.name] = entry
    }
  } catch (err) {
    failed = err
  }
  if (failed) {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true })
    throw failed
  }

  if (ctx.tileRecords.length === 0) {
    if (stagingDir) {
      fs.rmSync(stagingDir, { recursive: true, force: true })
    }
    throw new Error(
      incremental
        ? 'no tiles emitted for selected layers'
        : 'no tiles emitted (no source layers found)',
    )
  }

  // Compress all newly written raw tiles with worker threads.
  console.log(
    `[build_tiles] compressing ${ctx.tileRecords.length} tiles with ` +
      `${Math.min(args.workers || defaultCompressionWorkers(), ctx.tileRecords.length)} workers...`,
  )
  const progressStep = Math.max(500, Math.floor(ctx.tileRecords.length / 10))
  const compressResults = await compressFiles(
    ctx.tileRecords.map((r) => r.file),
    {
      concurrency: args.workers || defaultCompressionWorkers(),
      onProgress: (done, total, msg) => {
        if (done === total || done % progressStep === 0) {
          console.log(
            `[build_tiles] compressed ${done}/${total} (${((Date.now() - t0) / 1000).toFixed(1)}s)` +
              (msg && msg.ok ? '' : ' [error]'),
          )
        }
      },
    },
  )

  // Aggregate stats per layer/level (for report/logs).
  const layerStats = {}
  const totalStats = {
    tiles: 0,
    raw_bytes: 0,
    br_bytes: 0,
    gz_bytes: 0,
    by_level: {
      country: { tiles: 0, raw_bytes: 0, br_bytes: 0, gz_bytes: 0 },
      region: { tiles: 0, raw_bytes: 0, br_bytes: 0, gz_bytes: 0 },
      city: { tiles: 0, raw_bytes: 0, br_bytes: 0, gz_bytes: 0 },
    },
  }
  let maxTileBr = { size: 0, layer: null, level: null, tile_id: null }
  for (let i = 0; i < ctx.tileRecords.length; i++) {
    const rec = ctx.tileRecords[i]
    const res = compressResults[i]
    if (!layerStats[rec.layer]) {
      layerStats[rec.layer] = {
        tiles: { country: 0, region: 0, city: 0 },
        raw_bytes: 0,
        br_bytes: 0,
        gz_bytes: 0,
      }
    }
    const ls = layerStats[rec.layer]
    ls.tiles[rec.level] += 1
    ls.raw_bytes += res.raw
    ls.br_bytes += res.br
    ls.gz_bytes += res.gz
    totalStats.tiles += 1
    totalStats.raw_bytes += res.raw
    totalStats.br_bytes += res.br
    totalStats.gz_bytes += res.gz
    const bl = totalStats.by_level[rec.level]
    bl.tiles += 1
    bl.raw_bytes += res.raw
    bl.br_bytes += res.br
    bl.gz_bytes += res.gz
    if (res.br > maxTileBr.size) {
      maxTileBr = { size: res.br, layer: rec.layer, level: rec.level, tile_id: rec.tileId }
    }
  }

  const generatedAt = new Date().toISOString()
  let layersCatalog
  if (incremental) {
    layersCatalog = { ...oldCatalog.layers }
    for (const name of selected) delete layersCatalog[name]
    for (const [name, entry] of Object.entries(newLayers)) layersCatalog[name] = entry
  } else {
    layersCatalog = newLayers
  }
  // Keep catalog object key order aligned with layer definitions where possible.
  const orderedLayers = {}
  for (const def of defs) {
    if (layersCatalog[def.name]) orderedLayers[def.name] = layersCatalog[def.name]
  }
  for (const [name, entry] of Object.entries(layersCatalog)) {
    if (!orderedLayers[name]) orderedLayers[name] = entry
  }
  layersCatalog = orderedLayers

  const catalog = makeCatalog(generatedAt, coverage, layersCatalog)
  const catalogBytes = writeCatalog(v1Dir, catalog)

  if (stagingDir) {
    let oldDir = null
    if (fs.existsSync(finalV1)) {
      oldDir = path.join(tilesRoot, `.v1-old-${process.pid}-${Date.now()}`)
      fs.renameSync(finalV1, oldDir)
    }
    fs.renameSync(stagingDir, finalV1)
    ACTIVE_STAGING = null
    if (oldDir) fs.rmSync(oldDir, { recursive: true, force: true })
    v1Dir = finalV1
  }

  const buildSeconds = Number(((Date.now() - t0) / 1000).toFixed(3))
  const report = {
    version: 1,
    generated_at: generatedAt,
    source: sourceDir,
    out: outDir,
    mode: incremental ? 'incremental-layers' : 'full',
    selected_layers: selected ? [...selected] : null,
    build_seconds: buildSeconds,
    layers_built: Object.keys(newLayers),
    catalog_bytes: catalogBytes,
    tiles_written: totalStats.tiles,
    totals: totalStats,
    max_tile_br: maxTileBr,
    layer_stats: layerStats,
  }
  fs.writeFileSync(path.join(outDir, 'build-report.json'), JSON.stringify(report, null, 2) + '\n')

  console.log(
    `[build_tiles] built ${totalStats.tiles} tiles in ${buildSeconds}s; ` +
      `raw ${fmtBytes(totalStats.raw_bytes)} -> br ${fmtBytes(totalStats.br_bytes)}, ` +
      `gz ${fmtBytes(totalStats.gz_bytes)}; catalog ${catalogBytes} B`,
  )
  console.log(
    `[build_tiles] levels: country=${totalStats.by_level.country.tiles} ` +
      `region=${totalStats.by_level.region.tiles} city=${totalStats.by_level.city.tiles}; ` +
      `max tile .br ${fmtBytes(maxTileBr.size)} (${maxTileBr.layer} ${maxTileBr.level}/${maxTileBr.tile_id})`,
  )
  console.log(`[build_tiles] output: ${v1Dir}`)

  if (args.validate) {
    const { validateTiles } = await import('./validate_tiles.mjs')
    const result = await validateTiles({ source: sourceDir, out: outDir, buildReport: report })
    console.log(result.text)
    if (!result.ok) process.exitCode = 1
  }
}

main().catch((err) => {
  if (ACTIVE_STAGING) {
    try {
      fs.rmSync(ACTIVE_STAGING, { recursive: true, force: true })
    } catch {
      // ignore cleanup failure
    }
  }
  console.error(`build_tiles failed: ${err && err.stack ? err.stack : err}`)
  process.exit(1)
})
