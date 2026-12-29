// Unified tiled data plane loader (Addenda 30–31).
//
// All map geometry and road-label streams now come from `/api/tiles/<layer>/
// <level>/<tileId>` described by `/api/tiles/catalog`. This module owns the
// catalog fetch, the three-level (country / 4×4 region / 30 km city) grid
// maths, the visible-tile selection (rotation aware via visibleMapBounds),
// bounded in-memory LRU caching, a small global fetch queue and WebGL tile
// upload/removal callbacks. The host (App.svelte) supplies the target map
// adapter (which may also mirror land-fill tiles into the offscreen outline
// land mask), listens for labels/status updates and drives `sync()` from the
// map render loop.

import { parseSmcg, visibleMapBounds } from './geo.js'
import { MAP_EXTENT } from './maps.js'
import { api } from './api.js'

export const TILE_COUNTRY_WIDTH_M = 2200000
export const TILE_CITY_MAX_WIDTH_M = 180000
export const TILE_REGION_GRID = 4
export const TILE_CITY_TILE_CAP = 32
export const TILE_REGION_TILE_CAP = 16
export const TILE_PARALLEL = 5
export const TILE_CACHE_MAX = 256
export const TILE_CACHE_BYTES_MAX = 64 * 1024 * 1024
export const TILE_RETRY_MS = 3000
export const TILE_RETRY_MAX = 2

const KNOWN_LEVELS = ['country', 'region', 'city']

const LAYER_PRIORITY = {
  'base/land-fill': 0,
  'base/land-fill-solid': 4,
  'base/coastline': 10,
  'base/lake-shores': 11,
  'base/province-borders': 12,
  'elections/2025/ridings-fill': 20,
  'elections/2021/ridings-fill': 20,
  'elections/2025/ridings-borders': 21,
  'elections/2021/ridings-borders': 21,
  'weather/fill': 30,
  'weather/borders': 31,
  'temperature/fill-low': 40,
  'temperature/fill': 41,
  'base/rivers': 50,
  'base/roads': 52,
  'base/road-labels': 53
}

/** Map a contract tile layer name to the WebGL/storage spec used by map.js. */
export function tileLayerSpec(name) {
  const n = String(name ?? '')
  switch (n) {
    case 'base/land-fill':
      return { group: 'landFill', kind: 7, mode: 'TRIANGLES' }
    case 'base/land-fill-solid':
      return { group: 'landSolid', kind: 7, mode: 'TRIANGLES' }
    case 'base/coastline':
      return { group: 'coastline', kind: 8, mode: 'LINES' }
    case 'base/lake-shores':
      return { group: 'lakeShores', kind: 8, mode: 'LINES' }
    case 'base/province-borders':
      return { group: 'provinceBorder', kind: 9, mode: 'LINES' }
    case 'base/rivers':
      return { group: 'rivers', kind: 10, mode: 'LINES' }
    case 'base/roads':
      return { group: 'roads', kind: 11, mode: 'LINES' }
    case 'base/road-labels':
      return { group: 'roadLabels', ext: 'json', kind: null, mode: null }
    case 'weather/fill':
      return { group: 'weatherFill', kind: 5, mode: 'TRIANGLES' }
    case 'weather/borders':
      return { group: 'weatherBorder', kind: 6, mode: 'LINES' }
    case 'temperature/fill':
      return { group: 'temperature', kind: 12, mode: 'TRIANGLES' }
    case 'temperature/fill-low':
      return { group: 'temperatureLow', kind: 12, mode: 'TRIANGLES' }
  }
  let m = /^elections\/([^/]+)\/ridings-fill$/.exec(n)
  if (m) return { group: 'rideFill', kind: 1, mode: 'TRIANGLES' }
  m = /^elections\/([^/]+)\/ridings-borders$/.exec(n)
  if (m) return { group: 'rideBorder', kind: 2, mode: 'LINES' }
  m = /^census\/2026\/([a-z0-9]+)\/borders$/.exec(n)
  if (m) return { group: 'censusBorder', kind: 17, mode: 'LINES' }
  return null
}

function normBbox(b) {
  if (!Array.isArray(b) || b.length < 4) return null
  const out = b.slice(0, 4).map(Number)
  return out.every((v) => Number.isFinite(v)) && out[2] >= out[0] && out[3] >= out[1] ? out : null
}

function intersects(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

function declaredLevels(meta) {
  const out = new Set()
  const add = (v) => {
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string') out.add(item)
        else if (item && typeof item === 'object' && typeof item.id === 'string') out.add(item.id)
      }
    } else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v)) {
        if (val !== false && val != null) out.add(k)
      }
    } else if (typeof v === 'string') {
      out.add(v)
    }
  }
  add(meta?.levels)
  add(meta?.levels_available)
  const list = KNOWN_LEVELS.filter((l) => out.has(l))
  return list.length ? list : KNOWN_LEVELS.slice()
}

