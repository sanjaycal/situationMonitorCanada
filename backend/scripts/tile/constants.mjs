// Shared tile-scheme constants (Addendum 31 of CONTRACT.md).
// Map space is the app's origin-relative Elections Canada 2025 LCC projection
// in metres; every value here is a map-space coordinate/parameter.

export const MAP_EXTENT = [-2680477.51, -2712066.03, 2680477.61, 2712065.85]

export const REGION_GRID = 4
export const REGION_DX = (MAP_EXTENT[2] - MAP_EXTENT[0]) / REGION_GRID
export const REGION_DY = (MAP_EXTENT[3] - MAP_EXTENT[1]) / REGION_GRID

export const CITY_ORIGIN = [-2700000, -2800000]
export const CITY_TILE_M = 30000
// City coverage is each city-water map_bbox expanded by this many map metres.
export const CITY_COVERAGE_PAD_M = 45000

export const LEVEL_ORDER = ['country', 'region', 'city']

// Line segments are clipped to the tile bbox expanded by this small margin so
// strokes crossing a tile seam do not end in a visible gap. Fills/triangles
// are clipped to the exact tile rect.
export const LINE_MARGIN_M = 250

export const MIN_SEG_LEN_M = 0.01
export const MIN_TRI_AREA_M2 = 1e-4

export function regionCellBBox(ix, iy) {
  const minx = MAP_EXTENT[0] + ix * REGION_DX
  const miny = MAP_EXTENT[1] + iy * REGION_DY
  return [minx, miny, minx + REGION_DX, miny + REGION_DY]
}

export function cityCellBBox(ix, iy) {
  const minx = CITY_ORIGIN[0] + ix * CITY_TILE_M
  const miny = CITY_ORIGIN[1] + iy * CITY_TILE_M
  return [minx, miny, minx + CITY_TILE_M, miny + CITY_TILE_M]
}

export function expandCityCoverage(cities, pad = CITY_COVERAGE_PAD_M) {
  const round1 = (v) => Math.round(v * 10) / 10
  return cities.map((c) => {
    const b = c.map_bbox
    return {
      id: c.id,
      bbox: [round1(b[0] - pad), round1(b[1] - pad), round1(b[2] + pad), round1(b[3] + pad)],
    }
  })
}

export function forEachCoveredCityCell(coverage, fn) {
  const [ox, oy] = CITY_ORIGIN
  const tm = CITY_TILE_M
  for (const cov of coverage) {
    const b = cov.bbox
    const ix0 = Math.floor((b[0] - ox) / tm)
    const ix1 = Math.floor((b[2] - ox) / tm)
    const iy0 = Math.floor((b[1] - oy) / tm)
    const iy1 = Math.floor((b[3] - oy) / tm)
    for (let ix = ix0; ix <= ix1; ix++) {
      const x0 = ox + ix * tm
      const x1 = x0 + tm
      if (x1 < b[0] || x0 > b[2]) continue
      for (let iy = iy0; iy <= iy1; iy++) {
        const y0 = oy + iy * tm
        const y1 = y0 + tm
        if (y1 < b[1] || y0 > b[3]) continue
        fn(ix, iy)
      }
    }
  }
}
