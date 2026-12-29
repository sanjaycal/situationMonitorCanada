// WebGL2 map renderer: one data map at a time (election OR weather) drawn
// over a Government of Canada (NRCan Atlas of Canada 1:1M) land base map.
//
// Every geometry layer is a pre-triangulated SMCG buffer from the backend:
// 16-byte header + 12-byte vertices (f32 x, f32 y, u8 r g b a). Buffers are
// uploaded straight into VBOs (the header is skipped with a vertex attribute
// offset) and one shader program draws every layer with uniforms for the view
// transform, resolution, layer offset (poll centre), alpha and the weather
// hatch. Rendering is on demand: a frame is drawn only when something changed.
//
// The land fill (kind 7) is written to the stencil buffer as 1 on every frame.
// In election mode the ridings and polls are drawn with stencil test EQUAL 1
// so they are clipped to actual land (lakes, Hudson Bay and the ocean stay
// water; Arctic islands keep their real shapes), then the coastline (kind 8)
// is drawn unclipped on top. Weather mode never draws the election layers and
// never clips weather polygons to land.
//
// Highlight outlines (selected riding, hovered poll, selected alert) are NOT
// drawn here: the host draws them on the top 2D overlay canvas above the
// labels, so nothing in the WebGL pass can cover or break them up.

import { clamp, hexToRgb01, parseSmcg, screenToWorld } from './geo.js'

const BG = hexToRgb01('#f4f3ee') // --bg from app.css (water + empty canvas)

const MAX_DPR = 2
const FIT_PAD_CSS = 28
const RIDING_PAD_CSS = 26
const ALERT_PAD_CSS = 30
const STATION_PAD_CSS = 26
const MIN_SCALE_FACTOR = 0.6 // ~0.6x whole-country fit
const MAX_SCALE_FACTOR = 3200 // Addendum 21: ~8× deeper max zoom (~2.1 m/px, ~3.3 km viewport)
const DRAG_SLOP = 4 // CSS px: movement below this is a click
const WEATHER_HATCH = 0.55
const HATCH_PITCH_CSS = 7

function wrapAngle(a) {
  if (!Number.isFinite(a)) return 0
  let x = (a + Math.PI) % (Math.PI * 2)
  if (x < 0) x += Math.PI * 2
  return x - Math.PI
}

const VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_col;

uniform float u_scale;   // device pixels per map metre
uniform vec2 u_center;   // map point at canvas centre (cx, cy)
uniform vec2 u_res;      // canvas size in device pixels
uniform vec2 u_offset;   // layer offset (poll centre), map metres
uniform float u_rot_cos; // cos(view rotation)
uniform float u_rot_sin; // sin(view rotation)

out vec4 v_col;
out vec2 v_screen;

void main() {
  vec2 w = a_pos + u_offset - u_center;
  // Rotate into screen-aligned (x right, y up) metres, then flip y for pixels.
  float rx = w.x * u_rot_cos + w.y * u_rot_sin;
  float ry = w.x * u_rot_sin - w.y * u_rot_cos;
  float sx = rx * u_scale + u_res.x * 0.5;
  float sy = ry * u_scale + u_res.y * 0.5;
  gl_Position = vec4(sx / u_res.x * 2.0 - 1.0, 1.0 - sy / u_res.y * 2.0, 0.0, 1.0);
  v_col = a_col;
  v_screen = vec2(sx, sy);
}`

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec4 v_col;
in vec2 v_screen;

uniform float u_alpha;   // layer alpha multiplier
uniform float u_hatch;   // 0..1 diagonal hatch strength (weather fills)
uniform float u_pitch;   // hatch pitch in device pixels

out vec4 outColor;

void main() {
  vec3 col = v_col.rgb;
  float alpha = v_col.a * u_alpha;
  if (u_hatch > 0.0) {
    float m = mod(v_screen.x + v_screen.y, u_pitch);
    float dist = min(m, u_pitch - m);
    float line = 1.0 - smoothstep(0.0, 1.35, dist);
    col = mix(col, col * 0.7, line * u_hatch);
    alpha = mix(alpha, min(1.0, alpha * 1.45), line * u_hatch);
  }
  outColor = vec4(col, alpha);
}`

export class ElectionMap {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas
    this.onPick = callbacks.onPick ?? (() => {})
    this.onHover = callbacks.onHover ?? (() => {})
    this.onRender = callbacks.onRender ?? (() => {})
    this.onError = callbacks.onError ?? (() => {})
    this.onUserZoom = callbacks.onUserZoom ?? (() => {})

    this.gl = null
    this.program = null
    this.uniforms = {}
    this.layers = {}
    this.raw = {}
    // Multi-buffer tile groups (Addenda 30–31): map group name -> Map(tileKey,
    // raw name). Legacy single-buffer layers stay in `raw`/`layers`; a tile
    // group with the same name as a legacy layer takes precedence when drawn.
    this.tileGroups = new Map()
    this._lineWidthMax = 1
    // Accurate city hydrography overlay (official provincial sources), keyed per city.
    // `cityWaterLoaded` holds city ids with at least one uploaded buffer and
    // `cityWaterVisible` the subset currently intersecting the viewport.
    this.cityWaterLoaded = new Set()
    this.cityWaterVisible = new Set()
    // Tiled census boundary buffers (Addenda 28): tileKey -> layer `ct:<key>`.
    this.censusTileKeys = new Set()

    this.view = { cx: 0, cy: 0, scale: 1e-4, rotation: 0 }
    this.W = 0
    this.H = 0
    this.dpr = 1
    this.extent = null
    this.fitScale = 0
    this.minScale = 0
    this.maxScale = 0
    // CSS-pixel insets of the uncovered strip (open panels) used for the
    // current zoom floor/ceiling; updated on every fit call.
    this.insets = { left: 0, right: 0, top: 0, bottom: 0 }

    // Enabled data layers (can combine; drawn bottom → top: temperature,
    // election, weather). The land base is always shared. `activeMap` is a
    // legacy getter kept for single-layer callers/tests.
    this.activeLayers = { temperature: false, election: true, weather: false, census: false }
    // Base-map layer toggles (apply in every map mode): lakes on by default,
    // rivers/roads off. Toggling only marks the frame dirty.
    this.baseLayers = { lakes: true, rivers: false, roads: false }
    this.pollCenter = null

    this._raf = 0
    this._dirty = false
    this._disposed = false
    this._contextLost = false
    // Active pointers (pointerId -> { id, x, y, type }) in client CSS pixels.
    this._pointers = new Map()
    this._drag = null // single-pointer drag/click baseline
    this._pinch = null // two-pointer pinch/pan/rotate gesture baseline
    this._gestureUsed = false // a multi-pointer gesture suppresses click/hover
    this._hoverRaf = 0
    this._hoverEvent = null
    this._hoverActive = false