/** Validate and normalise `/api/tiles/catalog` into grid definitions + layers. */
export function normalizeTileCatalog(doc) {
  if (!doc || typeof doc !== 'object') throw new Error('unexpected tile catalog')
  const mapExtent = normBbox(doc.map_extent) || MAP_EXTENT.slice()
  const rawLevels = doc.levels && typeof doc.levels === 'object' ? doc.levels : {}

  const countryRaw = rawLevels.country && typeof rawLevels.country === 'object' ? rawLevels.country : {}
  const country = {
    tile_id: String(countryRaw.tile_id ?? countryRaw.tileId ?? '0_0'),
    bbox: normBbox(countryRaw.bbox) || mapExtent.slice()
  }

  const regionRaw = rawLevels.region && typeof rawLevels.region === 'object' ? rawLevels.region : {}
  const grid = Math.max(1, Math.floor(Number(regionRaw.grid) || TILE_REGION_GRID))
  const origin = Array.isArray(regionRaw.origin) && regionRaw.origin.length >= 2
    ? [Number(regionRaw.origin[0]), Number(regionRaw.origin[1])]
    : [mapExtent[0], mapExtent[1]]
  let size = Array.isArray(regionRaw.tile_size) && regionRaw.tile_size.length >= 2
    ? [Number(regionRaw.tile_size[0]), Number(regionRaw.tile_size[1])]
    : [(mapExtent[2] - mapExtent[0]) / grid, (mapExtent[3] - mapExtent[1]) / grid]
  if (!Number.isFinite(origin[0]) || !Number.isFinite(origin[1])) {
    origin[0] = mapExtent[0]
    origin[1] = mapExtent[1]
  }
  if (!(size[0] > 0) || !(size[1] > 0)) {
    size = [(mapExtent[2] - mapExtent[0]) / grid, (mapExtent[3] - mapExtent[1]) / grid]
  }
  const region = {
    grid,
    origin,
    tile_size: size,
    prefix: String(regionRaw.prefix ?? regionRaw.id_prefix ?? 'r')
  }

  const cityRaw = rawLevels.city && typeof rawLevels.city === 'object' ? rawLevels.city : {}
  const cityOrigin = Array.isArray(cityRaw.origin) && cityRaw.origin.length >= 2
    ? [Number(cityRaw.origin[0]), Number(cityRaw.origin[1])]
    : [-2700000, -2800000]
  const city = {
    origin: cityOrigin.every(Number.isFinite) ? cityOrigin : [-2700000, -2800000],
    tile_m: Number(cityRaw.tile_m) > 0 ? Number(cityRaw.tile_m) : 30000,
    coverage: (Array.isArray(cityRaw.coverage) ? cityRaw.coverage : [])
      .map((c) => ({
        id: c && c.id != null ? String(c.id) : '',
        bbox: normBbox(c?.bbox)
      }))
      .filter((c) => c.bbox),
    prefix: String(cityRaw.prefix ?? cityRaw.id_prefix ?? 'c')
  }

  const layers = {}
  const rawLayers = doc.layers && typeof doc.layers === 'object' ? doc.layers : {}
  for (const name of Object.keys(rawLayers)) {
    const raw = rawLayers[name]
    if (!raw || typeof raw !== 'object') continue
    const template =
      typeof raw.url === 'string' && raw.url
        ? raw.url
        : typeof raw.url_template === 'string' && raw.url_template
          ? raw.url_template
          : `/api/tiles/${name}/{level}/{tile}`
    const ext = String(raw.ext || raw.encoding || '').toLowerCase() === 'json' ? 'json' : 'bin'
    layers[name] = {
      name,
      label: raw.label || name,
      kind: Number.isFinite(Number(raw.kind)) ? Number(raw.kind) : null,
      ext,
      levels: declaredLevels(raw),
      template,
      raw
    }
  }

  return {
    version: doc.version ?? 1,
    generated_at: doc.generated_at || doc.generatedAt || null,
    map_extent: mapExtent,
    levels: { country, region, city },
    layers
  }
}

function sortNearest(tiles, cx, cy, cap) {
  tiles.sort((a, b) => a.dist - b.dist)
  return cap > 0 ? tiles.slice(0, cap) : tiles
}

function makeTile(id, bbox, cx, cy, level) {
  const mx = (bbox[0] + bbox[2]) / 2
  const my = (bbox[1] + bbox[3]) / 2
  return {
    id,
    bbox,
    level,
    key: `${level}:${id}`,
    dist: (mx - cx) * (mx - cx) + (my - cy) * (my - cy)
  }
}

function regionTiles(region, bounds, view, W, vw) {
  const { grid, origin, tile_size: size, prefix } = region
  const [ox, oy] = origin
  const [dx, dy] = size
  const margin = Math.min(60000, Math.max(0, vw * 0.03))
  const eb = [bounds[0] - margin, bounds[1] - margin, bounds[2] + margin, bounds[3] + margin]
  const ix0 = Math.max(0, Math.floor((eb[0] - ox) / dx))
  const ix1 = Math.min(grid - 1, Math.floor((eb[2] - ox) / dx))
  const iy0 = Math.max(0, Math.floor((eb[1] - oy) / dy))
  const iy1 = Math.min(grid - 1, Math.floor((eb[3] - oy) / dy))
  const out = []
  for (let iy = iy0; iy <= iy1; iy++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      const bbox = [ox + ix * dx, oy + iy * dy, ox + (ix + 1) * dx, oy + (iy + 1) * dy]
      if (!intersects(bbox, eb)) continue
      out.push(makeTile(`${prefix}${ix}_${iy}`, bbox, view.cx, view.cy, 'region'))
    }
  }
  return sortNearest(out, view.cx, view.cy, TILE_REGION_TILE_CAP)
}

