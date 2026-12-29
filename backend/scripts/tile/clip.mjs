// Spatial assignment + clipping of SMCG sources into region (4x4) and
// coverage-limited city (30 km) tile sinks.

import {
  MAP_EXTENT,
  REGION_GRID,
  REGION_DX,
  REGION_DY,
  CITY_ORIGIN,
  CITY_TILE_M,
  LINE_MARGIN_M,
  regionCellBBox,
  cityCellBBox,
} from './constants.mjs'
import {
  ByteSink,
  appendClippedSegment,
  appendClippedTriangle,
} from './smcg.mjs'

export function makeRegionGrid() {
  const cells = new Array(REGION_GRID * REGION_GRID)
  for (let iy = 0; iy < REGION_GRID; iy++) {
    for (let ix = 0; ix < REGION_GRID; ix++) {
      cells[iy * REGION_GRID + ix] = {
        ix,
        iy,
        id: `r${ix}_${iy}`,
        bbox: regionCellBBox(ix, iy),
      }
    }
  }
  return {
    grid: REGION_GRID,
    minx: MAP_EXTENT[0],
    miny: MAP_EXTENT[1],
    maxx: MAP_EXTENT[2],
    maxy: MAP_EXTENT[3],
    dx: REGION_DX,
    dy: REGION_DY,
    cells,
  }
}

// Build the city grid restricted to cells whose bbox intersects any expanded
// city coverage box from the catalog coverage list.
export function makeCityGrid(coverage) {
  const [ox, oy] = CITY_ORIGIN
  const tm = CITY_TILE_M
  const cellMap = new Map()
  const cellList = []
  const coverages = []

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
        const key = `${ix}_${iy}`
        if (!cellMap.has(key)) {
          const cell = {
            ix,
            iy,
            id: `c${ix}_${iy}`,
            bbox: cityCellBBox(ix, iy),
            idx: cellList.length,
          }
          cellMap.set(key, cell)
          cellList.push(cell)
        }
      }
    }
    coverages.push({
      id: cov.id,
      bbox: b,
      ix0,
      ix1,
      iy0,
      iy1,
    })
  }

  let ixMin = Infinity
  let ixMax = -Infinity
  let iyMin = Infinity
  let iyMax = -Infinity
  for (const c of cellList) {
    if (c.ix < ixMin) ixMin = c.ix
    if (c.ix > ixMax) ixMax = c.ix
    if (c.iy < iyMin) iyMin = c.iy
    if (c.iy > iyMax) iyMax = c.iy
  }
  const width = cellList.length ? ixMax - ixMin + 1 : 0
  const height = cellList.length ? iyMax - iyMin + 1 : 0
  const lookup = new Int32Array(width * height).fill(-1)
  for (const c of cellList) {
    lookup[(c.iy - iyMin) * width + (c.ix - ixMin)] = c.idx
  }

  return {
    ox,
    oy,
    tile_m: tm,
    coverages,
    cellMap,
    cellList,
    ixMin,
    ixMax,
    iyMin,
    iyMax,
    width,
    height,
    lookup,
    stamp: new Uint32Array(cellList.length),
    stampCounter: 0,
  }
}

function regionEntry(tileMaps, grid, ix, iy) {
  const cell = grid.cells[iy * grid.grid + ix]
  let e = tileMaps.region.get(cell.id)
  if (!e) {
    e = { tileId: cell.id, ix, iy, bbox: cell.bbox, sink: new ByteSink() }
    tileMaps.region.set(cell.id, e)
  }
  return e
}

function cityEntry(tileMaps, cell) {
  let e = tileMaps.city.get(cell.id)
  if (!e) {
    e = { tileId: cell.id, ix: cell.ix, iy: cell.iy, bbox: cell.bbox, sink: new ByteSink() }
    tileMaps.city.set(cell.id, e)
  }
  return e
}

