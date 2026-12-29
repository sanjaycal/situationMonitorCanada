// 2026 Census boundary helpers: level metadata/grouping, feature labels,
// land-area formatting, client-side search and ring bounding boxes.

export const CENSUS_YEAR = 2026
export const CENSUS_DEFAULT_LEVEL = 'cd'
export const CENSUS_DATASET_URL =
  'https://www12.statcan.gc.ca/census-recensement/2026/geo/sip-pis/boundary-limites/index2026-eng.cfm?year=26'
export const CENSUS_OPEN_DATA_URL =
  'https://open.canada.ca/data/en/dataset/edf21f3a-33c2-4602-9694-d6e1361692a9'
export const CENSUS_LICENCE = 'Open Government Licence – Canada'
export const CENSUS_LICENCE_URL = 'https://open.canada.ca/en/open-government-licence-canada'

// Contract group order (Addenda 27–28). Chips are built dynamically from the
// manifest levels in manifest order within each group (all 10 released 2026
// Census levels when the manifest lists them, including DA and tiled DB).
export const CENSUS_LEVEL_GROUPS = [
  { name: 'Administrative', ids: ['pr', 'cd', 'csd'] },
  { name: 'Statistical', ids: ['car', 'er', 'ccs', 'ada', 'da', 'db'] },
  { name: 'Federal', ids: ['fed'] }
]

export const CENSUS_LEVEL_INFO = {
  pr: { name: 'Provinces and territories', short: 'Provinces & territories', group: 'Administrative' },
  cd: { name: 'Census divisions', short: 'Census divisions', group: 'Administrative' },
  csd: { name: 'Census subdivisions', short: 'Census subdivisions', group: 'Administrative' },
  er: { name: 'Economic regions', short: 'Economic regions', group: 'Statistical' },
  car: { name: 'Census agricultural regions', short: 'Census agricultural regions', group: 'Statistical' },
  ccs: { name: 'Census consolidated subdivisions', short: 'Census consolidated subdivisions', group: 'Statistical' },
  ada: { name: 'Aggregate dissemination areas', short: 'Aggregate dissemination areas', group: 'Statistical' },
  da: { name: 'Dissemination areas', short: 'Dissemination areas', group: 'Statistical' },
  db: { name: 'Dissemination blocks', short: 'Dissemination blocks', group: 'Statistical' },
  fed: { name: 'Federal electoral districts (2023)', short: 'Federal electoral districts (2023)', group: 'Federal' }
}

// Singular feature type labels used when a feature record has no `type`
// (e.g. DA / DB / ADA records carry only name/uid/dguid/province/land area).
export const CENSUS_LEVEL_TYPE = {
  pr: 'Province / territory',
  car: 'Census agricultural region',
  er: 'Economic region',
  fed: 'Federal electoral district',
  cd: 'Census division',
  ccs: 'Census consolidated subdivision',
  csd: 'Census subdivision',
  ada: 'Aggregate dissemination area',
  da: 'Dissemination area',
  db: 'Dissemination block'
}

export const CENSUS_FALLBACK_LEVELS = CENSUS_LEVEL_GROUPS.flatMap((g) =>
  g.ids.map((id) => ({
    id,
    name: CENSUS_LEVEL_INFO[id].name,
    group: g.name,
    count: null
  }))
)

/** True when the manifest marks this level as tiled (DB, or DA if tiled).
 *  DB is always tiled per contract, even before the manifest has loaded. */
export function censusLevelIsTiled(id, levels = []) {
  const hit = Array.isArray(levels) ? levels.find((l) => l && l.id === id) : null
  if (hit) return hit.tiled === true || hit.tiled === 'true'
  return id === 'db'
}

/** Level label from the manifest (falling back to the contract names). */
export function censusLevelName(id, levels = []) {
  const hit = Array.isArray(levels) ? levels.find((l) => l && l.id === id) : null
  // Known contract levels keep the canonical UI label (e.g. the manifest's
  // "Federal electoral districts" is shown as "Federal electoral districts (2023)").
  return CENSUS_LEVEL_INFO[id]?.name || hit?.name || String(id || '').toUpperCase()
}

export function censusLevelShort(id, levels = []) {
  const hit = Array.isArray(levels) ? levels.find((l) => l && l.id === id) : null
  return CENSUS_LEVEL_INFO[id]?.short || hit?.name || String(id || '').toUpperCase()
}