function cityTiles(city, bounds, view, vw) {
  const { origin, tile_m: M, coverage, prefix } = city
  if (!coverage.length || !(M > 0)) return []
  // Only use city tiles when the visible viewport intersects a city coverage
  // box (rotation-aware bounds supplied by visibleMapBounds).
  if (!coverage.some((c) => intersects(bounds, c.bbox))) return []
  const margin = Math.min(M, Math.max(2000, vw * 0.08))
  const eb = [bounds[0] - margin, bounds[1] - margin, bounds[2] + margin, bounds[3] + margin]
  const [ox, oy] = origin
  const ix0 = Math.floor((eb[0] - ox) / M)
  const ix1 = Math.floor((eb[2] - ox) / M)
  const iy0 = Math.floor((eb[1] - oy) / M)
  const iy1 = Math.floor((eb[3] - oy) / M)
  // Defensive cap against absurd catalog grids / zoom states.
  if (ix1 - ix0 > 40 || iy1 - iy0 > 40) return []
  const out = []
  for (let iy = iy0; iy <= iy1; iy++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      const bbox = [ox + ix * M, oy + iy * M, ox + (ix + 1) * M, oy + (iy + 1) * M]
      if (!intersects(bbox, eb)) continue
      if (!coverage.some((c) => intersects(bbox, c.bbox))) continue
      out.push(makeTile(`${prefix}${ix}_${iy}`, bbox, view.cx, view.cy, 'city'))
    }
  }
  return sortNearest(out, view.cx, view.cy, TILE_CITY_TILE_CAP)
}

/** Select the level + visible tiles for one layer at the current view. */
export function computeLayerTiles(layerMeta, catalog, view, W, H) {
  if (!layerMeta || !catalog) return { level: '', tiles: [], missing: true }
  if (!view || !(view.scale > 0) || !(W > 0) || !(H > 0)) return { level: '', tiles: [] }
  const avail = new Set(layerMeta.levels || [])
  const has = (l) => avail.has(l)
  const vw = W / view.scale
  const bounds = visibleMapBounds(view, W, H)
  const wrap = (level, tiles) => ({ level, tiles: tiles.map((t) => ({ ...t, level })) })
  const countryTile = () => [
    makeTile(
      catalog.levels.country.tile_id,
      catalog.levels.country.bbox,
      view.cx,
      view.cy,
      'country'
    )
  ]

  if (vw > TILE_COUNTRY_WIDTH_M) {
    if (has('country')) return wrap('country', countryTile())
    if (has('region')) return wrap('region', regionTiles(catalog.levels.region, bounds, view, W, vw))
    return { level: '', tiles: [] }
  }
  if (vw <= TILE_CITY_MAX_WIDTH_M && has('city')) {
    const ct = cityTiles(catalog.levels.city, bounds, view, vw)
    if (ct.length) return wrap('city', ct)
  }
  if (has('region')) return wrap('region', regionTiles(catalog.levels.region, bounds, view, W, vw))
  if (has('country')) return wrap('country', countryTile())
  if (has('city') && vw <= TILE_CITY_MAX_WIDTH_M) {
    const ct = cityTiles(catalog.levels.city, bounds, view, vw)
    if (ct.length) return wrap('city', ct)
  }
  return { level: '', tiles: [] }
}

function inferMode(kind) {
  return [1, 3, 5, 7, 12, 13, 16].includes(Number(kind)) ? 'TRIANGLES' : 'LINES'
}

export class TileManager {
  constructor({ getTarget, onLabels, onStatus, onCatalog } = {}) {
    this.getTarget = getTarget ?? (() => null)
    this.onLabels = onLabels ?? (() => {})
    this.onStatus = onStatus ?? (() => {})
    this.onCatalog = onCatalog ?? (() => {})
    this.catalog = null
    this.generatedAt = null
    this.catalogError = ''
    this.catalogLoading = false
    this.catalogPromise = null
    this.layers = new Map()
    this.cache = new Map()
    this.cacheBytes = 0
    this.queue = []
    this.inflight = new Map()
    this.activeFetches = 0
    this.lastView = null
    this._statusScheduled = false
    this._retryTimer = null
    this._destroyed = false
  }

  async ensureCatalog({ force = false } = {}) {
    if (this.catalog && !force) return this.catalog
    if (this.catalogPromise && !force) return this.catalogPromise
    this.catalogLoading = true
    if (!this.catalog) this.catalogError = ''
    const bust = force ? Date.now() : null
    const p = api
      .tilesCatalog(bust != null ? { bust } : {})
      .then((res) => {
        const doc = res && res.doc ? res.doc : res
        const norm = normalizeTileCatalog(doc)
        this.catalog = norm
        this.generatedAt = norm.generated_at || null
        this.catalogError = ''
        this.catalogLoading = false
        if (this.catalogPromise === p) this.catalogPromise = null
        this.onCatalog(norm)
        this._scheduleStatus()
        return norm
      })
      .catch((err) => {
        this.catalogLoading = false
        if (this.catalogPromise === p) this.catalogPromise = null
        if (!this.catalog) this.catalogError = err?.message ? String(err.message) : String(err)
        this._scheduleStatus()
        throw err
      })
    this.catalogPromise = p
    return p
  }

  isLayerActive(name) {
    return !!this.layers.get(name)?.active
  }

  hasCatalogLayer(name) {
    return !!(this.catalog && this.catalog.layers[name])
  }

