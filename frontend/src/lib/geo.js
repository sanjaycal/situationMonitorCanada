// Plain maths for the map: colour conversion, the view transform (map metres
// -> screen pixels) and the SMCG binary geometry header. No projection code:
// every buffer arrives in origin-relative Elections Canada Lambert Conformal
// Conic metres and the only transform is a scale + offset.

export function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max)
}

/** sRGB hex (#rrggbb) -> [r, g, b] floats in 0..1. */
export function hexToRgb01(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16)
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

/**
 * The view: `scale` device pixels per map metre, (`cx`, `cy`) the map point at
 * the centre of the canvas, and optional `rotation` (radians, clockwise on
 * screen; default 0 = north up). Screen y grows downwards, map y (LCC
 * northing) grows upwards. With c = cos(rotation), s = sin(rotation):
 *
 *   dx = wx - cx, dy = wy - cy
 *   sx = W / 2 + (dx * c + dy * s) * scale
 *   sy = H / 2 + (dx * s - dy * c) * scale
 */
export function worldToScreen(wx, wy, view, W, H) {
  const rot = Number.isFinite(view?.rotation) ? view.rotation : 0
  const c = Math.cos(rot)
  const s = Math.sin(rot)
  const dx = wx - view.cx
  const dy = wy - view.cy
  return [W / 2 + (dx * c + dy * s) * view.scale, H / 2 + (dx * s - dy * c) * view.scale]
}

export function screenToWorld(sx, sy, view, W, H) {
  const rot = Number.isFinite(view?.rotation) ? view.rotation : 0
  const c = Math.cos(rot)
  const s = Math.sin(rot)
  const u = (sx - W / 2) / view.scale
  const v = (sy - H / 2) / view.scale
  return [view.cx + u * c + v * s, view.cy + u * s - v * c]
}

/** Axis-aligned map-space bounds of the rotated viewport (conservative
 *  culling/fetch window; exact AABB of the rotated screen rectangle). */
export function visibleMapBounds(view, W, H) {
  const rot = Number.isFinite(view?.rotation) ? view.rotation : 0
  const c = Math.abs(Math.cos(rot))
  const s = Math.abs(Math.sin(rot))
  const halfW = (W * c + H * s) / (2 * view.scale)
  const halfH = (W * s + H * c) / (2 * view.scale)
  return [view.cx - halfW, view.cy - halfH, view.cx + halfW, view.cy + halfH]
}

// SMCG kinds (CONTRACT.md): 1 riding fill, 2 riding borders, 3 poll fill,
// 4 poll borders, 5 weather fill, 6 weather borders.
export const SMCG_FILL_KINDS = [1, 3, 5]
export const SMCG_BORDER_KINDS = [2, 4, 6]

export const SMCG_HEADER_BYTES = 16
export const SMCG_VERTEX_BYTES = 12

/**
 * Validate and decode the 16-byte SMCG header. Every geometry buffer the API
 * serves is: "SMCG" | u8 version=1 | u8 kind | u16 reserved | u32 count |
 * u32 reserved, followed by `count` 12-byte vertices (f32 x, f32 y, u8 rgba).
 */
export function parseSmcg(buffer) {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new Error('geometry buffer is not an ArrayBuffer')
  }
  if (buffer.byteLength < SMCG_HEADER_BYTES) {
    throw new Error('geometry buffer is truncated (missing SMCG header)')
  }
  const head = new Uint8Array(buffer, 0, 4)
  if (head[0] !== 0x53 || head[1] !== 0x4d || head[2] !== 0x43 || head[3] !== 0x47) {
    throw new Error('geometry buffer has a bad magic (expected SMCG)')
  }
  const view = new DataView(buffer)
  const version = view.getUint8(4)
  if (version !== 1) {
    throw new Error(`unsupported SMCG geometry version ${version}`)
  }
  const kind = view.getUint8(5)
  const count = view.getUint32(8, true)
  const available = Math.floor((buffer.byteLength - SMCG_HEADER_BYTES) / SMCG_VERTEX_BYTES)
  if (count > available) {
    throw new Error(`geometry buffer is truncated (header says ${count} vertices, ${available} present)`)
  }
  return { version, kind, count }
}