/** Group manifest levels into Administrative / Statistical / Federal chips in
 *  the contract group order, preserving the manifest order of levels within
 *  each group. Every level in the manifest is shown (10 released levels incl.
 *  DA and DB); unknown manifest levels are placed in their manifest group (or
 *  Statistical) so future levels still surface. When the manifest is not loaded
 *  yet the static 10-level fallback is returned. */
export function censusLevelGroups(levels = []) {
  const list = Array.isArray(levels) && levels.length ? levels : CENSUS_FALLBACK_LEVELS
  const order = CENSUS_LEVEL_GROUPS.map((g) => g.name)
  const groups = new Map()
  const seen = new Set()
  for (const lv of list) {
    if (!lv || !lv.id || seen.has(lv.id)) continue
    seen.add(lv.id)
    const gname = CENSUS_LEVEL_INFO[lv.id]?.group || String(lv.group || 'Statistical')
    if (!groups.has(gname)) {
      groups.set(gname, { name: gname, levels: [] })
      if (!order.includes(gname)) order.push(gname)
    }
    groups.get(gname).levels.push({
      id: lv.id,
      name: censusLevelName(lv.id, list),
      short: censusLevelShort(lv.id, list),
      group: gname,
      count: Number.isFinite(Number(lv.count)) ? Number(lv.count) : null,
      description: lv.description || ''
    })
  }
  return order.map((n) => groups.get(n)).filter(Boolean)
}

/** Human display name for a census feature (falls back to UID for unnamed
 *  levels such as aggregate dissemination areas). */
export function featureDisplayName(feature, level = '') {
  if (!feature) return level ? String(level).toUpperCase() : 'Census feature'
  const name = String(feature.name || '').trim()
  if (name) return name
  const uid = feature.uid != null ? String(feature.uid) : ''
  if (uid) return `${String(level || '').toUpperCase()} ${uid}`.trim()
  return feature.dguid ? String(feature.dguid) : 'Census feature'
}

/** Secondary feature line (type · province) used by tooltip / cards / search. */
export function featureSubtitle(feature, level = '') {
  if (!feature) return ''
  const parts = []
  const type = String(feature.type || '').trim()
  if (type) parts.push(type)
  else if (level) parts.push(CENSUS_LEVEL_TYPE[level] || censusLevelShort(level))
  if (feature.province) parts.push(String(feature.province))
  return parts.join(' · ')
}

/** Land area in km² from the manifest's land_area_m2. */
export function formatLandAreaKm2(m2) {
  const n = Number(m2)
  if (!Number.isFinite(n) || n < 0) return '—'
  const km2 = n / 1e6
  let s
  if (km2 >= 100) s = Math.round(km2).toLocaleString('en-CA')
  else if (km2 >= 1) s = km2.toFixed(1)
  else s = km2.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
  return `${s} km²`
}

function featureHaystack(f, level) {
  return [
    featureDisplayName(f, level),
    f?.name,
    f?.name_fr,
    f?.uid,
    f?.dguid,
    f?.type,
    f?.province
  ]
    .filter((v) => v != null && v !== '')
    .join(' ')
    .toLowerCase()
}

/** Filter the level's feature list by free text (name / French name / UID /
 *  DGUID / type / province). Returns `{ total, results:[{ index, feature }] }`
 *  capped at `limit` matches, preserving manifest order. */
export function searchCensusFeatures(features, query, level = '', limit = 80) {
  const list = Array.isArray(features) ? features : []
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return { total: 0, results: [] }
  const tokens = q.split(/\s+/).filter(Boolean)
  const results = []
  let total = 0
  for (let i = 0; i < list.length; i++) {
    const f = list[i]
    if (!f) continue
    const hay = featureHaystack(f, level)
    let ok = true
    for (const t of tokens) {
      if (!hay.includes(t)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    total++
    if (results.length < limit) results.push({ index: i, feature: f })
  }
  return { total, results }
}

/** Bounding box [minx, miny, maxx, maxy] of a set of map-space rings. */
export function ringsBbox(rings) {
  if (!Array.isArray(rings) || !rings.length) return null
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const ring of rings) {
    if (!Array.isArray(ring)) continue
    for (const p of ring) {
      if (!Array.isArray(p)) continue
      const x = Number(p[0])
      const y = Number(p[1])
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  return x0 <= x1 && y0 <= y1 ? [x0, y0, x1, y1] : null
}