  _layer(name, spec) {
    let layer = this.layers.get(name)
    if (!layer) {
      layer = {
        name,
        spec: spec || tileLayerSpec(name) || {},
        active: false,
        version: 0,
        ext: 'bin',
        kind: null,
        mode: null,
        wanted: new Map(),
        // Tiles currently drawn (kept visible while a different level loads).
        displayWanted: new Map(),
        displayLevel: '',
        pendingLevel: '',
        uploaded: new Set(),
        failed: new Map(),
        queueKeys: new Set(),
        waiters: [],
        lastSync: 0,
        status: {
          level: '',
          wanted: 0,
          loaded: 0,
          loading: 0,
          failed: 0,
          error: '',
          missing: false,
          settled: false
        }
      }
      this.layers.set(name, layer)
    } else if (spec) {
      layer.spec = { ...layer.spec, ...spec }
    }
    return layer
  }

  setLayerActive(name, active, spec) {
    if (!name) return false
    const layer = this._layer(name, spec || tileLayerSpec(name) || {})
    if (active) {
      const group = layer.spec?.group
      if (group) {
        for (const other of this.layers.values()) {
          if (other !== layer && other.active && other.spec?.group === group) {
            this._deactivate(other)
          }
        }
      }
      if (!layer.active) {
        layer.active = true
        layer.failed.clear()
        layer.queueKeys.clear()
        layer.wanted.clear()
        layer.displayWanted = new Map()
        layer.displayLevel = ''
        layer.pendingLevel = ''
        layer.status = {
          level: '',
          wanted: 0,
          loaded: 0,
          loading: 0,
          failed: 0,
          error: '',
          missing: false,
          settled: false
        }
      }
    } else if (layer.active) {
      this._deactivate(layer)
    }
    this._scheduleStatus()
    return layer.active
  }

  _deactivate(layer) {
    const target = this.getTarget()
    if (target) {
      for (const key of [...layer.uploaded]) {
        try {
          target.removeTileBuffer(layer.spec?.group, key)
        } catch {
          // ignore
        }
      }
    }
    layer.uploaded.clear()
    layer.active = false
    layer.wanted.clear()
    layer.displayWanted = new Map()
    layer.displayLevel = ''
    layer.pendingLevel = ''
    layer.failed.clear()
    layer.queueKeys.clear()
    this.queue = this.queue.filter((j) => j.layerName !== layer.name)
    const isLabels = layer.name === 'base/road-labels' || layer.spec?.group === 'roadLabels'
    if (isLabels) this.onLabels(layer.name, [])
    layer.status = {
      level: '',
      wanted: 0,
      loaded: 0,
      loading: 0,
      failed: 0,
      error: '',
      missing: false,
      settled: false
    }
    this._resolveWaiters(layer, {
      ok: false,
      cancelled: true,
      loaded: 0,
      failed: 0,
      error: 'cancelled',
      missing: false
    })
    this._scheduleStatus()
  }

  _tileUrl(layer, meta, level, tileId) {
    const tpl =
      meta?.template ||
      meta?.url ||
      meta?.url_template ||
      `/api/tiles/${layer.name}/{level}/{tile}`
    let url = String(tpl)
      .replaceAll('{layer}', layer.name)
      .replaceAll('{level}', encodeURIComponent(level))
      .replaceAll('{tile_id}', encodeURIComponent(tileId))
      .replaceAll('{tileId}', encodeURIComponent(tileId))
      .replaceAll('{tile}', encodeURIComponent(tileId))
    if (!url.startsWith('/api/') || url.startsWith('//')) {
      url = `/api/tiles/${layer.name}/${encodeURIComponent(level)}/${encodeURIComponent(tileId)}`
    }
    if (layer.version > 0) {
      url += `${url.includes('?') ? '&' : '?'}v=${layer.version}`
    }
    return url
  }

  _cacheKey(layerName, version, tileKey) {
    return `${layerName}@${version}|${tileKey}`
  }

  _inflightKey(jobOrLayer, tileKey, version) {
    if (typeof jobOrLayer === 'string') {
      return `${jobOrLayer}|${version}|${tileKey}`
    }
    return `${jobOrLayer.name}|${jobOrLayer.version}|${tileKey}`
  }

  _priority(name) {
    if (LAYER_PRIORITY[name] != null) return LAYER_PRIORITY[name]
    if (name.startsWith('census/')) return 45
    return 60
  }

  /** Recompute visible tiles for every active layer and start/stop loads. */
  sync(view, W, H) {
    if (this._destroyed) return
    if (!this.catalog || !view || !(view.scale > 0) || !(W > 0) || !(H > 0)) return
    this.lastView = {
      view: {
        cx: view.cx,
        cy: view.cy,
        scale: view.scale,
        rotation: Number.isFinite(view.rotation) ? view.rotation : 0
      },
      W,
      H
    }
    for (const layer of this.layers.values()) {
      if (!layer.active) continue
      this._syncLayer(layer, view, W, H)
    }
    this._pump()
    this._scheduleStatus()
    this._scheduleRetryIfNeeded()
  }