// Clip one SMCG source into region and/or city tile sinks. All geometry gets
// the source's kind/colours; no primitive is retained unless it contributes
// non-degenerate output to a tile.
export function clipSourceToTiles(src, mode, targets, tileMaps, grids, stats = null) {
  const doRegion = !!targets.region
  const doCity = !!targets.city
  if (!doRegion && !doCity) return

  const buf = src.buf
  const floats = src.floats
  const count = src.count
  const kind = src.kind

  const region = grids.region
  const city = grids.city
  const margin = LINE_MARGIN_M

  if (mode === 'lines') {
    if (count % 2 !== 0) {
      throw new Error(`${src.name}: line buffer has odd vertex count ${count}`)
    }
    const rMinX = region.minx
    const rMinY = region.miny
    const rMaxX = region.maxx
    const rMaxY = region.maxy
    const rdx = region.dx
    const rdy = region.dy
    const gridN = region.grid
    const cells = region.cells

    const cg = city
    const ox = cg.ox
    const oy = cg.oy
    const tm = cg.tile_m
    const coverages = cg.coverages
    const cellList = cg.cellList
    const lookup = cg.lookup
    const stamp = cg.stamp
    const cixMin = cg.ixMin
    const ciyMin = cg.iyMin
    const cwidth = cg.width
    const cheight = cg.height

    for (let i = 0; i < count; i += 2) {
      const o0 = i * 3
      const o1 = o0 + 3
      const ax = floats[o0]
      const ay = floats[o0 + 1]
      const bx = floats[o1]
      const by = floats[o1 + 1]
      let aminx, amaxx, aminy, amaxy
      if (ax < bx) {
        aminx = ax
        amaxx = bx
      } else {
        aminx = bx
        amaxx = ax
      }
      if (ay < by) {
        aminy = ay
        amaxy = by
      } else {
        aminy = by
        amaxy = ay
      }

      const ba0 = 16 + i * 12
      const ba1 = ba0 + 12
      const ar = buf[ba0 + 8]
      const ag = buf[ba0 + 9]
      const ab = buf[ba0 + 10]
      const aa = buf[ba0 + 11]
      const br = buf[ba1 + 8]
      const bg = buf[ba1 + 9]
      const bb = buf[ba1 + 10]
      const ba = buf[ba1 + 11]

      if (doRegion) {
        if (amaxx >= rMinX && aminx <= rMaxX && amaxy >= rMinY && aminy <= rMaxY) {
          let ix0 = Math.floor((aminx - rMinX) / rdx)
          let ix1 = Math.floor((amaxx - rMinX) / rdx)
          let iy0 = Math.floor((aminy - rMinY) / rdy)
          let iy1 = Math.floor((amaxy - rMinY) / rdy)
          if (ix0 < 0) ix0 = 0
          else if (ix0 >= gridN) ix0 = gridN - 1
          if (ix1 < 0) ix1 = 0
          else if (ix1 >= gridN) ix1 = gridN - 1
          if (iy0 < 0) iy0 = 0
          else if (iy0 >= gridN) iy0 = gridN - 1
          if (iy1 < 0) iy1 = 0
          else if (iy1 >= gridN) iy1 = gridN - 1
          for (let iy = iy0; iy <= iy1; iy++) {
            for (let ix = ix0; ix <= ix1; ix++) {
              const e = regionEntry(tileMaps, region, ix, iy)
              const b = e.bbox
              appendClippedSegment(
                e.sink,
                ax, ay, ar, ag, ab, aa,
                bx, by, br, bg, bb, ba,
                b[0] - margin, b[1] - margin, b[2] + margin, b[3] + margin,
              )
            }
          }
        }
      }

      if (doCity && cellList.length > 0) {
        // Fast reject against the union of coverage boxes (8 boxes).
        let intersectsCoverage = false
        for (let ci = 0; ci < coverages.length; ci++) {
          const cb = coverages[ci].bbox
          if (amaxx >= cb[0] && aminx <= cb[2] && amaxy >= cb[1] && aminy <= cb[3]) {
            intersectsCoverage = true
            break
          }
        }
        if (intersectsCoverage) {
          cg.stampCounter += 1
          if (cg.stampCounter >= 0xffffffff) {
            stamp.fill(0)
            cg.stampCounter = 1
          }
          const stampVal = cg.stampCounter
          for (let ci = 0; ci < coverages.length; ci++) {
            const cov = coverages[ci]
            const cb = cov.bbox
            if (amaxx < cb[0] || aminx > cb[2] || amaxy < cb[1] || aminy > cb[3]) continue
            const loX = aminx > cb[0] ? aminx : cb[0]
            const hiX = amaxx < cb[2] ? amaxx : cb[2]
            const loY = aminy > cb[1] ? aminy : cb[1]
            const hiY = amaxy < cb[3] ? amaxy : cb[3]
            let ix0 = Math.floor((loX - ox) / tm)
            let ix1 = Math.floor((hiX - ox) / tm)
            let iy0 = Math.floor((loY - oy) / tm)
            let iy1 = Math.floor((hiY - oy) / tm)
            if (ix0 < cov.ix0) ix0 = cov.ix0
            if (ix1 > cov.ix1) ix1 = cov.ix1
            if (iy0 < cov.iy0) iy0 = cov.iy0
            if (iy1 > cov.iy1) iy1 = cov.iy1
            for (let iy = iy0; iy <= iy1; iy++) {
              const ly = iy - ciyMin
              if (ly < 0 || ly >= cheight) continue
              for (let ix = ix0; ix <= ix1; ix++) {
                const lx = ix - cixMin
                if (lx < 0 || lx >= cwidth) continue
                const idx = lookup[ly * cwidth + lx]
                if (idx < 0) continue
                if (stamp[idx] === stampVal) continue
                stamp[idx] = stampVal
                const cell = cellList[idx]
                const b = cell.bbox
                if (amaxx < b[0] || aminx > b[2] || amaxy < b[1] || aminy > b[3]) continue
                  const e = cityEntry(tileMaps, cell)
                appendClippedSegment(
                  e.sink,
                  ax, ay, ar, ag, ab, aa,
                  bx, by, br, bg, bb, ba,
                  b[0] - margin, b[1] - margin, b[2] + margin, b[3] + margin,
                )
              }
            }
          }
        }
      }
    }
  } else if (mode === 'triangles') {
    if (count % 3 !== 0) {
      throw new Error(`${src.name}: triangle buffer vertex count ${count} is not a multiple of 3`)
    }
    const rMinX = region.minx
    const rMinY = region.miny
    const rMaxX = region.maxx
    const rMaxY = region.maxy
    const rdx = region.dx
    const rdy = region.dy
    const gridN = region.grid

    const cg = city
    const ox = cg.ox
    const oy = cg.oy
    const tm = cg.tile_m
    const coverages = cg.coverages
    const cellList = cg.cellList
    const lookup = cg.lookup
    const stamp = cg.stamp
    const cixMin = cg.ixMin
    const ciyMin = cg.iyMin
    const cwidth = cg.width
    const cheight = cg.height

    for (let i = 0; i < count; i += 3) {
      const o0 = i * 3
      const o1 = o0 + 3
      const o2 = o0 + 6
      const ax = floats[o0]
      const ay = floats[o0 + 1]
      const bx = floats[o1]
      const by = floats[o1 + 1]
      const cx = floats[o2]
      const cy = floats[o2 + 1]
      let aminx = ax < bx ? ax : bx
      if (cx < aminx) aminx = cx
      let amaxx = ax > bx ? ax : bx
      if (cx > amaxx) amaxx = cx
      let aminy = ay < by ? ay : by
      if (cy < aminy) aminy = cy
      let amaxy = ay > by ? ay : by
      if (cy > amaxy) amaxy = cy

      const b0 = 16 + i * 12
      const b1 = b0 + 12
      const b2 = b0 + 24
      const ar = buf[b0 + 8]
      const ag = buf[b0 + 9]
      const ab = buf[b0 + 10]
      const aa = buf[b0 + 11]
      const br = buf[b1 + 8]
      const bg = buf[b1 + 9]
      const bb = buf[b1 + 10]
      const ba = buf[b1 + 11]
      const cr = buf[b2 + 8]
      const cg_ = buf[b2 + 9]
      const cb_ = buf[b2 + 10]
      const ca = buf[b2 + 11]

      if (doRegion) {
        if (amaxx >= rMinX && aminx <= rMaxX && amaxy >= rMinY && aminy <= rMaxY) {
          let ix0 = Math.floor((aminx - rMinX) / rdx)
          let ix1 = Math.floor((amaxx - rMinX) / rdx)
          let iy0 = Math.floor((aminy - rMinY) / rdy)
          let iy1 = Math.floor((amaxy - rMinY) / rdy)
          if (ix0 < 0) ix0 = 0
          else if (ix0 >= gridN) ix0 = gridN - 1
          if (ix1 < 0) ix1 = 0
          else if (ix1 >= gridN) ix1 = gridN - 1
          if (iy0 < 0) iy0 = 0
          else if (iy0 >= gridN) iy0 = gridN - 1
          if (iy1 < 0) iy1 = 0
          else if (iy1 >= gridN) iy1 = gridN - 1
          for (let iy = iy0; iy <= iy1; iy++) {
            for (let ix = ix0; ix <= ix1; ix++) {
              const e = regionEntry(tileMaps, region, ix, iy)
              const b = e.bbox
              appendClippedTriangle(
                e.sink,
                ax, ay, ar, ag, ab, aa,
                bx, by, br, bg, bb, ba,
                cx, cy, cr, cg_, cb_, ca,
                b[0], b[1], b[2], b[3],
              )
            }
          }
        }
      }

      if (doCity && cellList.length > 0) {
        let intersectsCoverage = false
        for (let ci = 0; ci < coverages.length; ci++) {
          const cb = coverages[ci].bbox
          if (amaxx >= cb[0] && aminx <= cb[2] && amaxy >= cb[1] && aminy <= cb[3]) {
            intersectsCoverage = true
            break
          }
        }
        if (intersectsCoverage) {
          cg.stampCounter += 1
          if (cg.stampCounter >= 0xffffffff) {
            stamp.fill(0)
            cg.stampCounter = 1
          }
          const stampVal = cg.stampCounter
          for (let ci = 0; ci < coverages.length; ci++) {
            const cov = coverages[ci]
            const cb = cov.bbox
            if (amaxx < cb[0] || aminx > cb[2] || amaxy < cb[1] || aminy > cb[3]) continue
            const loX = aminx > cb[0] ? aminx : cb[0]
            const hiX = amaxx < cb[2] ? amaxx : cb[2]
            const loY = aminy > cb[1] ? aminy : cb[1]
            const hiY = amaxy < cb[3] ? amaxy : cb[3]
            let ix0 = Math.floor((loX - ox) / tm)
            let ix1 = Math.floor((hiX - ox) / tm)
            let iy0 = Math.floor((loY - oy) / tm)
            let iy1 = Math.floor((hiY - oy) / tm)
            if (ix0 < cov.ix0) ix0 = cov.ix0
            if (ix1 > cov.ix1) ix1 = cov.ix1
            if (iy0 < cov.iy0) iy0 = cov.iy0
            if (iy1 > cov.iy1) iy1 = cov.iy1
            for (let iy = iy0; iy <= iy1; iy++) {
              const ly = iy - ciyMin
              if (ly < 0 || ly >= cheight) continue
              for (let ix = ix0; ix <= ix1; ix++) {
                const lx = ix - cixMin
                if (lx < 0 || lx >= cwidth) continue
                const idx = lookup[ly * cwidth + lx]
                if (idx < 0) continue
                if (stamp[idx] === stampVal) continue
                stamp[idx] = stampVal
                const cell = cellList[idx]
                const b = cell.bbox
                if (amaxx < b[0] || aminx > b[2] || amaxy < b[1] || aminy > b[3]) continue
                  const e = cityEntry(tileMaps, cell)
                appendClippedTriangle(
                  e.sink,
                  ax, ay, ar, ag, ab, aa,
                  bx, by, br, bg, bb, ba,
                  cx, cy, cr, cg_, cb_, ca,
                  b[0], b[1], b[2], b[3],
                )
              }
            }
          }
        }
      }
    }
  } else {
    throw new Error(`clipSourceToTiles: unknown mode ${mode}`)
  }

  if (stats) {
    stats.primitives = (stats.primitives || 0) + (mode === 'triangles' ? count / 3 : count / 2)
  }
}
