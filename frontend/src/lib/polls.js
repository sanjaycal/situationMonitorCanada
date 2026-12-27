// Poll hit-testing for the hover tooltip. Poll entries from
// /api/elections/<eid>/polls/<ed> are in poll-local space: subtract the poll
// doc's `center` from a map-space point before testing.

/** Even-odd point-in-polygon over rings of [x, y] pairs (open rings; holes
 *  and disjoint polygons both work because every ring flips the parity). */
export function pointInRings(x, y, rings) {
  let inside = false
  if (!Array.isArray(rings)) return false
  for (const ring of rings) {
    if (!Array.isArray(ring)) continue
    const n = ring.length
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = ring[i]
      const b = ring[j]
      if (!a || !b) continue
      const xi = a[0]
      const yi = a[1]
      const xj = b[0]
      const yj = b[1]
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside
      }
    }
  }
  return inside
}

/**
 * Which poll contains the map-space point (wx, wy). Bbox prefilter + even-odd
 * point-in-polygon on poll-local coordinates. If several polls match, the last
 * one in document order (the one drawn on top) wins.
 */
export function pollAt(polls, centerX, centerY, wx, wy) {
  if (!Array.isArray(polls) || !polls.length) return null
  const lx = wx - centerX
  const ly = wy - centerY
  let hit = null
  for (const poll of polls) {
    const b = poll?.bbox
    if (!b || lx < b[0] || lx > b[2] || ly < b[1] || ly > b[3]) continue
    if (pointInRings(lx, ly, poll.rings)) hit = poll
  }
  return hit
}
