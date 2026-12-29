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

// Contract level order / groups (Addendum 27). `da` is included only when the
// manifest advertises it (dissemination areas / blocks are optional).
export const CENSUS_LEVEL_GROUPS = [
  { name: 'Administrative', ids: ['pr', 'cd', 'csd'] },
  { name: 'Statistical', ids: ['er', 'car', 'ccs', 'ada', 'da'] },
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
  fed: { name: 'Federal electoral districts (2023)', short: 'Federal electoral districts (2023)', group: 'Federal' }
}

export const CENSUS_FALLBACK_LEVELS = CENSUS_LEVEL_GROUPS.flatMap((g) =>
  g.ids.filter((id) => id !== 'da').map((id) => ({
    id,
    name: CENSUS_LEVEL_INFO[id].name,
    group: g.name,
    count: null
  }))
)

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
 *  the contract order; unknown manifest levels are appended to their manifest
 *  group (or Statistical) so a future level still surfaces. */
export function censusLevelGroups(levels = []) {
  const list = Array.isArray(levels) && levels.length ? levels : CENSUS_FALLBACK_LEVELS
  const byId = new Map(list.filter((l) => l && l.id).map((l) => [l.id, l]))
  const used = new Set()
  const groups = []
  for (const def of CENSUS_LEVEL_GROUPS) {
    const items = []
    for (const id of def.ids) {
      const lv = byId.get(id)
      if (!lv) continue
      used.add(id)
      items.push({
        id,
        name: censusLevelName(id, list),
        short: censusLevelShort(id, list),
        group: def.name,
        count: Number.isFinite(Number(lv.count)) ? Number(lv.count) : null,
        description: lv.description || ''
      })
    }
    if (items.length) groups.push({ name: def.name, levels: items })
  }
  const extras = list.filter((l) => l && l.id && !used.has(l.id))
  for (const lv of extras) {
    const gname = String(lv.group || CENSUS_LEVEL_INFO[lv.id]?.group || 'Statistical')
    let g = groups.find((x) => x.name === gname)
    if (!g) {
      g = { name: gname, levels: [] }
      groups.push(g)
    }
    g.levels.push({
      id: lv.id,
      name: censusLevelName(lv.id, list),
      short: censusLevelShort(lv.id, list),
      group: gname,
      count: Number.isFinite(Number(lv.count)) ? Number(lv.count) : null,
      description: lv.description || ''
    })
  }
  return groups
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
  else if (level) parts.push(censusLevelShort(level))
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