  _syncLayer(layer, view, W, H) {
    const meta = this.catalog?.layers?.[layer.name] || null
    const spec = layer.spec || tileLayerSpec(layer.name) || {}
    layer.spec = spec
    layer.lastSync = Date.now()
    layer.ext = meta?.ext || spec.ext || (spec.group === 'roadLabels' ? 'json' : 'bin')
    layer.kind = spec.kind != null ? spec.kind : meta?.kind != null ? Number(meta.kind) : null
    layer.mode = spec.mode || (layer.ext === 'json' ? null : inferMode(layer.kind))
    const isLabels = layer.name === 'base/road-labels' || spec.group === 'roadLabels' || layer.ext === 'json'

    if (!meta) {
      layer.wanted = new Map()
      const target = this.getTarget()
      if (target) {
        for (const key of [...layer.uploaded]) {
          try {
            target.removeTileBuffer(spec.group, key)
          } catch {
            // ignore
          }
        }
      }
      layer.uploaded.clear()
      layer.displayWanted = new Map()
      layer.displayLevel = ''
      layer.pendingLevel = ''
      layer.failed.clear()
      layer.queueKeys.clear()
      this.queue = this.queue.filter((j) => j.layerName !== layer.name)
      layer.status = {
        level: '',
        wanted: 0,
        loaded: 0,
        loading: 0,
        failed: 0,
        error: `tile layer “${layer.name}” unavailable`,
        missing: true,
        settled: true
      }
      if (isLabels) this.onLabels(layer.name, [])
      this._resolveWaiters(layer, {
        ok: false,
        loaded: 0,
        failed: 0,
        missing: true,
        error: layer.status.error
      })
      return
    }

    const result = computeLayerTiles(meta, this.catalog, view, W, H)
    const nextLevel = result.level || ''
    const wanted = new Map()
    for (const tile of result.tiles) {
      const url = this._tileUrl(layer, meta, tile.level, tile.id)
      const cacheKey = this._cacheKey(layer.name, layer.version, tile.key)
      wanted.set(tile.key, { ...tile, url, cacheKey })
    }

    // Stale-while-loading level switch: keep the currently displayed level's
    // buffers/labels on screen while a different level loads. New geometry is
    // uploaded only when every wanted tile for the target level is ready, and
    // the swap happens synchronously (old removed + new added before a frame)
    // so fills never double-draw or blank.
    if (!nextLevel) {
      layer.pendingLevel = ''
      layer.displayLevel = ''
      layer.displayWanted = new Map()
    } else if (layer.displayLevel && nextLevel !== layer.displayLevel) {
      layer.pendingLevel = nextLevel
    } else {
      layer.pendingLevel = ''
      layer.displayLevel = nextLevel
      layer.displayWanted = wanted
    }
    const keepDisplayed = !!layer.pendingLevel

    // Unload out-of-view WebGL buffers immediately (except while the old
    // higher-level tiles are being kept as the loading fallback).
    const target = this.getTarget()
    if (!keepDisplayed) {
      for (const key of [...layer.uploaded]) {
        if (!wanted.has(key)) {
          if (target) {
            try {
              target.removeTileBuffer(spec.group, key)
            } catch {
              // ignore
            }
          }
          layer.uploaded.delete(key)
        }
      }
    }
    for (const key of [...layer.failed.keys()]) {
      if (!wanted.has(key)) layer.failed.delete(key)
    }
    for (const key of [...layer.queueKeys]) {
      if (!wanted.has(key)) layer.queueKeys.delete(key)
    }
    this.queue = this.queue.filter(
      (j) => j.layerName !== layer.name || wanted.has(j.tileKey)
    )
    layer.wanted = wanted

    const now = Date.now()
    const toQueue = []
    for (const [key, tile] of wanted) {
      const cached = this.cache.get(tile.cacheKey)
      if (cached) {
        // Touch LRU order.
        this.cache.delete(tile.cacheKey)
        this.cache.set(tile.cacheKey, cached)
        if (cached.kind === 'empty' || layer.ext === 'json' || keepDisplayed) continue
        if (!layer.uploaded.has(key)) {
          const ok = this._upload(layer, key, cached.data)
          if (!ok) {
            layer.failed.set(key, {
              error: layer._uploadError || 'tile upload failed',
              at: Date.now(),
              attempts: 1
            })
            this._cacheDelete(tile.cacheKey)
          }
        }
        continue
      }
      if (layer.uploaded.has(key)) continue
      const fail = layer.failed.get(key)
      if (fail) {
        if ((fail.attempts || 1) >= TILE_RETRY_MAX) continue
        if (now - (fail.at || 0) < TILE_RETRY_MS) continue
      }
      const inKey = this._inflightKey(layer, key)
      if (this.inflight.has(inKey) || layer.queueKeys.has(key)) continue
      layer.queueKeys.add(key)
      toQueue.push({
        layerName: layer.name,
        layerVersion: layer.version,
        tileKey: key,
        cacheKey: tile.cacheKey,
        level: tile.level,
        tileId: tile.id,
        url: tile.url,
        ext: layer.ext,
        kind: layer.kind,
        mode: layer.mode,
        group: spec.group,
        priority: this._priority(layer.name),
        dist: tile.dist || 0,
        attempt: fail ? (fail.attempts || 1) + 1 : 1
      })
    }
    if (toQueue.length) {
      this.queue.push(...toQueue)
      this.queue.sort((a, b) => a.priority - b.priority || a.dist - b.dist)
    }
    layer.status = { ...layer.status, level: nextLevel, missing: false }
    this._maybeSwapDisplayed(layer)
    this._recomputeLayerStatus(layer)
  }

  /** Every tile wanted for the pending target level has data (or is legitimately
   *  empty) and can be swapped in without gaps. */
  _wantedTilesReady(layer) {
    if (!layer.wanted.size) return false
    for (const [key, tile] of layer.wanted) {
      if (layer.uploaded.has(key)) continue
      const cached = this.cache.get(tile.cacheKey)
      if (!cached) return false
      if (cached.kind === 'empty') continue
      if (layer.ext === 'json') {
        if (cached.kind !== 'json') return false
        continue
      }
      if (cached.kind !== 'bin' || !cached.data) return false
    }
    return true
  }

