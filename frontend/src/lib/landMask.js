// Offscreen WebGL2 land mask for clipping the 2D outline overlay to land.
//
// The kind-7 land buffers hold ~48k (land/fill) and ~28k (land/fill-solid)
// triangles. Building a Path2D from them in JS took 13 + 4.5 s on boot (and
// would freeze the tab on the first selection), so instead the raw SMCG
// buffers are uploaded once to a tiny offscreen WebGL2 canvas and re-rendered
// white-on-transparent with the map's current view. The 2D overlay then cuts
// the riding/poll outlines with `destination-in` against that mask. GPU
// rasterisation keeps the per-frame cost to a single small draw call.

import { parseSmcg } from './geo.js'

const VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos; // land fill vertices (map metres)

uniform float u_scale;   // device pixels per map metre
uniform vec2 u_center;   // map point at canvas centre (cx, cy)
uniform vec2 u_res;      // mask canvas size in device pixels
uniform float u_rot_cos; // cos(view rotation)
uniform float u_rot_sin; // sin(view rotation)

void main() {
  vec2 w = a_pos - u_center;
  float rx = w.x * u_rot_cos + w.y * u_rot_sin;
  float ry = w.x * u_rot_sin - w.y * u_rot_cos;
  float sx = rx * u_scale + u_res.x * 0.5;
  float sy = ry * u_scale + u_res.y * 0.5;
  gl_Position = vec4(sx / u_res.x * 2.0 - 1.0, 1.0 - sy / u_res.y * 2.0, 0.0, 1.0);
}`

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

out vec4 outColor;

void main() {
  outColor = vec4(1.0); // opaque white; alpha is the land mask
}`

export class LandMaskRenderer {
  constructor() {
    this.canvas = null
    this.gl = null
    this.program = null
    this.uniforms = {}
    this.layers = {}
    // Tile-group buffers mirroring the map's land-fill/land-fill-solid tiles:
    // group ('fill' | 'solid') -> Map(tileKey, layerName).
    this.tileLayers = { fill: new Map(), solid: new Map() }
    this.ok = false
    this._failed = false
  }