    this._onPointerDown = this._onPointerDown.bind(this)
    this._onPointerMove = this._onPointerMove.bind(this)
    this._onPointerUp = this._onPointerUp.bind(this)
    this._onPointerLeave = this._onPointerLeave.bind(this)
    this._onWheel = this._onWheel.bind(this)
    this._onGesture = this._onGesture.bind(this)
    this._onResize = this._onResize.bind(this)
    this._onContextLost = this._onContextLost.bind(this)
    this._onContextRestored = this._onContextRestored.bind(this)
  }

  // ------------------------------------------------------------------- setup

  async init() {
    if (!this.canvas) throw new Error('map canvas is missing')
    const gl = this.canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: false,
      stencil: true,
      powerPreference: 'high-performance'
    })
    if (!gl) throw new Error('WebGL2 is not available in this browser')
    this.gl = gl
    this._initGL()

    this._resizeObserver = new ResizeObserver(this._onResize)
    this._resizeObserver.observe(this.canvas)
    window.addEventListener('resize', this._onResize)
    this.canvas.addEventListener('pointerdown', this._onPointerDown)
    this.canvas.addEventListener('pointermove', this._onPointerMove)
    this.canvas.addEventListener('pointerup', this._onPointerUp)
    this.canvas.addEventListener('pointercancel', this._onPointerUp)
    this.canvas.addEventListener('pointerleave', this._onPointerLeave)
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false })
    // Legacy iOS Safari page-pinch/rotation guard on the map canvas.
    this.canvas.addEventListener('gesturestart', this._onGesture)
    this.canvas.addEventListener('gesturechange', this._onGesture)
    this.canvas.addEventListener('gestureend', this._onGesture)
    this.canvas.addEventListener('webglcontextlost', this._onContextLost)
    this.canvas.addEventListener('webglcontextrestored', this._onContextRestored)

    this._onResize()
    for (const name of Object.keys(this.raw)) this._buildLayer(name)
    this._computeLimits()
    this.markDirty()
  }

  _initGL() {
    const gl = this.gl
    this.program = this._createProgram(VERTEX_SHADER, FRAGMENT_SHADER)
    this.uniforms = {
      scale: gl.getUniformLocation(this.program, 'u_scale'),
      center: gl.getUniformLocation(this.program, 'u_center'),
      res: gl.getUniformLocation(this.program, 'u_res'),
      offset: gl.getUniformLocation(this.program, 'u_offset'),
      alpha: gl.getUniformLocation(this.program, 'u_alpha'),
      hatch: gl.getUniformLocation(this.program, 'u_hatch'),
      pitch: gl.getUniformLocation(this.program, 'u_pitch'),
      rotCos: gl.getUniformLocation(this.program, 'u_rot_cos'),
      rotSin: gl.getUniformLocation(this.program, 'u_rot_sin')
    }
    this.layers = {}
    const range = gl.getParameter(gl.ALIASED_LINE_WIDTH_RANGE)
    this._lineWidthMax = range && range.length === 2 ? Math.max(1, range[1]) : 1
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.STENCIL_TEST)
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }

  _createProgram(vertexSource, fragmentSource) {
    const gl = this.gl
    const compile = (type, source) => {
      const shader = gl.createShader(type)
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(shader) || 'unknown shader error'
        gl.deleteShader(shader)
        throw new Error(`map shader failed to compile: ${log}`)
      }
      return shader
    }
    const vertex = compile(gl.VERTEX_SHADER, vertexSource)
    const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource)
    const program = gl.createProgram()
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) || 'unknown link error'
      gl.deleteProgram(program)
      throw new Error(`map shader failed to link: ${log}`)
    }
    return program
  }

  // ---------------------------------------------------------------- geometry

  _expect(buffer, kind) {
    const info = parseSmcg(buffer)
    if (info.kind !== kind) {
      throw new Error(`unexpected geometry kind ${info.kind} (expected ${kind})`)
    }
    return info
  }

  _setRaw(name, buffer, mode) {
    const info = parseSmcg(buffer)
    // Validate before touching the previous layer so a bad buffer never
    // leaves half of a layer pair updated.
    this._deleteLayer(name)
    this.raw[name] = { buffer, kind: info.kind, mode, lineWidth: 1 }
    this._buildLayer(name)
    this.markDirty()
  }

  _buildLayer(name) {
    const raw = this.raw[name]
    if (!raw) return
    const gl = this.gl
    if (!gl) return
    const info = parseSmcg(raw.buffer)
    if (info.kind !== raw.kind) {
      throw new Error(`unexpected geometry kind ${info.kind} for ${name} (expected ${raw.kind})`)
    }
    const old = this.layers[name]
    if (old) {
      gl.deleteVertexArray(old.vao)
      gl.deleteBuffer(old.vbo)
      this.layers[name] = null
    }
    if (info.count === 0) return

    const vao = gl.createVertexArray()
    const vbo = gl.createBuffer()
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    // Upload the fetched ArrayBuffer as-is. Vertices start at byte 16, so the
    // attribute offsets are 16 (position) and 24 (colour) with a 12-byte stride.
    gl.bufferData(gl.ARRAY_BUFFER, raw.buffer, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 16)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 12, 24)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)

    this.layers[name] = {
      vao,
      vbo,
      count: info.count,
      mode: raw.mode,
      lineWidth: Math.min(raw.lineWidth ?? 1, this._lineWidthMax)
    }
  }

  _deleteLayer(name) {
    const layer = this.layers[name]
    const gl = this.gl
    if (layer && gl) {
      gl.deleteVertexArray(layer.vao)
      gl.deleteBuffer(layer.vbo)
    }
    this.layers[name] = null
  }

  _dropRaw(name) {
    if (!this.raw[name]) return false
    delete this.raw[name]
    this._deleteLayer(name)
    return true
  }

  // ------------------------------------------------ multi-buffer tile layers

  _tileRawName(group, tileKey) {
    return `t:${group}:${tileKey}`
  }

  _tileGroupMap(group, create = false) {
    let map = this.tileGroups.get(group)
    if (!map && create) {
      map = new Map()
      this.tileGroups.set(group, map)
    }
    return map || null
  }

  _hasTileGroup(group) {
    const map = this.tileGroups.get(group)
    return !!(map && map.size)
  }

  _hasDrawable(group) {
    return this._hasTileGroup(group) || !!(this.layers[group] && this.layers[group].count)
  }

  /**
   * Upload one tile buffer into a logical layer group (e.g. `landFill`,
   * `coastline`, `rideFill`, `weatherFill`, `temperature`, `censusBorder`).
   * Any number of visible tile buffers can live in a group; they are drawn in
   * sorted tile-key order in the layer's normal pass. The buffer/kind is
   * validated before the previous tile with the same key is replaced.
   */
  setTileBuffer(layer, tileKey, buffer, kind, mode, lineWidth = 1) {
    const group = String(layer ?? '')
    const key = String(tileKey ?? '')
    if (!group) throw new Error('tile buffer needs a layer group')
    if (!key) throw new Error('tile buffer needs a tile key')
    const info = parseSmcg(buffer)
    if (kind != null && info.kind !== Number(kind)) {
      throw new Error(`unexpected geometry kind ${info.kind} (expected ${kind})`)
    }
    const drawMode = mode || ([1, 3, 5, 7, 12, 13, 16].includes(info.kind) ? 'TRIANGLES' : 'LINES')
    const name = this._tileRawName(group, key)
    this._deleteLayer(name)
    this.raw[name] = {
      buffer,
      kind: info.kind,
      mode: drawMode,
      lineWidth: Number.isFinite(lineWidth) ? lineWidth : 1,
      group,
      tileKey: key
    }
    this._buildLayer(name)
    this._tileGroupMap(group, true).set(key, name)
    this.markDirty()
  }

  /** Remove one uploaded tile buffer from a layer group. */
  removeTileBuffer(layer, tileKey) {
    const group = String(layer ?? '')
    const key = String(tileKey ?? '')
    if (!group || !key) return false
    const map = this._tileGroupMap(group)
    if (!map || !map.has(key)) return false
    const name = map.get(key)
    map.delete(key)
    if (!map.size) this.tileGroups.delete(group)
    delete this.raw[name]
    this._deleteLayer(name)
    this.markDirty()
    return true
  }

  /** Remove every tile buffer uploaded to a layer group. */
  clearTileBuffers(layer) {
    const group = String(layer ?? '')
    if (!group) return false
    const map = this._tileGroupMap(group)
    if (!map || !map.size) return false
    let changed = false
    for (const name of map.values()) {
      if (this.raw[name]) {
        delete this.raw[name]
        this._deleteLayer(name)
        changed = true
      }
    }
    this.tileGroups.delete(group)
    if (changed) this.markDirty()
    return changed
  }

  _clearTileGroupRaw(group) {
    const map = this._tileGroupMap(group)
    if (!map || !map.size) return false
    let changed = false
    for (const name of map.values()) {
      if (this.raw[name]) {
        delete this.raw[name]
        this._deleteLayer(name)
        changed = true
      }
    }
    this.tileGroups.delete(group)
    return changed
  }

  /** Draw every buffer in a tile group (sorted for deterministic blends), or
   *  fall back to the legacy single buffer of the same name. */
  _drawGroup(name, offsetX, offsetY, hatch, alpha = 1) {
    const map = this.tileGroups.get(name)
    if (map && map.size) {
      const keys = [...map.keys()].sort()
      for (const key of keys) this._draw(map.get(key), offsetX, offsetY, hatch, alpha)
      return true
    }
    if (this.layers[name] && this.layers[name].count) {
      this._draw(name, offsetX, offsetY, hatch, alpha)
      return true
    }
    return false
  }

  /** Upload only the land fill with lake holes cut out (kind 7) — the critical
   *  boot base layer. Other core layers arrive progressively via the setters
   *  below; the solid land fill is fetched lazily on the first LAKES-off. */
  setLandFill(buffer) {
    this._expect(buffer, 7)
    this._setRaw('landFill', buffer, 'TRIANGLES')
  }

  /** Upload the solid land fill (kind 7, lakes included) for LAKES off. */
  setLandSolid(buffer) {
    this._expect(buffer, 7)
    this._setRaw('landSolid', buffer, 'TRIANGLES')
  }

  /** Ocean coastline (kind 8). */
  setCoastline(buffer) {
    this._expect(buffer, 8)
    this._setRaw('coastline', buffer, 'LINES')
  }

  /** Lake / Great Lakes shores (kind 8). */
  setLakeShores(buffer) {
    this._expect(buffer, 8)
    this._setRaw('lakeShores', buffer, 'LINES')
  }

  /** Internal province/territory borders (kind 9). */
  setProvinceBorders(buffer) {
    this._expect(buffer, 9)
    this._setRaw('provinceBorder', buffer, 'LINES')
  }

  /** Upload the complete core Government of Canada base map in one call (kept for
   *  callers that already hold every buffer; the app applies them
   *  progressively as they arrive). */
  setBaseGeometry(landFillBuffer, landSolidBuffer, coastlineBuffer, lakeShoresBuffer, provinceBorderBuffer) {
    this.setLandFill(landFillBuffer)
    this.setLandSolid(landSolidBuffer)
    this.setCoastline(coastlineBuffer)
    this.setLakeShores(lakeShoresBuffer)
    this.setProvinceBorders(provinceBorderBuffer)
  }

  /** Optional base line layer: major rivers (kind 10, pre-coloured blue). Pass
   *  null to remove it (the RIVERS toggle is then ignored). */
  setRiversGeometry(buffer) {
    if (!buffer) {
      if (this._dropRaw('rivers')) this.markDirty()
      return
    }
    this._expect(buffer, 10)
    this._setRaw('rivers', buffer, 'LINES')
  }

  /** Optional base line layer: highways & major roads (kind 11, grey). Pass
   *  null to remove it (the ROADS toggle is then ignored). */
  setRoadsGeometry(buffer) {
    if (!buffer) {
      if (this._dropRaw('roads')) this.markDirty()
      return
    }
    this._expect(buffer, 11)
    this._setRaw('roads', buffer, 'LINES')
  }

  /** Toggle the base-map layers (lakes / rivers / roads). Independent of the
   *  active data map; only marks the map dirty, never touches the view. */
  setBaseLayers(toggles = {}) {
    let changed = false
    for (const key of ['lakes', 'rivers', 'roads']) {
      if (typeof toggles[key] === 'boolean' && this.baseLayers[key] !== toggles[key]) {
        this.baseLayers[key] = toggles[key]
        changed = true
      }
    }
    if (changed) this.markDirty()
  }

  /** Upload the riding fill (kind 1). The map paints as soon as the land fill,
   *  this layer and the election meta are in; borders follow progressively. */
  setRidingFill(buffer) {
    this._expect(buffer, 1)
    this._setRaw('rideFill', buffer, 'TRIANGLES')
  }

  /** Upload the riding borders (kind 2, lines). */
  setRidingBorders(buffer) {
    this._expect(buffer, 2)
    this._setRaw('rideBorder', buffer, 'LINES')
  }

  /** Upload both riding fill (kind 1) and border (kind 2) buffers. */
  setRidingGeometry(fillBuffer, borderBuffer) {
    this.setRidingFill(fillBuffer)
    this.setRidingBorders(borderBuffer)
  }

  /** Remove the riding fill/border layers (e.g. while another election's
   *  geometry is loading, or after its fetch failed). The land base, province
   *  borders and weather layers stay untouched. */
  clearRidingGeometry() {
    let changed = false
    for (const name of ['rideFill', 'rideBorder']) {
      if (this.raw[name]) {
        delete this.raw[name]
        this._deleteLayer(name)
        changed = true
      }
      if (this._clearTileGroupRaw(name)) changed = true
    }
    if (changed) this.markDirty()
  }

  /** Upload the polling-division fill (kind 3) and borders (kind 4). Their
   *  vertices are poll-local and get `center` added in the vertex shader. */
  setPollGeometry(fillBuffer, borderBuffer, center) {
    this._expect(fillBuffer, 3)
    this._expect(borderBuffer, 4)
    if (!Array.isArray(center) || center.length < 2) {
      throw new Error('poll geometry is missing its center')
    }
    this._setRaw('pollFill', fillBuffer, 'TRIANGLES')
    this._setRaw('pollBorder', borderBuffer, 'LINES')
    this.pollCenter = [Number(center[0]), Number(center[1])]
    this.markDirty()
  }

  clearPolls() {
    let changed = false
    for (const name of ['pollFill', 'pollBorder']) {
      if (this.raw[name]) {
        delete this.raw[name]
        this._deleteLayer(name)
        changed = true
      }
    }
    if (this.pollCenter) {
      this.pollCenter = null
      changed = true
    }
    if (changed) this.markDirty()
  }

  /** Upload the weather fill (kind 5) and border (kind 6) buffers. */
  setWeatherGeometry(fillBuffer, borderBuffer) {
    this._expect(fillBuffer, 5)
    this._expect(borderBuffer, 6)
    this._setRaw('weatherFill', fillBuffer, 'TRIANGLES')
    this._setRaw('weatherBorder', borderBuffer, 'LINES')
  }

  // ------------------------------------------------- city water (Addendum 22)

  /** Upload accurate city hydrography buffers for one city. Any subset of
   *  `fill` (kind 13, water-fill triangles), `land` (kind 16, island land-fill
   *  triangles), `shore` (kind 14, shoreline lines) and `rivers` (kind 15,
   *  river lines) may be supplied; buffers are validated before anything is
   *  replaced. Layers are keyed per city so several city regions (e.g.
   *  Vancouver + Victoria) can be drawn at once; visibility is controlled
   *  separately with setCityWaterVisible(). */
  setCityWaterGeometry(cityId, layers = {}) {
    const id = String(cityId ?? '')
    if (!id) throw new Error('city water geometry needs a city id')
    const specs = [
      ['fill', 13, 'TRIANGLES'],
      ['land', 16, 'TRIANGLES'],
      ['shore', 14, 'LINES'],
      ['rivers', 15, 'LINES']
    ]
    const ready = []
    for (const [key, kind, mode] of specs) {
      const buf = layers?.[key]
      if (buf == null) continue
      this._expect(buf, kind)
      ready.push([`cw:${id}:${key}`, buf, mode])
    }
    if (!ready.length) return
    for (const [name, buf, mode] of ready) this._setRaw(name, buf, mode)
    this.cityWaterLoaded.add(id)
  }

  /** Remove the city water layers for one city (or all cities when omitted). */
  clearCityWaterGeometry(cityId) {
    const ids = cityId == null ? [...this.cityWaterLoaded] : [String(cityId)]
    let changed = false
    for (const id of ids) {
      for (const key of ['fill', 'land', 'shore', 'rivers']) {
        if (this._dropRaw(`cw:${id}:${key}`)) changed = true
      }
      this.cityWaterLoaded.delete(id)
      if (this.cityWaterVisible.delete(id)) changed = true
    }
    if (changed) this.markDirty()
  }

  /** Set which city water regions are drawn (their bbox intersects the view
   *  and the viewport is within fade_from_m). Only marks the frame dirty when
   *  the set changes. */
  setCityWaterVisible(cityIds) {
    const next = new Set()
    for (const id of cityIds || []) {
      if (id != null && id !== '') next.add(String(id))
    }
    if (next.size === this.cityWaterVisible.size) {
      let same = true
      for (const id of next) {
        if (!this.cityWaterVisible.has(id)) {
          same = false
          break
        }
      }
      if (same) return
    }
    this.cityWaterVisible = next
    this.markDirty()
  }

  /** Upload the 2026 Census boundary lines for the active level (SMCG kind
   *  17, pre-coloured indigo lines in map space). Replaces any previous level. */
  setCensusBorders(buffer) {
    this._expect(buffer, 17)
    this._setRaw('censusBorder', buffer, 'LINES')
  }

  /** Remove the standard (single-buffer) census boundary lines (layer
   *  disabled / level switching). */
  clearCensusBorders() {
    if (this._dropRaw('censusBorder')) this.markDirty()
  }

  /** Upload one tiled census level buffer (SMCG kind 17 LINES) under a tile
   *  key; multiple tile buffers are drawn together in the censusBorder step. */
  setCensusTileBuffer(tileKey, buffer) {
    const key = String(tileKey ?? '')
    if (!key) throw new Error('census tile buffer needs a tile key')
    this._expect(buffer, 17)
    this.setTileBuffer('censusTiles', key, buffer, 17, 'LINES')
    this.censusTileKeys.add(key)
  }

  /** Remove a single tiled census buffer (cache eviction / tile cleanup). */
  removeCensusTileBuffer(tileKey) {
    const key = String(tileKey ?? '')
    if (!key || !this.censusTileKeys.has(key)) return
    this.censusTileKeys.delete(key)
    this.removeTileBuffer('censusTiles', key)
    this.markDirty()
  }

  /** Remove every tiled census buffer (level switch / tile hide / disable). */
  clearCensusTiles() {
    let changed = false
    if (this.censusTileKeys.size) {
      this.censusTileKeys.clear()
      changed = true
    }
    if (this._hasTileGroup('censusTiles')) {
      this.clearTileBuffers('censusTiles')
      changed = true
    }
    if (changed) this.markDirty()
  }

  /** Upload the current-temperature Voronoi-style nearest-station blended
   *  colour grid (kind 12, triangles with   *  ramp vertex colours, opaque). Drawn stencil-clipped to land. */
  setTemperatureGeometry(buffer) {
    this._expect(buffer, 12)
    this._setRaw('temperature', buffer, 'TRIANGLES')
  }

  /** Enable/disable the data layers drawn over the land base. Layers combine:
   *  temperature (bottom data layer), election (ridings + polls), weather
   *  (translucent polygons, topmost). All false = pure base map. */
  setActiveLayers(modes = {}) {
    let changed = false
    for (const key of ['temperature', 'election', 'weather', 'census']) {
      const next = modes?.[key] === true
      if (this.activeLayers[key] !== next) {
        this.activeLayers[key] = next
        changed = true
      }
    }
    if (changed) this.markDirty()
  }

  /** Single-layer compatibility wrapper around setActiveLayers. */
  setActiveMap(map) {
    this.setActiveLayers({
      weather: map === 'weather',
      temperature: map === 'temperature',
      election: map === 'election'
    })
  }

  /** Legacy single-layer view of the enabled layers (election > weather >
   *  temperature > basemap). */
  get activeMap() {
    if (this.activeLayers.election) return 'election'
    if (this.activeLayers.weather) return 'weather'
    if (this.activeLayers.temperature) return 'temperature'
    return 'basemap'
  }

  setExtent(extent) {
    if (!Array.isArray(extent) || extent.length < 4) {
      throw new Error('extent must be [minx, miny, maxx, maxy]')
    }
    this.extent = extent.slice(0, 4).map(Number)
    this._computeLimits()
    this.markDirty()
  }

  // ------------------------------------------------------------------- view

  _normInsets(insets) {
    return {
      left: Math.max(0, Number(insets?.left) || 0),
      right: Math.max(0, Number(insets?.right) || 0),
      top: Math.max(0, Number(insets?.top) || 0),
      bottom: Math.max(0, Number(insets?.bottom) || 0)
    }
  }

  /** Scale (device px per metre) that fits the whole extent into the given
   *  CSS-pixel insets, using the same padding rule as _fitBounds. */
  _stripFitScale(insets, padCss = FIT_PAD_CSS) {
    if (!this.extent || !this.W || !this.H) return 0
    const { left, right, top, bottom } = this._normInsets(insets)
    const cssW = this.W / this.dpr
    const cssH = this.H / this.dpr
    const availW = Math.max(cssW - left - right, 24)
    const availH = Math.max(cssH - top - bottom, 24)
    const padX = Math.min(padCss, availW * 0.12)
    const padY = Math.min(padCss, availH * 0.12)
    const [x0, y0, x1, y1] = this.extent
    const bw = Math.max(x1 - x0, 1)
    const bh = Math.max(y1 - y0, 1)
    return Math.min((availW - 2 * padX) / bw, (availH - 2 * padY) / bh) * this.dpr
  }

  /** Zoom limits are relative to the whole-Canada fit in the *currently
   *  uncovered strip* (not the full viewport), so a fit into a narrow strip
   *  between open panels is never clamped larger than the strip itself. */
  _computeLimits() {
    if (!this.extent || !this.W || !this.H) return
    const s = this._stripFitScale(this.insets)
    if (!(s > 0)) return
    this.fitScale = s
    this.minScale = s * MIN_SCALE_FACTOR
    this.maxScale = s * MAX_SCALE_FACTOR
    if (this.view.scale) {
      this.view.scale = clamp(this.view.scale, this.minScale, this.maxScale)
    }
  }

  /** Fit the whole country into the strip left uncovered by the panels.
   *  `insets` are CSS-pixel insets {left, right} (top/bottom optional). */
  fitExtent(insets = {}, padCss = FIT_PAD_CSS) {
    if (!this.extent) return
    this._fitBounds(this.extent, insets, padCss)
  }

  /** Fit a riding bbox ([minx, miny, maxx, maxy], map space) into the strip. */
  fitRiding(bbox, insets = {}) {
    if (!bbox) return
    this._fitBounds(bbox, insets, RIDING_PAD_CSS)
  }

  /** Fit an alert bbox ([minx, miny, maxx, maxy], map space) into the strip. */
  fitAlert(bbox, insets = {}) {
    if (!bbox) return
    this._fitBounds(bbox, insets, ALERT_PAD_CSS)
  }

  /** Fit a station bbox (~500 km square, map space) into the strip. */
  fitStation(bbox, insets = {}) {
    if (!bbox) return
    this._fitBounds(bbox, insets, STATION_PAD_CSS)
  }

  /** Fit an arbitrary map-space bbox (transit city / stop focus). */
  fitBbox(bbox, insets = {}, padCss = 36) {
    if (!bbox) return
    this._fitBounds(bbox, insets, padCss)
  }

  /** Like fitBbox, but never zoom out beyond maxWorldWidth (used to keep a
   *  selected transit route visible while staying at street zoom). */
  fitBboxMax(bbox, insets = {}, padCss = 36, maxWorldWidth = 0) {
    if (!bbox) return
    this._fitBounds(bbox, insets, padCss)
    if (!(maxWorldWidth > 0) || !this.W || !(this.view.scale > 0)) return
    if (this.W / this.view.scale <= maxWorldWidth) return
    this.insets = this._normInsets(insets)
    this._computeLimits()
    const { left, right, top, bottom } = this.insets
    const cssW = this.W / this.dpr
    const cssH = this.H / this.dpr
    const availW = Math.max(cssW - left - right, 24)
    const availH = Math.max(cssH - top - bottom, 24)
    const desired = this.W / maxWorldWidth
    const lower = this.minScale ? Math.min(this.minScale, desired) : desired
    const scale = this.maxScale ? Math.min(Math.max(desired, lower), this.maxScale) : desired
    const rcx = (left + availW / 2) * this.dpr
    const rcy = (top + availH / 2) * this.dpr
    const bcx = (Number(bbox[0]) + Number(bbox[2])) / 2
    const bcy = (Number(bbox[1]) + Number(bbox[3])) / 2
    const rotation = this.view.rotation || 0
    this.view = { scale, cx: this.view.cx, cy: this.view.cy, rotation }
    this._recenterOnAnchor(bcx, bcy, rcx, rcy, scale, rotation)
    this._clampView()
    this.markDirty()
  }

  _fitBounds(bbox, insets, padCss) {
    if (!this.W || !this.H || !bbox) return
    const norm = this._normInsets(insets)
    this.insets = norm
    // Refresh the zoom floor/ceiling for this strip before clamping.
    this._computeLimits()
    const { left, right, top, bottom } = norm
    const cssW = this.W / this.dpr
    const cssH = this.H / this.dpr
    const availW = Math.max(cssW - left - right, 24)
    const availH = Math.max(cssH - top - bottom, 24)
    const padX = Math.min(padCss, availW * 0.12)
    const padY = Math.min(padCss, availH * 0.12)

    const x0 = Number(bbox[0])
    const y0 = Number(bbox[1])
    const x1 = Number(bbox[2])
    const y1 = Number(bbox[3])
    const bw = Math.max(x1 - x0, 1)
    const bh = Math.max(y1 - y0, 1)
    const rotation = this.view.rotation || 0
    const ac = Math.abs(Math.cos(rotation))
    const as = Math.abs(Math.sin(rotation))
    // Screen-axis extents of the map-space bbox under the current rotation.
    const rw = Math.max(bw * ac + bh * as, 1)
    const rh = Math.max(bw * as + bh * ac, 1)
    const desired = Math.min((availW - 2 * padX) / rw, (availH - 2 * padY) / rh) * this.dpr
    if (!Number.isFinite(desired) || desired <= 0) return
    // Never clamp a fit above its desired strip fit: the lower bound can only
    // pull the scale up to the extent minimum when the target is larger than
    // the country, and the upper bound is the inspect-polls ceiling.
    const lower = this.minScale ? Math.min(this.minScale, desired) : desired
    const scale = this.maxScale ? Math.min(Math.max(desired, lower), this.maxScale) : desired

    const rcx = (left + availW / 2) * this.dpr
    const rcy = (top + availH / 2) * this.dpr
    const bcx = (x0 + x1) / 2
    const bcy = (y0 + y1) / 2
    this.view = { scale, cx: this.view.cx, cy: this.view.cy, rotation }
    this._recenterOnAnchor(bcx, bcy, rcx, rcy, scale, rotation)
    this._clampView()
    this.markDirty()
  }

  _clampView() {
    if (this.minScale) {
      this.view.scale = clamp(this.view.scale, this.minScale, this.maxScale)
    }
    if (this.extent) {
      const [x0, y0, x1, y1] = this.extent
      const mx = (x1 - x0) * 0.25
      const my = (y1 - y0) * 0.25
      this.view.cx = clamp(this.view.cx, x0 - mx, x1 + mx)
      this.view.cy = clamp(this.view.cy, y0 - my, y1 + my)
    }
  }

  _screenToDevice(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect()
    const rw = rect.width || 1
    const rh = rect.height || 1
    return [
      ((clientX - rect.left) * this.W) / rw,
      ((clientY - rect.top) * this.H) / rh
    ]
  }

  _worldAt(sx, sy) {
    return screenToWorld(sx, sy, this.view, this.W, this.H)
  }

  /** Place world point (wx, wy) at device-pixel screen position (sx, sy) for
   *  the given scale and rotation by moving the view centre only. */
  _recenterOnAnchor(wx, wy, sx, sy, scale, rotation) {
    const c = Math.cos(rotation || 0)
    const s = Math.sin(rotation || 0)
    const u = (sx - this.W / 2) / scale
    const v = (sy - this.H / 2) / scale
    this.view.cx = wx - (u * c + v * s)
    this.view.cy = wy - (u * s - v * c)
  }

  /** Snap the map back to north-up without changing centre, zoom, selection
   *  or data. `reset view` also refits the country; the compass button only
   *  resets rotation. */
  resetRotation() {
    const rot = this.view.rotation || 0
    if (Math.abs(rot) < 1e-12) return
    this.view.rotation = 0
    this.markDirty()
  }

  // ------------------------------------------------------------------ input

  _onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    if (this._contextLost) return
    // No hover tooltip while pressed / dragging / pinching.
    this._clearHover()
    try {
      this.canvas.setPointerCapture(e.pointerId)
    } catch {
      // pointer capture can fail for synthetic events
    }
    this._pointers.set(e.pointerId, {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      type: e.pointerType || ''
    })
    this.canvas.style.cursor = 'grabbing'
    if (this._pointers.size >= 2) {
      // Two (or more) touch/pen pointers down: pinch zoom + two-finger pan +
      // two-finger rotate. Click/hover stay suppressed for this gesture.
      this._gestureUsed = true
      this._beginPinch()
      return
    }
    // Single pointer (mouse, pen or one finger): drag pans, a short press
    // without dragging is a click.
    this._gestureUsed = false
    this._pinch = null
    this._drag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      moved: 0,
      dragging: false
    }
  }

  _onPointerMove(e) {
    const p = this._pointers.get(e.pointerId)
    if (!p) {
      // Not pressed: mouse/pen hover only (touch never starts hover).
      this._queueHover(e)
      return
    }
    p.x = e.clientX
    p.y = e.clientY
    if (this._pointers.size >= 2) {
      if (!this._pinch) this._beginPinch()
      this._updatePinch()
      return
    }
    const d = this._drag
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    d.x = e.clientX
    d.y = e.clientY
    const moved = Math.hypot(e.clientX - d.startX, e.clientY - d.startY)
    if (moved > d.moved) d.moved = moved
    if (!d.dragging && d.moved >= DRAG_SLOP) d.dragging = true
    if (d.dragging && (dx !== 0 || dy !== 0)) {
      // Client CSS pixels -> device pixels -> map metres, along the rotated
      // map axes so the point under the finger follows the drag.
      const rot = this.view.rotation || 0
      const c = Math.cos(rot)
      const s = Math.sin(rot)
      const dxd = dx * this.dpr
      const dyd = dy * this.dpr
      const wdx = (dxd * c + dyd * s) / this.view.scale
      const wdy = (dxd * s - dyd * c) / this.view.scale
      this.view.cx -= wdx
      this.view.cy -= wdy
      this._clampView()
      this.markDirty()
    }
  }

  _onPointerUp(e) {
    const p = this._pointers.get(e.pointerId)
    if (!p) return
    this._pointers.delete(e.pointerId)
    try {
      this.canvas.releasePointerCapture(e.pointerId)
    } catch {
      // already released
    }
    const remaining = this._pointers.size
    if (remaining >= 2) {
      // Still a multi-pointer gesture: re-baseline on the two remaining
      // pointers so zoom/pan/rotation continues without a jump.
      this._beginPinch()
      return
    }
    if (remaining === 1) {
      // A pinch lost a finger (or one of the two lifted): continue as a
      // single-pointer drag from the remaining finger's current position
      // without a jump. Click stays suppressed for this gesture.
      this._pinch = null
      const [rest] = this._pointers.values()
      this._drag = {
        id: rest.id,
        startX: rest.x,
        startY: rest.y,
        x: rest.x,
        y: rest.y,
        moved: 0,
        dragging: true
      }
      return
    }
    // Last pointer lifted.
    this._pinch = null
    const d = this._drag
    this._drag = null
    this.canvas.style.cursor = ''
    if (
      d &&
      d.id === e.pointerId &&
      e.type === 'pointerup' &&
      !this._gestureUsed &&
      !d.dragging &&
      d.moved < DRAG_SLOP
    ) {
      const [sx, sy] = this._screenToDevice(e.clientX, e.clientY)
      const [wx, wy] = this._worldAt(sx, sy)
      this.onPick(wx, wy)
    }
  }

  _onPointerLeave() {
    if (this._pointers.size === 0) this._clearHover()
  }

  /** Capture the two-pointer gesture baseline: start distance, start scale,
   *  current rotation and the world point under the starting midpoint. Extra
   *  pointers are ignored. */
  _beginPinch() {
    const it = this._pointers.values()
    const a = it.next().value
    const b = it.next().value
    if (!a || !b) {
      this._pinch = null
      return
    }
    this._drag = null
    const dist = Math.hypot(a.x - b.x, a.y - b.y)
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    const [msx, msy] = this._screenToDevice((a.x + b.x) / 2, (a.y + b.y) / 2)
    const [wx, wy] = this._worldAt(msx, msy)
    this._pinch = {
      idA: a.id,
      idB: b.id,
      startDist: Math.max(dist, 1e-6),
      startScale: this.view.scale,
      wx,
      wy,
      lastAngle: angle,
      rotation: this.view.rotation || 0
    }
  }

  /** Pinch zoom + two-finger pan + rotate: scale = startScale * dist/startDist
   *  (clamped to the current strip-aware limits), rotation accumulates the
   *  finger-pair angle change, and the world point that started under the
   *  midpoint stays under the current midpoint. */
  _updatePinch() {
    const pinch = this._pinch
    if (!pinch) return
    const a = this._pointers.get(pinch.idA)
    const b = this._pointers.get(pinch.idB)
    if (!a || !b) return
    const dist = Math.hypot(a.x - b.x, a.y - b.y)
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    let dAngle = angle - pinch.lastAngle
    if (dAngle > Math.PI) dAngle -= Math.PI * 2
    else if (dAngle < -Math.PI) dAngle += Math.PI * 2
    pinch.lastAngle = angle
    pinch.rotation = wrapAngle(pinch.rotation + dAngle)

    const [msx, msy] = this._screenToDevice((a.x + b.x) / 2, (a.y + b.y) / 2)
    const minScale = this.minScale || 1e-9
    const maxScale = this.maxScale || 1e9
    const prevScale = this.view.scale
    const scale = clamp(pinch.startScale * (dist / pinch.startDist), minScale, maxScale)
    const rotation = pinch.rotation
    this.view.scale = scale
    this.view.rotation = rotation
    this._recenterOnAnchor(pinch.wx, pinch.wy, msx, msy, scale, rotation)
    this._clampView()
    this.markDirty()
    if (scale !== prevScale) {
      this.onUserZoom({
        scale: this.view.scale,
        prevScale,
        minScale,
        maxScale,
        direction: scale > prevScale ? 1 : -1
      })
    }
  }

  _onGesture(e) {
    e.preventDefault()
  }

  /** rAF-throttled hover dispatch: one onHover call per frame at most, never
   *  for touch input or while a pointer is captured (drag). */
  _queueHover(e) {
    if (e.pointerType === 'touch' || this._contextLost) return
    this._hoverEvent = { clientX: e.clientX, clientY: e.clientY }
    if (this._hoverRaf) return
    this._hoverRaf = requestAnimationFrame(() => {
      this._hoverRaf = 0
      const ev = this._hoverEvent
      this._hoverEvent = null
      if (!ev || this._disposed || this._contextLost || this._pointers.size > 0) return
      const [sx, sy] = this._screenToDevice(ev.clientX, ev.clientY)
      const [wx, wy] = this._worldAt(sx, sy)
      this._hoverActive = true
      this.onHover(wx, wy, ev.clientX, ev.clientY)
    })
  }

  _clearHover() {
    if (this._hoverRaf) {
      cancelAnimationFrame(this._hoverRaf)
      this._hoverRaf = 0
    }
    this._hoverEvent = null
    if (this._hoverActive) {
      this._hoverActive = false
      this.onHover(null)
    }
  }

  _onWheel(e) {
    e.preventDefault()
    if (this._contextLost) return
    this._clearHover()
    const [sx, sy] = this._screenToDevice(e.clientX, e.clientY)
    const [wx, wy] = this._worldAt(sx, sy)
    let dy = e.deltaY
    if (e.deltaMode === 1) dy *= 28
    else if (e.deltaMode === 2) dy *= 400
    const factor = clamp(Math.exp(-dy * 0.0018), 0.2, 5)
    const minScale = this.minScale || 1e-9
    const maxScale = this.maxScale || 1e9
    const prevScale = this.view.scale
    const scale = clamp(this.view.scale * factor, minScale, maxScale)
    if (scale === this.view.scale) return
    const rotation = this.view.rotation || 0
    this.view.scale = scale
    this.view.rotation = rotation
    // Keep the world point under the cursor fixed while zooming.
    this._recenterOnAnchor(wx, wy, sx, sy, scale, rotation)
    this._clampView()
    this.markDirty()
    this.onUserZoom({
      scale: this.view.scale,
      prevScale,
      minScale,
      maxScale,
      direction: scale > prevScale ? 1 : -1
    })
  }

  // ----------------------------------------------------------------- frame

  _onResize() {
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
    const cssW = this.canvas.clientWidth || window.innerWidth || 1
    const cssH = this.canvas.clientHeight || window.innerHeight || 1
    const w = Math.max(1, Math.round(cssW * dpr))
    const h = Math.max(1, Math.round(cssH * dpr))
    if (w === this.W && h === this.H && dpr === this.dpr) return
    this.dpr = dpr
    this.W = w
    this.H = h
    this.canvas.width = w
    this.canvas.height = h
    this._computeLimits()
    this._clampView()
    this.markDirty()
  }

  markDirty() {
    this._dirty = true
    if (this._raf || this._disposed || this._contextLost) return
    this._raf = requestAnimationFrame(() => {
      this._raf = 0
      if (!this._dirty || this._disposed || this._contextLost) return
      this._dirty = false
      this._render()
    })
  }

  _draw(name, offsetX, offsetY, hatch, alpha = 1) {
    const layer = this.layers[name]
    if (!layer || !layer.count) return
    const gl = this.gl
    const u = this.uniforms
    gl.uniform2f(u.offset, offsetX, offsetY)
    gl.uniform1f(u.hatch, hatch)
    gl.uniform1f(u.alpha, alpha)
    gl.bindVertexArray(layer.vao)
    const wide = layer.lineWidth > 1
    if (wide) gl.lineWidth(layer.lineWidth)
    gl.drawArrays(layer.mode === 'LINES' ? gl.LINES : gl.TRIANGLES, 0, layer.count)
    if (wide) gl.lineWidth(1)
  }

  _render() {
    const gl = this.gl
    if (!gl || this._contextLost || !this.program || gl.isContextLost()) return
    const { W, H } = this
    if (!W || !H) return

    // Fresh frame state. Clear colour and stencil together so no mask bit from
    // the previous frame can leak into this one.
    gl.viewport(0, 0, W, H)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.STENCIL_TEST)
    gl.colorMask(true, true, true, true)
    gl.stencilMask(0xff)
    gl.clearStencil(0)
    gl.clearColor(BG[0], BG[1], BG[2], 1)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT)

    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.useProgram(this.program)

    const u = this.uniforms
    const rot = this.view.rotation || 0
    gl.uniform1f(u.scale, this.view.scale)
    gl.uniform2f(u.center, this.view.cx, this.view.cy)
    gl.uniform2f(u.res, W, H)
    gl.uniform1f(u.rotCos, Math.cos(rot))
    gl.uniform1f(u.rotSin, Math.sin(rot))
    gl.uniform1f(u.pitch, HATCH_PITCH_CSS * this.dpr)

    // 1. Land fill pass: colour from vertices (#e8e4d8) and stencil = 1
    //    wherever land is drawn. LAKES on -> land fill with lake holes cut out;
    //    LAKES off -> solid land fill (lakes become land, stencil includes them,
    //    and no lake shore lines are drawn below). Multi-tile groups draw every
    //    visible country/region/city tile buffer with the same stencil REPLACE.
    const lakesOn = this.baseLayers.lakes
    const landLayer = lakesOn && this._hasDrawable('landFill')
      ? 'landFill'
      : this._hasDrawable('landSolid')
        ? 'landSolid'
        : 'landFill'
    gl.enable(gl.STENCIL_TEST)
    gl.stencilFunc(gl.ALWAYS, 1, 0xff)
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE)
    gl.stencilMask(0xff)
    this._drawGroup(landLayer, 0, 0, 0)
    // Nothing after the land pass may modify the stencil buffer.
    gl.stencilMask(0x00)

    // 2. Temperature layer (bottom data layer): the opaque station-blended
    //    grid is clipped to land with the same stencil mask — lakes stay --bg
    //    with LAKES on and are land-filled with LAKES off; ocean is never
    //    covered. The coarse fill-low tiles render first, full-res tiles on
    //    top (progressive loading; gaps keep the coarse field visible).
    if (this.activeLayers.temperature) {
      gl.enable(gl.STENCIL_TEST)
      gl.stencilFunc(gl.EQUAL, 1, 0xff)
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP)
      this._drawGroup('temperatureLow', 0, 0, 0)
      this._drawGroup('temperature', 0, 0, 0)
      gl.disable(gl.STENCIL_TEST)
    }

    // 3. Province / territory borders (above the temperature grid so they
    //    stay visible; covered by ridings in election mode; visible over the
    //    land base in weather mode).
    gl.disable(gl.STENCIL_TEST)
    this._drawGroup('provinceBorder', 0, 0, 0)

    if (this.activeLayers.election) {
      // 4. Election layer: ridings fill -> ridings borders -> poll fill
      //    -> poll borders, all clipped to actual land (stencil EQUAL 1, KEEP).
      gl.enable(gl.STENCIL_TEST)
      gl.stencilFunc(gl.EQUAL, 1, 0xff)
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP)
      this._drawGroup('rideFill', 0, 0, 0)
      this._drawGroup('rideBorder', 0, 0, 0)
      if (this.pollCenter) {
        this._draw('pollFill', this.pollCenter[0], this.pollCenter[1], 0)
        this._draw('pollBorder', this.pollCenter[0], this.pollCenter[1], 0)
      }
      gl.disable(gl.STENCIL_TEST)
    }

    // 5. Rivers, 6. Roads: pre-coloured, pre-clipped lines above fills/borders
    //    (unclipped by stencil; in weather mode they sit under the translucent
    //    weather fills drawn in step 8).
    if (this.baseLayers.rivers) this._drawGroup('rivers', 0, 0, 0)
    if (this.baseLayers.roads) this._drawGroup('roads', 0, 0, 0)

    // 7. Coastline always; lake/Great Lakes shores only while LAKES is on.
    //    (Drawn above the temperature grid and province borders too.)
    this._drawGroup('coastline', 0, 0, 0)
    if (lakesOn) this._drawGroup('lakeShores', 0, 0, 0)

    // 7b. Accurate city hydrography (Addenda 22–23, official provincial), above the coarse
    //     coastline/lake shores/roads/rivers so the opaque water fill covers
    //     the coarse lines over water. Island holes in the water polygons are
    //     then painted with the accurate land fill (kind 16, #e8e4d8) so they
    //     read as land instead of the underlying coarse national base layer,
    //     followed by shoreline lines and city river lines. LAKES off hides
    //     the whole overlay (solid-land toggle keeps working); RIVERS controls
    //     the city river lines (shoreline stays). Weather stays above it.
    if (lakesOn && this.cityWaterVisible.size) {
      for (const id of this.cityWaterVisible) this._draw(`cw:${id}:fill`, 0, 0, 0)
      for (const id of this.cityWaterVisible) this._draw(`cw:${id}:land`, 0, 0, 0)
      for (const id of this.cityWaterVisible) this._draw(`cw:${id}:shore`, 0, 0, 0)
      if (this.baseLayers.rivers) {
        for (const id of this.cityWaterVisible) this._draw(`cw:${id}:rivers`, 0, 0, 0)
      }
    }

    // 7c. 2026 Census boundary lines (kind 17, pre-coloured indigo): above
    //     the land/election/city-water layers, below the translucent weather
    //     layer. Non-DB levels stream through the unified tile groups
    //     (`censusBorder`); legacy single buffer and tiled DB buffers
    //     (`censusTiles`) still render in the same step.
    if (this.activeLayers.census) {
      this._drawGroup('censusBorder', 0, 0, 0)
      this._drawGroup('censusTiles', 0, 0, 0)
    }

    // 8. Weather layer (topmost data layer, translucent): weather fill ->
    //    weather borders (never clipped; sits on top of everything else).
    if (this.activeLayers.weather) {
      this._drawGroup('weatherFill', 0, 0, WEATHER_HATCH)
      this._drawGroup('weatherBorder', 0, 0, 0)
    }

    gl.lineWidth(1)
    gl.bindVertexArray(null)
    // Restore default stencil state for cleanliness (and the next frame).
    gl.stencilMask(0xff)
    gl.disable(gl.STENCIL_TEST)

    // Let the host redraw overlays bound to the map (highway label canvas).
    this.onRender()
  }

  // ---------------------------------------------------------- context loss

  _onContextLost(event) {
    event.preventDefault()
    this._contextLost = true
    this._dirty = false
    this._pointers.clear()
    this._drag = null
    this._pinch = null
    this._clearHover()
    if (this._raf) {
      cancelAnimationFrame(this._raf)
      this._raf = 0
    }
    this.onError('WebGL context lost — the map will redraw when the browser restores it')
  }

  _onContextRestored() {
    if (this._disposed) return
    try {
      this._initGL()
      for (const name of Object.keys(this.raw)) this._buildLayer(name)
      this._contextLost = false
      this.onError('')
      this.markDirty()
    } catch (err) {
      this._contextLost = true
      this.onError(`WebGL restore failed: ${err?.message ?? err}`)
    }
  }

  destroy() {
    this._disposed = true
    if (this._raf) cancelAnimationFrame(this._raf)
    this._raf = 0
    if (this._hoverRaf) cancelAnimationFrame(this._hoverRaf)
    this._hoverRaf = 0
    this._hoverActive = false
    this._pointers.clear()
    this._drag = null
    this._pinch = null
    this._resizeObserver?.disconnect()
    window.removeEventListener('resize', this._onResize)
    this.canvas?.removeEventListener('pointerdown', this._onPointerDown)
    this.canvas?.removeEventListener('pointermove', this._onPointerMove)
    this.canvas?.removeEventListener('pointerup', this._onPointerUp)
    this.canvas?.removeEventListener('pointercancel', this._onPointerUp)
    this.canvas?.removeEventListener('pointerleave', this._onPointerLeave)
    this.canvas?.removeEventListener('wheel', this._onWheel)
    this.canvas?.removeEventListener('gesturestart', this._onGesture)
    this.canvas?.removeEventListener('gesturechange', this._onGesture)
    this.canvas?.removeEventListener('gestureend', this._onGesture)
    this.canvas?.removeEventListener('webglcontextlost', this._onContextLost)
    this.canvas?.removeEventListener('webglcontextrestored', this._onContextRestored)
    const gl = this.gl
    if (gl && !gl.isContextLost()) {
      for (const layer of Object.values(this.layers)) {
        if (!layer) continue
        gl.deleteVertexArray(layer.vao)
        gl.deleteBuffer(layer.vbo)
      }
      if (this.program) gl.deleteProgram(this.program)
    }
    this.layers = {}
    this.raw = {}
    this.program = null
    this.gl = null
  }
}