  /** Complete a deferred level switch atomically once all target tiles are
   *  loaded: upload the new geometry, drop the old fallback buffers, then
   *  publish the new labels. On failure roll back and keep showing the old
   *  level. */
  _maybeSwapDisplayed(layer) {
    if (!layer.active || !layer.pendingLevel) return false
    if (layer.pendingLevel !== (layer.status?.level || '')) return false
    if (!this._wantedTilesReady(layer)) return false
    const target = this.getTarget()
    const group = layer.spec?.group
    if (!target || !group) return false
    const wanted = layer.wanted
    const added = []
    if (layer.ext !== 'json') {
      for (const [key, tile] of wanted) {
        if (layer.uploaded.has(key)) continue
        const cached = this.cache.get(tile.cacheKey)
        if (!cached || cached.kind === 'empty') continue
        if (cached.kind !== 'bin') continue
        const ok = this._upload(layer, key, cached.data)
        if (!ok) {
          for (const nk of added) this._removeUpload(layer, nk)
          return false
        }
        added.push(key)
      }
    }
    for (const key of [...layer.uploaded]) {
      if (wanted.has(key)) continue
      try {
        target.removeTileBuffer(group, key)
      } catch {
        // ignore
      }
      layer.uploaded.delete(key)
    }
    layer.displayWanted = new Map(wanted)
    layer.displayLevel = layer.pendingLevel
    layer.pendingLevel = ''
    this._emitLabels(layer)
    return true
  }

  _markTileLoaded(layer, key) {
    // uploaded already tracks loaded geometry; nothing extra needed
    void layer
    void key
  }

  _upload(layer, tileKey, buffer) {
    const target = this.getTarget()
    if (!target) {
      layer._uploadError = 'map not ready'
      return false
    }
    try {
      target.setTileBuffer(layer.spec.group, tileKey, buffer, layer.kind, layer.mode)
      layer.uploaded.add(tileKey)
      layer._uploadError = ''
      return true
    } catch (err) {
      layer._uploadError = err?.message ? String(err.message) : String(err)
      return false
    }
  }

  _removeUpload(layer, key) {
    const target = this.getTarget()
    if (target && layer.spec?.group) {
      try {
        target.removeTileBuffer(layer.spec.group, key)
      } catch {
        // ignore
      }
    }
    layer.uploaded.delete(key)
  }

  _emitLabels(layer) {
    const isLabels =
      layer.name === 'base/road-labels' ||
      layer.spec?.group === 'roadLabels' ||
      layer.ext === 'json'
    if (!isLabels) return
    const labels = []
    for (const tile of layer.displayWanted.values()) {
      const entry = this.cache.get(tile.cacheKey)
      if (!entry || entry.kind !== 'json') continue
      const arr = Array.isArray(entry.data?.labels) ? entry.data.labels : []
      for (const l of arr) if (l) labels.push(l)
    }
    this.onLabels(layer.name, labels)
  }

  _recomputeLayerStatus(layer) {
    if (!layer.active) return
    const now = Date.now()
    let loaded = 0
    let loading = 0
    let failed = 0
    let err = ''
    let retryPending = false
    for (const [key, tile] of layer.wanted) {
      if (layer.uploaded.has(key)) {
        loaded++
        continue
      }
      const cached = this.cache.get(tile.cacheKey)
      if (cached) {
        if (cached.kind === 'empty' || layer.ext === 'json') {
          loaded++
          continue
        }
        // Cached geometry not uploaded yet (e.g. map target unavailable):
        // count as loading so waiters do not settle before upload.
        loading++
        continue
      }
      const fail = layer.failed.get(key)
      const inKey = this._inflightKey(layer, key)
      const queuedOrInflight = layer.queueKeys.has(key) || this.inflight.has(inKey)
      if (fail) {
        const attempts = fail.attempts || 1
        if (attempts >= TILE_RETRY_MAX) {
          failed++
          if (!err) err = fail.error || 'tile load failed'
          continue
        }
        loading++
        if (!queuedOrInflight) retryPending = true
        continue
      }
      loading++
      if (queuedOrInflight) continue
    }
    const missing = !!layer.status.missing
    const settled = !missing && loading === 0
    layer.status = {
      ...layer.status,
      wanted: layer.wanted.size,
      loaded,
      loading,
      failed,
      error: missing ? layer.status.error : err,
      settled
    }
    this._emitLabels(layer)
    if (settled) {
      this._resolveWaiters(layer, {
        ok: !missing && failed === 0,
        loaded,
        failed,
        missing,
        error: layer.status.error
      })
    }
    if (retryPending) this._scheduleRetryIfNeeded()
    this._scheduleStatus()
  }