  _init() {
    if (this.ok) return true
    if (this._failed) return false
    try {
      const canvas = document.createElement('canvas')
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: true,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true
      })
      if (!gl) {
        this._failed = true
        return false
      }
      const compile = (type, source) => {
        const shader = gl.createShader(type)
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          const log = gl.getShaderInfoLog(shader) || 'unknown shader error'
          gl.deleteShader(shader)
          throw new Error(`land mask shader failed to compile: ${log}`)
        }
        return shader
      }
      const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER)
      const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER)
      const program = gl.createProgram()
      gl.attachShader(program, vs)
      gl.attachShader(program, fs)
      gl.linkProgram(program)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`land mask shader failed to link: ${gl.getProgramInfoLog(program) || 'unknown error'}`)
      }
      gl.disable(gl.DEPTH_TEST)
      gl.disable(gl.CULL_FACE)
      gl.disable(gl.STENCIL_TEST)
      gl.disable(gl.BLEND)
      gl.clearColor(0, 0, 0, 0)
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault()
        this.ok = false
      })
      this.canvas = canvas
      this.gl = gl
      this.program = program
      this.uniforms = {
        scale: gl.getUniformLocation(program, 'u_scale'),
        center: gl.getUniformLocation(program, 'u_center'),
        res: gl.getUniformLocation(program, 'u_res'),
        rotCos: gl.getUniformLocation(program, 'u_rot_cos'),
        rotSin: gl.getUniformLocation(program, 'u_rot_sin')
      }
      this.ok = true
      return true
    } catch {
      this._failed = true
      this.ok = false
      this.canvas = null
      this.gl = null
      return false
    }
  }

  _upload(buffer, name) {
    const info = parseSmcg(buffer)
    if (info.kind !== 7) {
      throw new Error(`unexpected land geometry kind ${info.kind} (expected 7)`)
    }
    const gl = this.gl
    const old = this.layers[name]
    if (old) {
      gl.deleteVertexArray(old.vao)
      gl.deleteBuffer(old.vbo)
      this.layers[name] = null
    }
    const vao = gl.createVertexArray()
    const vbo = gl.createBuffer()
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    // Raw SMCG upload: 16-byte header, vertices start at byte 16 (12-byte stride).
    gl.bufferData(gl.ARRAY_BUFFER, buffer, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 16)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    this.layers[name] = { vao, vbo, count: Math.floor(info.count / 3) * 3 }
  }

  _deleteLayer(name) {
    const gl = this.gl
    const old = this.layers[name]
    if (old && gl && !gl.isContextLost()) {
      gl.deleteVertexArray(old.vao)
      gl.deleteBuffer(old.vbo)
    }
    this.layers[name] = null
  }

  /** Upload one land tile buffer (group 'fill' or 'solid') into the mask
   *  renderer; called in parallel with the main map's land tile groups. */
  setTileBuffer(group, tileKey, buffer) {
    if (!this._init()) return false
    const g = group === 'solid' ? 'solid' : 'fill'
    const key = String(tileKey ?? '')
    if (!key) return false
    const name = `t:${g}:${key}`
    try {
      this._upload(buffer, name)
      this.tileLayers[g].set(key, name)
      return true
    } catch {
      this._deleteLayer(name)
      return false
    }
  }

  removeTileBuffer(group, tileKey) {
    const g = group === 'solid' ? 'solid' : 'fill'
    const key = String(tileKey ?? '')
    if (!this.tileLayers[g].has(key)) return false
    const name = this.tileLayers[g].get(key)
    this.tileLayers[g].delete(key)
    this._deleteLayer(name)
    return true
  }

  clearTileBuffers(group) {
    const g = group === 'solid' ? 'solid' : 'fill'
    let changed = false
    for (const name of this.tileLayers[g].values()) {
      if (this.layers[name]) {
        this._deleteLayer(name)
        changed = true
      }
    }
    this.tileLayers[g].clear()
    return changed
  }

  /** Upload the land/fill mask (lake holes cut out) and, when already
   *  available, the solid-land mask. Returns true when the renderer is ready. */
  setLandGeometry(landFillBuffer, landSolidBuffer = null) {
    if (!this._init()) return false
    try {
      this._upload(landFillBuffer, 'fill')
      if (landSolidBuffer) this._upload(landSolidBuffer, 'solid')
      return true
    } catch {
      this.layers = {}
      return false
    }
  }

  /** Upload the solid-land mask (land/fill-solid) when LAKES is first turned
   *  off (lazy). Returns true on success. */
  setLandSolid(landSolidBuffer) {
    if (!this._init()) return false
    try {
      this._upload(landSolidBuffer, 'solid')
      return true
    } catch {
      this.layers.solid = null
      return false
    }
  }

  /** Render the current land mask (land/fill while lakes are on, solid land
   *  while lakes are off) white on transparent at the map's view transform and
   *  device-pixel size. Returns the mask canvas, or null if unavailable. */
  render(view, W, H, lakesOn) {
    const gl = this.gl
    if (!this.ok || !gl || gl.isContextLost() || !this.program) return null
    if (!(W >= 2 && H >= 2) || !view.scale) return null
    const group = lakesOn ? 'fill' : 'solid'
    const tileMap = this.tileLayers[group]
    const tileNames = tileMap.size ? [...tileMap.values()] : []
    const legacy = this.layers[group]
    const drawNames = tileNames.length
      ? tileNames
      : legacy && legacy.count
        ? [group]
        : []
    if (!drawNames.length) return null
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W
      this.canvas.height = H
    }
    gl.viewport(0, 0, W, H)
    gl.disable(gl.BLEND)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this.program)
    const rot = Number.isFinite(view.rotation) ? view.rotation : 0
    gl.uniform1f(this.uniforms.scale, view.scale)
    gl.uniform2f(this.uniforms.center, view.cx, view.cy)
    gl.uniform2f(this.uniforms.res, W, H)
    gl.uniform1f(this.uniforms.rotCos, Math.cos(rot))
    gl.uniform1f(this.uniforms.rotSin, Math.sin(rot))
    for (const name of drawNames) {
      const layer = name === group ? legacy : this.layers[name]
      if (!layer || !layer.count) continue
      gl.bindVertexArray(layer.vao)
      gl.drawArrays(gl.TRIANGLES, 0, layer.count)
    }
    gl.bindVertexArray(null)
    return this.canvas
  }

  destroy() {
    const gl = this.gl
    if (gl && !gl.isContextLost()) {
      for (const layer of Object.values(this.layers)) {
        if (!layer) continue
        gl.deleteVertexArray(layer.vao)
        gl.deleteBuffer(layer.vbo)
      }
      if (this.program) gl.deleteProgram(this.program)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
    this.layers = {}
    this.tileLayers = { fill: new Map(), solid: new Map() }
    this.program = null
    this.gl = null
    this.canvas = null
    this.ok = false
  }
}