  _scheduleRetryIfNeeded() {
    if (this._retryTimer || this._destroyed) return
    const now = Date.now()
    let soonest = Infinity
    for (const layer of this.layers.values()) {
      if (!layer.active) continue
      for (const [key, fail] of layer.failed) {
        if (!layer.wanted.has(key)) continue
        if ((fail.attempts || 1) >= TILE_RETRY_MAX) continue
        if (layer.queueKeys.has(key)) continue
        const inKey = this._inflightKey(layer, key)
        if (this.inflight.has(inKey)) continue
        soonest = Math.min(soonest, Math.max(250, TILE_RETRY_MS - (now - (fail.at || 0))))
      }
    }
    if (!Number.isFinite(soonest)) return
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null
      if (this._destroyed) return
      if (this.lastView) {
        this.sync(this.lastView.view, this.lastView.W, this.lastView.H)
      }
    }, soonest)
  }

  _jobValid(job) {
    const layer = this.layers.get(job.layerName)
    if (!layer || !layer.active) return false
    if (layer.version !== job.layerVersion) return false
    if (!layer.wanted.has(job.tileKey)) return false
    return true
  }

  _pump() {
    if (this._destroyed) return
    while (this.activeFetches < TILE_PARALLEL && this.queue.length) {
      let idx = -1
      for (let i = 0; i < this.queue.length; i++) {
        if (this._jobValid(this.queue[i])) {
          idx = i
          break
        }
      }
      if (idx < 0) {
        this.queue = []
        break
      }
      const job = this.queue.splice(idx, 1)[0]
      const layer = this.layers.get(job.layerName)
      layer.queueKeys.delete(job.tileKey)
      if (this.cache.has(job.cacheKey)) continue
      const inKey = `${job.layerName}|${job.layerVersion}|${job.tileKey}`
      if (this.inflight.has(inKey)) continue
      this.activeFetches++
      const task = this._fetchJob(job).finally(() => {
        this.activeFetches--
        this.inflight.delete(inKey)
        if (!this._destroyed) {
          this._pump()
          this._scheduleRetryIfNeeded()
        }
      })
      this.inflight.set(inKey, task)
    }
  }

  async _fetchJob(job) {
    const layer = this.layers.get(job.layerName)
    if (!layer) return
    try {
      const data = job.ext === 'json' ? await api.tileJSON(job.url) : await api.tileBinary(job.url)
      if (this._destroyed) return
      if (!layer.active || layer.version !== job.layerVersion) return
      if (job.ext === 'json') {
        if (!data || typeof data !== 'object') throw new Error('unexpected tile JSON')
      } else {
        if (!(data instanceof ArrayBuffer)) throw new Error('tile is not an ArrayBuffer')
        const info = parseSmcg(data)
        const expected = job.kind != null ? job.kind : layer.kind
        if (expected != null && info.kind !== expected) {
          throw new Error(`unexpected geometry kind ${info.kind} (expected ${expected})`)
        }
      }
      layer.failed.delete(job.tileKey)
      this._cachePut(layer, job, job.ext === 'json' ? 'json' : 'bin', data)
      if (layer.active && layer.version === job.layerVersion && layer.wanted.has(job.tileKey)) {
        if (job.ext !== 'json' && !layer.pendingLevel && !layer.uploaded.has(job.tileKey)) {
          const ok = this._upload(layer, job.tileKey, data)
          if (!ok) {
            layer.failed.set(job.tileKey, {
              error: layer._uploadError || 'tile upload failed',
              at: Date.now(),
              attempts: 1
            })
            this._cacheDelete(job.cacheKey)
          }
        }
      }
      this._maybeSwapDisplayed(layer)
      this._recomputeLayerStatus(layer)
    } catch (err) {
      if (this._destroyed) return
      if (!layer.active || layer.version !== job.layerVersion) return
      if (err?.status === 404) {
        // Missing/empty tiles are normal: cache an empty marker and count it
        // as loaded so the layer settles without retrying forever.
        layer.failed.delete(job.tileKey)
        this._cachePut(layer, job, 'empty', null)
        this._maybeSwapDisplayed(layer)
        this._recomputeLayerStatus(layer)
        return
      }
      const prev = layer.failed.get(job.tileKey)
      const attempts = Math.max(job.attempt || 1, prev ? (prev.attempts || 1) + 1 : 1)
      const errorText = err?.message ? String(err.message) : String(err)
      layer.failed.set(job.tileKey, { error: errorText, at: Date.now(), attempts })
      this._recomputeLayerStatus(layer)
    }
  }

  _cachePut(layer, job, kind, data) {
    const key = job.cacheKey
    const existing = this.cache.get(key)
    if (existing) {
      this.cache.delete(key)
      this.cacheBytes -= existing.bytes || 0
    } else if (this.cache.has(key)) {
      // unreachable
    }
    let bytes = 0
    if (data instanceof ArrayBuffer) bytes = data.byteLength
    else if (data && kind === 'json') {
      try {
        bytes = JSON.stringify(data).length
      } catch {
        bytes = 0
      }
    }
    const entry = {
      key,
      layerName: layer.name,
      version: job.layerVersion,
      tileKey: job.tileKey,
      level: job.level,
      tileId: job.tileId,
      kind,
      data,
      bytes
    }
    this.cache.set(key, entry)
    this.cacheBytes += bytes
    this._evictCache()
  }

  _cacheDelete(key) {
    const entry = this.cache.get(key)
    if (!entry) return
    this.cache.delete(key)
    this.cacheBytes -= entry.bytes || 0
  }

  _evictCache() {
    while (this.cache.size > TILE_CACHE_MAX || this.cacheBytes > TILE_CACHE_BYTES_MAX) {
      let evictKey = null
      for (const [key, entry] of this.cache) {
        const layer = this.layers.get(entry.layerName)
        const pinned =
          layer &&
          layer.active &&
          layer.version === entry.version &&
          (layer.wanted.has(entry.tileKey) ||
            (layer.displayWanted && layer.displayWanted.has(entry.tileKey)))
        if (!pinned) {
          evictKey = key
          break
        }
      }
      if (!evictKey) break
      const entry = this.cache.get(evictKey)
      this.cache.delete(evictKey)
      this.cacheBytes -= entry.bytes || 0
      const layer = this.layers.get(entry.layerName)
      if (layer && layer.version === entry.version && layer.uploaded.has(entry.tileKey)) {
        this._removeUpload(layer, entry.tileKey)
        this._recomputeLayerStatus(layer)
      }
    }
  }

  /** Clear failed markers for a layer and re-sync (manual retry path). */
  retryLayer(name) {
    const layer = this.layers.get(name)
    if (!layer) return false
    layer.failed.clear()
    layer.queueKeys.clear()
    this.queue = this.queue.filter((j) => j.layerName !== name)
    layer.status = { ...layer.status, error: '', failed: 0, settled: false }
    if (this.lastView && layer.active) {
      this.sync(this.lastView.view, this.lastView.W, this.lastView.H)
    } else {
      this._scheduleStatus()
    }
    return true
  }

  /** Invalidate cached + uploaded tiles for the given layers, bumping their
   *  cache-busting version (used after live refresh gets a new generation). */
  refreshLayers(names) {
    const set = new Set((names || []).map(String))
    if (!set.size) return
    for (const name of set) {
      const layer = this.layers.get(name)
      if (layer) {
        layer.version += 1
        layer.failed.clear()
        layer.queueKeys.clear()
        for (const key of [...layer.uploaded]) this._removeUpload(layer, key)
        layer.uploaded.clear()
        layer.wanted.clear()
        layer.displayWanted = new Map()
        layer.displayLevel = ''
        layer.pendingLevel = ''
        layer.status = {
          level: '',
          wanted: 0,
          loaded: 0,
          loading: 0,
          failed: 0,
          error: '',
          missing: false,
          settled: false
        }
      }
    }
    for (const key of [...this.cache.keys()]) {
      const entry = this.cache.get(key)
      if (set.has(entry.layerName)) {
        this.cache.delete(key)
        this.cacheBytes -= entry.bytes || 0
      }
    }
    this.queue = this.queue.filter((j) => !set.has(j.layerName))
    this._scheduleStatus()
    if (this.lastView) {
      for (const name of set) {
        const layer = this.layers.get(name)
        if (layer && layer.active) {
          this._syncLayer(layer, this.lastView.view, this.lastView.W, this.lastView.H)
        }
      }
      this._pump()
    }
  }

  /** Resolve when every wanted tile for a layer has loaded (or exhausted its
   *  retries / failed). Resolves immediately if already settled. */
  waitForLayer(name, { timeoutMs = 15000 } = {}) {
    const layer = this.layers.get(name)
    if (!layer) {
      return Promise.resolve({
        ok: false,
        loaded: 0,
        failed: 0,
        missing: true,
        error: 'layer not registered'
      })
    }
    if (!layer.active) {
      return Promise.resolve({
        ok: false,
        cancelled: true,
        loaded: 0,
        failed: 0,
        error: 'cancelled'
      })
    }
    if (layer.lastSync > 0 && layer.status.settled) {
      return Promise.resolve({
        ok: !layer.status.missing && layer.status.failed === 0,
        loaded: layer.status.loaded,
        failed: layer.status.failed,
        missing: !!layer.status.missing,
        error: layer.status.error
      })
    }
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null }
      waiter.timer = setTimeout(() => {
        const i = layer.waiters.indexOf(waiter)
        if (i >= 0) layer.waiters.splice(i, 1)
        resolve({
          ok: false,
          timedOut: true,
          loaded: layer.status?.loaded || 0,
          failed: layer.status?.failed || 0,
          missing: !!layer.status?.missing,
          error: layer.status?.error || 'tile load timed out'
        })
      }, timeoutMs)
      layer.waiters.push(waiter)
    })
  }

  _resolveWaiters(layer, result) {
    if (!layer.waiters.length) return
    const waiters = layer.waiters
    layer.waiters = []
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(result)
    }
  }

  getStatus() {
    const layers = {}
    let active = 0
    let loading = 0
    let failed = 0
    let loaded = 0
    let error = ''
    for (const layer of this.layers.values()) {
      if (!layer.active) continue
      active++
      const s = layer.status || {}
      const copy = {
        level: s.level || '',
        wanted: s.wanted || 0,
        loaded: s.loaded || 0,
        loading: s.loading || 0,
        failed: s.failed || 0,
        error: s.error || '',
        missing: !!s.missing,
        settled: !!s.settled
      }
      layers[layer.name] = copy
      loading += copy.loading
      failed += copy.failed
      loaded += copy.loaded
      if (copy.error && !error) error = copy.error
    }
    return {
      ready: !!this.catalog,
      catalogError: this.catalogError || '',
      generatedAt: this.generatedAt,
      active,
      loading,
      failed,
      loaded,
      error,
      layers
    }
  }

  _scheduleStatus() {
    if (this._statusScheduled || this._destroyed) return
    this._statusScheduled = true
    Promise.resolve().then(() => {
      this._statusScheduled = false
      if (!this._destroyed) this.onStatus(this.getStatus())
    })
  }

  destroy() {
    this._destroyed = true
    if (this._retryTimer) clearTimeout(this._retryTimer)
    this._retryTimer = null
    for (const layer of this.layers.values()) {
      for (const waiter of layer.waiters) clearTimeout(waiter.timer)
      layer.waiters = []
    }
    this.cache.clear()
    this.cacheBytes = 0
    this.queue = []
    this.inflight.clear()
  }
}
