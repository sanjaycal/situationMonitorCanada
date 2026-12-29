// Writer pipeline for Situation Monitor Canada (Addendum 31).
//
// One update run:
//   1. obtain source data (SMC_SOURCE_URL archive, or SMC_SOURCE_DIR for local dev)
//   2. build tiles with build_tiles.mjs (--source <data> --out <tmp>/tiles)
//   3. run live weather/temperature/transit refresh workers from the same image
//      (best-effort, bounded; SMC_WRITER_LIVE=0 disables)
//   4. upload derived API artifacts + precompressed siblings to
//      <prefix>/data/derived/... and live snapshots to <prefix>/data/derived/live/...
//   5. upload tiles to <prefix>/tiles/v1/... (catalog LAST)
//   6. write <prefix>/writer/status.json and <prefix>/generation.json
//
// Never logs secrets/tokens. Supports:
//   - GCS via storage.googleapis.com JSON/XML APIs with metadata-server token
//     (SMC_GCS_BUCKET / SMC_GCS_PREFIX / SMC_GCS_TOKEN)
//   - local directory output with SMC_DB_DIR (mirrors the prefix layout)
//   - local mock upload endpoint via SMC_GCS_UPLOAD_URL + SMC_GCS_UPLOAD_MOCK=1
//
// Env overrides for testing / tuning:
//   SMC_SOURCE_URL, SMC_SOURCE_DIR, SMC_SOURCE_SHA256
//   SMC_BUILD_TILES_SCRIPT (default sibling build_tiles.mjs)
//   SMC_WRITER_TMP
//   SMC_UPLOAD_CONCURRENCY (default 6)
//   SMC_GCS_UPLOAD_URL (override base upload endpoint, e.g. local mock server)
//   SMC_GCS_UPLOAD_MOCK=1 (simulate uploads if no upload URL)
//   SMC_SKIP_UNCHANGED_CHECK=1
//   SMC_WRITER_LIVE=0, SMC_LIVE_REFRESH_TIMEOUT_MS, SMC_LIVE_TRANSIT_TIMEOUT_MS
//   SMC_BLOOD_BINARY

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline as streamPipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const MIME_BY_EXT = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.br': 'application/octet-stream',
  '.gz': 'application/gzip',
}

function env(name, def = '') {
  const v = process.env[name]
  if (v === undefined || v === null) return def
  const s = String(v).trim()
  return s === '' ? def : s
}

function envInt(name, def, min = 0) {
  const raw = env(name)
  if (!raw) return def
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min) return def
  return Math.floor(n)
}

function nowIso() {
  return new Date().toISOString()
}

function contentTypeFor(key) {
  const dot = key.lastIndexOf('.')
  const ext = dot >= 0 ? key.slice(dot).toLowerCase() : ''
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function walkFiles(dir, out = [], relBase = '') {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    if (!ent || !ent.name || ent.name.startsWith('.')) continue
    const p = path.join(dir, ent.name)
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name
    if (ent.isDirectory()) {
      walkFiles(p, out, rel)
    } else if (ent.isFile()) {
      out.push({ abs: p, rel })
    }
  }
  return out
}

function copyFileAtomic(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  fs.copyFileSync(src, tmp)
  fs.renameSync(tmp, dst)
}

function copyDir(src, dst) {
  if (!isDir(src)) return
  for (const f of walkFiles(src)) {
    copyFileAtomic(f.abs, path.join(dst, ...f.rel.split('/')))
  }
}

function ensureSiblingsForFile(file, { quality = 5, skipIfLarger = 64 * 1024 * 1024 } = {}) {
  let st
  try {
    st = fs.statSync(file)
  } catch {
    return
  }
  if (!st.isFile() || st.size === 0 || st.size > skipIfLarger) return
  const brPath = `${file}.br`
  const gzPath = `${file}.gz`
  const haveBr = isFile(brPath) && fs.statSync(brPath).size > 0
  const haveGz = isFile(gzPath) && fs.statSync(gzPath).size > 0
  if (haveBr && haveGz) return
  const raw = fs.readFileSync(file)
  if (!haveBr) {
    const br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: Math.min(11, Math.max(0, quality)),
        [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    fs.writeFileSync(brPath, br)
  }
  if (!haveGz) {
    const gz = zlib.gzipSync(raw, { level: 6 })
    fs.writeFileSync(gzPath, gz)
  }
}

function ensureSiblingsInTree(root, { skipRel = () => false } = {}) {
  if (!isDir(root)) return
  for (const f of walkFiles(root)) {
    if (f.rel.endsWith('.br') || f.rel.endsWith('.gz')) continue
    if (skipRel(f.rel)) continue
    ensureSiblingsForFile(f.abs)
  }
}

async function runCommand(cmd, args, { cwd = undefined, env: extraEnv = {}, prefix = '[writer]' } = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let tail = ''
    const onData = (chunk) => {
      const text = chunk.toString('utf8')
      tail = (tail + text).slice(-4000)
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) console.log(`${prefix} ${line}`)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (err) => reject(new Error(`${cmd} failed to start: ${err?.message || err}`)))
    child.on('close', (code, signal) => {
      if (code === 0) resolve({ code, signal, tail })
      else reject(new Error(`${cmd} exited ${code ?? signal}: ${tail.slice(-1000)}`))
    })
  })
}

// ------------------------------------------------------------ GCS auth/upload

let tokenCache = { token: null, expiresAt: 0 }

async function metadataToken({ force = false } = {}) {
  const envTok = env('SMC_GCS_TOKEN')
  if (envTok) return envTok
  if (!force && tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) return tokenCache.token
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(2500) },
    )
    if (!res.ok) return null
    const j = await res.json()
    if (!j || typeof j.access_token !== 'string' || !j.access_token) return null
    const expiresIn = Number(j.expires_in) || 3600
    tokenCache = { token: j.access_token, expiresAt: Date.now() + expiresIn * 1000 }
    return tokenCache.token
  } catch {
    return null
  }
}

function normalizeSourceUrl(raw) {
  const u = String(raw || '').trim()
  if (!u) return ''
  if (u.startsWith('gs://')) {
    const rest = u.slice(5)
    const slash = rest.indexOf('/')
    if (slash <= 0) throw new Error('invalid gs:// source URL')
    const bucket = rest.slice(0, slash)
    const key = rest.slice(slash + 1)
    return `https://storage.googleapis.com/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
  }
  if (u.startsWith('file://')) return fileURLToPath(u)
  if (u.startsWith('http://') || u.startsWith('https://')) return u
  if (u.startsWith('/')) return u
  throw new Error('SMC_SOURCE_URL must be http(s)://, gs://, file:// or an absolute path')
}

async function downloadSource(sourceUrlRaw, destPath, log) {
  const src = normalizeSourceUrl(sourceUrlRaw)
  if (!src) throw new Error('SMC_SOURCE_URL is not configured')
  if (!src.startsWith('http://') && !src.startsWith('https://')) {
    if (!isFile(src)) throw new Error(`source archive not found: ${src}`)
    return { path: src, owned: false, source: src }
  }
  const timeoutMs = envInt('SMC_SOURCE_TIMEOUT_MS', 20 * 60 * 1000, 5000)
  const tryFetch = async (token) => {
    const headers = { 'User-Agent': 'situation-monitor-canada-writer/0.1' }
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetch(src, { redirect: 'follow', headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok || !res.body) {
      // Drain small error bodies only; never log credentials.
      try {
        await res.body?.cancel()
      } catch {}
      return { ok: false, status: res.status }
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    await streamPipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath))
    return { ok: true, status: res.status }
  }
  log('downloading source archive')
  let out = await tryFetch(null)
  if (!out.ok && (out.status === 401 || out.status === 403)) {
    const tok = await metadataToken()
    if (tok) out = await tryFetch(tok)
  }
  if (!out.ok) throw new Error(`source download failed (HTTP ${out.status})`)
  const expectSha = env('SMC_SOURCE_SHA256').toLowerCase()
  if (expectSha) {
    const h = crypto.createHash('sha256')
    await streamPipeline(fs.createReadStream(destPath), h)
    const got = h.digest('hex')
    if (got !== expectSha) throw new Error('source archive SHA-256 mismatch')
  }
  const fd = fs.openSync(destPath, 'r')
  const magic = Buffer.alloc(2)
  try {
    fs.readSync(fd, magic, 0, 2, 0)
  } finally {
    fs.closeSync(fd)
  }
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) {
    throw new Error('source archive is not gzip-compressed')
  }
  return { path: destPath, owned: true, source: src }
}

function findDataRoot(extractDir) {
  const candidates = [
    extractDir,
    path.join(extractDir, 'data'),
    path.join(extractDir, 'backend', 'data'),
  ]
  for (const c of candidates) {
    if (isDir(path.join(c, 'derived'))) return c
  }
  // One extra level for archives wrapped in a single directory.
  try {
    for (const ent of fs.readdirSync(extractDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      for (const sub of ['', 'data', 'backend/data']) {
        const c = path.join(extractDir, ent.name, ...sub.split('/').filter(Boolean))
        if (isDir(path.join(c, 'derived'))) return c
      }
    }
  } catch {}
  return null
}

function resolveBloodBinary() {
  const candidates = [
    env('SMC_BLOOD_BINARY'),
    path.resolve(HERE, '..', 'situation-monitor'),
    '/app/backend/situation-monitor',
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK)
      return c
    } catch {}
  }
  return null
}

function makeLiveWorkdir(workRoot, dataDir, log) {
  const liveCwd = path.join(workRoot, 'live-cwd')
  fs.mkdirSync(liveCwd, { recursive: true })
  const scriptsDst = path.join(liveCwd, 'scripts')
  fs.mkdirSync(scriptsDst, { recursive: true })
  // Copy only the runtime .mjs workers/helpers (scripts resolve their data
  // dir relative to their own location, so a real copy keeps writes isolated).
  for (const ent of fs.readdirSync(HERE)) {
    if (ent.endsWith('.mjs')) {
      try {
        fs.copyFileSync(path.join(HERE, ent), path.join(scriptsDst, ent))
      } catch {}
    }
  }
  const dataLink = path.join(liveCwd, 'data')
  try {
    fs.symlinkSync(path.resolve(dataDir), dataLink, 'dir')
  } catch (e) {
    if (!isDir(dataLink)) throw e
  }
  for (const d of ['transit/tmp', 'ready/weather', 'ready/temperature', 'ready/transit', 'ready/refresh']) {
    try {
      fs.mkdirSync(path.join(dataDir, d), { recursive: true })
    } catch {}
  }
  return { liveCwd, scriptsDst }
}

function spawnWorker(bloodBinary, role, liveCwd, log) {
  const child = spawn(bloodBinary, [], {
    cwd: liveCwd,
    env: { ...process.env, SMC_ROLE: role, SMC_SERVER_PID: String(process.pid) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const prefix = `[writer][${role}]`
  let tail = ''
  const onData = (chunk) => {
    const text = chunk.toString('utf8')
    tail = (tail + text).slice(-3000)
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) console.log(`${prefix} ${line}`)
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  child.on('error', (err) => {
    log(`${role} worker failed to start: ${err?.message || err}`)
  })
  return {
    child,
    tail: () => tail,
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return
  try {
    child.kill('SIGTERM')
  } catch {}
  for (let i = 0; i < 15; i++) {
    if (child.exitCode !== null) return
    await new Promise((r) => setTimeout(r, 100))
  }
  try {
    child.kill('SIGKILL')
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForPointers(files, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let all = true
    for (const f of files) {
      if (!isFile(f)) {
        all = false
        break
      }
      try {
        JSON.parse(fs.readFileSync(f, 'utf8'))
      } catch {
        all = false
        break
      }
    }
    if (all) return true
    if (child && child.exitCode !== null) {
      // Give the filesystem a moment, then stop waiting if the worker exited.
      await sleep(100)
      return files.every((f) => isFile(f))
    }
    await sleep(250)
  }
  return false
}

async function stageLiveSnapshots(workRoot, dataDir, log) {
  const result = {
    enabled: false,
    weather: false,
    temperature: false,
    transit: false,
    warnings: [],
    outDir: null,
  }
  if (env('SMC_WRITER_LIVE') === '0') {
    result.warnings.push('live refresh disabled by SMC_WRITER_LIVE=0')
    return result
  }
  const blood = resolveBloodBinary()
  if (!blood) {
    result.warnings.push('situation-monitor binary unavailable for live refresh')
    return result
  }
  result.enabled = true
  let { liveCwd } = makeLiveWorkdir(workRoot, dataDir, log)

  // Weather + temperature refresh worker (bounded).
  const refreshTimeout = envInt('SMC_LIVE_REFRESH_TIMEOUT_MS', 120_000, 1000)
  const weatherPtr = path.join(dataDir, 'ready', 'weather', 'current.json')
  const tempPtr = path.join(dataDir, 'ready', 'temperature', 'current.json')
  const refreshW = spawnWorker(blood, 'refresh', liveCwd, log)
  try {
    await waitForPointers([weatherPtr, tempPtr], refreshTimeout, refreshW.child)
  } finally {
    await stopChild(refreshW.child)
  }
  const ptrReady = (p) => {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      return !!(j && j.ready)
    } catch {
      return false
    }
  }
  result.weather = ptrReady(weatherPtr)
  result.temperature = ptrReady(tempPtr)
  if (!result.weather) result.warnings.push('weather refresh produced no ready snapshot')
  if (!result.temperature) result.warnings.push('temperature refresh produced no ready snapshot')

  // Transit worker (bounded, only when static caches exist in the source data).
  const transitRoot = path.join(dataDir, 'transit')
  const cities = []
  if (isDir(transitRoot)) {
    for (const ent of fs.readdirSync(transitRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && isDir(path.join(transitRoot, ent.name, 'static'))) cities.push(ent.name)
    }
  }
  if (cities.length === 0) {
    result.warnings.push('no transit static caches in source data; skipped live transit')
  } else {
    let keysJson = {}
    try {
      keysJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'transit', 'keys.json'), 'utf8')) || {}
    } catch {}
    const hasKey = (city, envName, keyName) =>
      !!env(envName) || (typeof keysJson[keyName] === 'string' && keysJson[keyName].trim() !== '')
    const expectedCities = cities.filter((c) => {
      if (c === 'vancouver') return hasKey(c, 'SMC_TRANSLINK_API_KEY', 'translink')
      if (c === 'ottawa') return hasKey(c, 'SMC_OCTRANSPO_KEY', 'octranspo')
      if (c === 'montreal') return hasKey(c, 'SMC_STM_API_KEY', 'stm')
      return true
    })
    const transitTimeout = envInt('SMC_LIVE_TRANSIT_TIMEOUT_MS', 90_000, 1000)
    const ptrs = expectedCities.map((c) => path.join(dataDir, 'ready', 'transit', c, 'current.json'))
    const transitW = spawnWorker(blood, 'worker', liveCwd, log)
    try {
      await waitForPointers(ptrs, transitTimeout, transitW.child)
    } finally {
      await stopChild(transitW.child)
      // Kill the detached prefetcher spawned by the transit worker; wait until
      // the process is gone so it can't keep polling feeds after cleanup.
      try {
        const pidPath = path.join(dataDir, 'transit', 'tmp', 'prefetch.pid')
        let pid = null
        if (isFile(pidPath)) {
          try {
            const j = JSON.parse(fs.readFileSync(pidPath, 'utf8'))
            if (j && Number.isInteger(j.pid) && j.pid > 1) pid = j.pid
          } catch {}
        }
        if (pid) {
          try {
            process.kill(pid, 'SIGTERM')
          } catch {}
          for (let i = 0; i < 20; i++) {
            try {
              process.kill(pid, 0)
            } catch {
              pid = null
              break
            }
            await sleep(50)
          }
          if (pid) {
            try {
              process.kill(pid, 'SIGKILL')
            } catch {}
          }
        }
      } catch {}
    }
    result.transit = ptrs.some((p) => isFile(p))
    if (!result.transit) result.warnings.push('transit worker produced no ready snapshots')
  }

  // Stage only the current live generations into a clean upload tree.
  const outDir = path.join(workRoot, 'live-out')
  fs.mkdirSync(outDir, { recursive: true })
  const readyWeather = path.join(dataDir, 'ready', 'weather')
  if (isDir(readyWeather)) copyDir(readyWeather, path.join(outDir, 'weather', 'ready'))
  const weatherCache = path.join(dataDir, 'weather')
  for (const name of ['alerts.json', 'alerts.json.br', 'alerts.json.gz', 'fill.bin', 'fill.bin.br', 'fill.bin.gz', 'borders.bin', 'borders.bin.br', 'borders.bin.gz']) {
    const src = path.join(weatherCache, name)
    if (isFile(src)) copyFileAtomic(src, path.join(outDir, 'weather', 'cache', name))
  }
  const readyTemp = path.join(dataDir, 'ready', 'temperature')
  if (isDir(readyTemp)) copyDir(readyTemp, path.join(outDir, 'temperature', 'ready'))
  for (const city of cities) {
    const cityReady = path.join(dataDir, 'ready', 'transit', city)
    const cur = path.join(cityReady, 'current.json')
    if (!isFile(cur)) continue
    copyFileAtomic(cur, path.join(outDir, 'transit', 'ready', city, 'current.json'))
    let dir = ''
    try {
      dir = String(JSON.parse(fs.readFileSync(cur, 'utf8')).dir || '')
    } catch {}
    if (dir && dir !== '.' && dir !== '..' && !dir.includes('/')) {
      const genDir = path.join(cityReady, dir)
      if (isDir(genDir)) {
        copyDir(genDir, path.join(outDir, 'transit', 'ready', city, dir))
      }
    }
  }
  // Add missing siblings for small live artifacts; skip the big binary blobs
  // and per-stop detail trees (reader falls back to raw / gzip where present).
  ensureSiblingsInTree(outDir, {
    skipRel: (rel) =>
      rel.includes('/routes-detail/') ||
      rel.includes('/alerts/') ||
      rel.endsWith('arrivals.bin') ||
      rel.endsWith('stops.frag') ||
      rel.endsWith('arrivals.idx') ||
      rel.endsWith('stops.idx'),
  })
  result.outDir = outDir
  return result
}

// ------------------------------------------------------------ uploader

class DbUploader {
  constructor(log) {
    this.log = log
    this.dbDir = env('SMC_DB_DIR')
    this.bucket = env('SMC_GCS_BUCKET', 'situation-monitor-canada-bucket')
    this.prefix = env('SMC_GCS_PREFIX', 'smc-db').replace(/^\/+|\/+$/g, '')
    this.uploadUrl = env('SMC_GCS_UPLOAD_URL')
    this.mock = env('SMC_GCS_UPLOAD_MOCK') === '1'
    this.concurrency = envInt('SMC_UPLOAD_CONCURRENCY', 6, 1)
    this.uploaded = 0
    this.skipped = 0
    this.errors = []
    this.aborted = false
    this.token = null
    this.tokenExpiresAt = 0
    this.tokenUnavailable = false
    this.existing = new Map()
    this.localMode = !!this.dbDir
    this.initialized = false
  }

  objectName(dbKey) {
    const clean = dbKey.replace(/^\/+/, '')
    return this.prefix ? `${this.prefix}/${clean}` : clean
  }

  async init() {
    if (this.initialized) return
    this.initialized = true
    if (this.localMode) {
      fs.mkdirSync(this.dbDir, { recursive: true })
      return
    }
    const defaultUploadBase = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o`
    if (!this.uploadUrl) this.uploadUrl = defaultUploadBase
    if (this.mock && !env('SMC_GCS_UPLOAD_URL')) return
    const isLocalMock = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(this.uploadUrl)
    this.token = await metadataToken()
    if (env('SMC_SKIP_UNCHANGED_CHECK') !== '1' && !isLocalMock) {
      await this.loadExisting()
    }
  }

  async refreshToken() {
    this.token = await metadataToken({ force: true })
    return this.token
  }

  async loadExisting() {
    if (!this.token) return
    const apiBase = env('SMC_GCS_API_BASE', 'https://storage.googleapis.com')
    let pageToken = ''
    let pages = 0
    try {
      do {
        const params = new URLSearchParams({
          prefix: this.prefix ? `${this.prefix}/` : '',
          fields: 'items(name,size,md5Hash),nextPageToken',
          maxResults: '1000',
        })
        if (pageToken) params.set('pageToken', pageToken)
        const url = `${apiBase}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${params.toString()}`
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': 'situation-monitor-canada-writer/0.1' },
          signal: AbortSignal.timeout(30_000),
        })
        if (!res.ok) {
          this.log(`object listing skipped (HTTP ${res.status}); uploading all files`)
          return
        }
        const j = await res.json()
        if (Array.isArray(j.items)) {
          for (const it of j.items) {
            if (it && it.name) {
              this.existing.set(it.name, {
                size: Number(it.size) || 0,
                md5: typeof it.md5Hash === 'string' ? it.md5Hash : '',
              })
            }
          }
        }
        pageToken = j.nextPageToken || ''
        pages += 1
      } while (pageToken && pages < 500)
      this.log(`existing DB objects listed: ${this.existing.size}`)
    } catch (e) {
      this.log(`object listing unavailable (${e?.message || e}); uploading all files`)
    }
  }

  async putBytes(bytes, dbKey, { contentType = null } = {}) {
    if (this.aborted) return false
    const key = dbKey.replace(/^\/+/, '')
    if (this.localMode) {
      const dst = path.join(this.dbDir, ...key.split('/'))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      const tmp = `${dst}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
      fs.writeFileSync(tmp, bytes)
      fs.renameSync(tmp, dst)
      this.uploaded += 1
      return true
    }
    const objName = this.objectName(key)
    const md5 = crypto.createHash('md5').update(bytes).digest('base64')
    const existing = this.existing.get(objName)
    if (existing && existing.size === bytes.length && existing.md5 && existing.md5 === md5) {
      this.skipped += 1
      return true
    }
    if (this.mock && !this.uploadUrl) {
      this.uploaded += 1
      return true
    }
    const ct = contentType || contentTypeFor(key)
    let lastStatus = 0
    for (let attempt = 1; attempt <= 3; attempt++) {
      let token = this.token
      if (!token && !this.mock && !this.tokenUnavailable) {
        token = await metadataToken()
        if (!token) this.tokenUnavailable = true
      }
      const headers = {
        'Content-Type': ct,
        'User-Agent': 'situation-monitor-canada-writer/0.1',
      }
      if (token) headers.Authorization = `Bearer ${token}`
      const sep = this.uploadUrl.includes('?') ? '&' : '?'
      const url = `${this.uploadUrl}${sep}uploadType=media&name=${encodeURIComponent(objName)}`
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: bytes,
          signal: AbortSignal.timeout(120_000),
        })
        if (res.ok) {
          try {
            await res.body?.cancel()
          } catch {}
          this.uploaded += 1
          return true
        }
        lastStatus = res.status
        try {
          await res.body?.cancel()
        } catch {}
        if ((res.status === 401 || res.status === 403) && attempt < 3) {
          const fresh = await this.refreshToken()
          if (fresh) continue
        }
        if (res.status === 429 || res.status >= 500) {
          await sleep(300 * Math.pow(2, attempt - 1))
          continue
        }
        break
      } catch (e) {
        if (attempt < 3) {
          await sleep(300 * Math.pow(2, attempt - 1))
          continue
        }
      }
    }
    const msg = `${key}: upload failed${lastStatus ? ` (HTTP ${lastStatus})` : ''}`
    this.errors.push(msg)
    if (this.errors.length >= 8) this.aborted = true
    return false
  }

  async putFile(absPath, dbKey) {
    if (this.aborted) return false
    let bytes
    try {
      bytes = fs.readFileSync(absPath)
    } catch (e) {
      this.errors.push(`${dbKey}: read failed`)
      if (this.errors.length >= 8) this.aborted = true
      return false
    }
    return await this.putBytes(bytes, dbKey)
  }

  async putTree(baseDir, keyPrefix, { exclude = () => false, onProgress = null } = {}) {
    const files = walkFiles(baseDir).filter((f) => !exclude(f.rel))
    let next = 0
    let done = 0
    const workers = []
    const runOne = async () => {
      while (!this.aborted) {
        const i = next
        next += 1
        if (i >= files.length) return
        const f = files[i]
        await this.putFile(f.abs, `${keyPrefix}/${f.rel}`)
        done += 1
        if (onProgress && (done % 1000 === 0 || done === files.length)) onProgress(done, files.length)
      }
    }
    for (let w = 0; w < this.concurrency; w++) workers.push(runOne())
    await Promise.all(workers)
    return { total: files.length, done }
  }
}

// ------------------------------------------------------------ pipeline

function ensureLegacyRoadArtifacts(dataDir, log) {
  // Legacy compatibility routes (/api/base/geometry/roads, /api/base/road-labels)
  // when the source archive only has the 2026 RNF artifacts under derived/rnf/.
  const derived = path.join(dataDir, 'derived')
  const rnf = path.join(derived, 'rnf')
  if (!isDir(rnf)) return
  const rootLabels = path.join(derived, 'road_labels.json')
  const rnfLabels = path.join(rnf, 'road_labels.json')
  if (!isFile(rootLabels) && isFile(rnfLabels)) {
    copyFileAtomic(rnfLabels, rootLabels)
    log('legacy road_labels.json populated from derived/rnf/road_labels.json')
  }
  const rootRoads = path.join(derived, 'roads.bin')
  if (isFile(rootRoads)) return
  const chunks = []
  let count = 0
  let kind = 11
  for (const rank of [1, 2, 3, 4]) {
    const p = path.join(rnf, `rank${rank}.bin`)
    if (!isFile(p)) continue
    let buf
    try {
      buf = fs.readFileSync(p)
    } catch {
      continue
    }
    if (buf.length < 16 || buf.toString('ascii', 0, 4) !== 'SMCG' || buf[4] !== 1) continue
    const n = buf.readUInt32LE(8)
    const need = 16 + n * 12
    if (buf.length < need) continue
    kind = buf[5] || kind
    count += n
    chunks.push(buf.subarray(16, need))
  }
  if (chunks.length === 0) return
  const header = Buffer.alloc(16)
  header.write('SMCG', 0, 'ascii')
  header[4] = 1
  header[5] = kind
  header.writeUInt32LE(count >>> 0, 8)
  fs.writeFileSync(rootRoads, Buffer.concat([header, ...chunks]))
  log(`legacy roads.bin populated from RNF ranks 1-4 (${count} vertices)`)
}

function readBuildReport(outDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(outDir, 'build-report.json'), 'utf8'))
  } catch {
    return null
  }
}

function findTileRoot(outDir) {
  const direct = path.join(outDir, 'tiles', 'v1')
  if (isDir(direct) && isFile(path.join(direct, 'catalog.json'))) return direct
  const v1 = path.join(outDir, 'v1')
  if (isDir(v1) && isFile(path.join(v1, 'catalog.json'))) return v1
  return null
}

export async function runUpdatePipeline({ onProgress = null } = {}) {
  const startedAt = nowIso()
  const t0 = Date.now()
  const generation = env('SMC_GENERATION') || `${startedAt.replace(/[-:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`
  const log = (...a) => console.log('[writer]', ...a)
  const warnings = []
  const errors = []
  const result = {
    ok: false,
    generation,
    started_at: startedAt,
    finished_at: '',
    tiles_written: 0,
    objects_uploaded: 0,
    objects_skipped: 0,
    errors,
    warnings,
    live: { weather: false, temperature: false, transit: false },
  }
  const tmpBase = env('SMC_WRITER_TMP', os.tmpdir())
  fs.mkdirSync(tmpBase, { recursive: true })
  const workRoot = fs.mkdtempSync(path.join(tmpBase, 'smc-writer-'))
  const archivePath = path.join(workRoot, 'source.tar.gz')
  let dataDir = null
  let sourceDirOwned = false
  const uploader = new DbUploader(log)
  try {
    const sourceDirEnv = env('SMC_SOURCE_DIR')
    if (sourceDirEnv) {
      dataDir = path.resolve(sourceDirEnv)
      if (!isDir(path.join(dataDir, 'derived'))) throw new Error(`SMC_SOURCE_DIR has no derived/: ${dataDir}`)
      log(`using local source directory ${dataDir}`)
    } else {
      const sourceUrl = env('SMC_SOURCE_URL', 'https://storage.googleapis.com/situation-monitor-canada-bucket/smc-data.tar.gz')
      const dl = await downloadSource(sourceUrl, archivePath, log)
      if (dl.owned) sourceDirOwned = true
      const extractDir = path.join(workRoot, 'extract')
      fs.mkdirSync(extractDir, { recursive: true })
      log('extracting source archive')
      await runCommand('tar', ['-xzf', dl.path, '-C', extractDir], { prefix: '[writer][extract]' })
      if (dl.owned) {
        try {
          fs.rmSync(dl.path, { force: true })
        } catch {}
      }
      dataDir = findDataRoot(extractDir)
      if (!dataDir) throw new Error('source archive does not contain derived/ data')
      sourceDirOwned = true
      log(`source data root: ${path.relative(workRoot, dataDir) || '.'}`)
    }

    // Live refresh FIRST (best effort): weather/temperature workers write
    // dataDir/weather and dataDir/temperature, which build_tiles.mjs turns into
    // fresh weather/temperature tiles; transit ready artifacts are staged too.
    let liveOut = null
    try {
      const live = await stageLiveSnapshots(workRoot, dataDir, log)
      result.live = { weather: live.weather, temperature: live.temperature, transit: live.transit }
      for (const w of live.warnings) warnings.push(w)
      liveOut = live.outDir
    } catch (e) {
      warnings.push(`live refresh failed: ${e?.message || e}`)
      log(`live refresh warning: ${e?.message || e}`)
    }

    // Build tiles.
    const builder = env('SMC_BUILD_TILES_SCRIPT') || path.join(HERE, 'build_tiles.mjs')
    if (!isFile(builder)) throw new Error(`tile builder not found: ${builder}`)
    const tileOut = path.join(workRoot, 'tiles')
    fs.mkdirSync(tileOut, { recursive: true })
    log('building tiles')
    await runCommand(process.execPath, [builder, '--source', dataDir, '--out', tileOut], {
      prefix: '[writer][tiles]',
    })
    const tileV1 = findTileRoot(tileOut)
    if (!tileV1) throw new Error('tile builder did not produce tiles/v1/catalog.json')
    const report = readBuildReport(tileOut)
    let tileFiles = walkFiles(tileV1)
    result.tiles_written = report && Number.isFinite(report.tiles_written)
      ? report.tiles_written
      : tileFiles.filter((f) => !f.rel.endsWith('.br') && !f.rel.endsWith('.gz')).length

    // Free temporary worker/static extraction trees before uploading when we
    // own the extracted source (keeps peak container disk within 4 GiB).
    if (sourceDirOwned) {
      for (const sub of ['transit', 'ready', 'weather', 'temperature', 'raw']) {
        try {
          fs.rmSync(path.join(dataDir, sub), { recursive: true, force: true })
        } catch {}
      }
    }

    ensureLegacyRoadArtifacts(dataDir, log)
    ensureSiblingsInTree(path.join(dataDir, 'derived'))
    ensureSiblingsInTree(tileV1)

    await uploader.init()
    if (onProgress) onProgress({ phase: 'upload', generation })
    log(`uploading ${path.join(dataDir, 'derived')} -> data/derived/`)
    const derivedRes = await uploader.putTree(path.join(dataDir, 'derived'), 'data/derived', {
      onProgress: (d, t) => {
        if (d % 2000 === 0 || d === t) log(`derived upload ${d}/${t}`)
      },
    })
    if (uploader.errors.length > 0) throw new Error(`derived upload failed: ${uploader.errors[0]}`)

    if (liveOut) {
      log('uploading live snapshots -> data/derived/live/')
      await uploader.putTree(liveOut, 'data/derived/live')
      if (uploader.errors.length > 0) throw new Error(`live upload failed: ${uploader.errors[0]}`)
    }

    log(`uploading tiles -> tiles/v1/ (${tileFiles.length} files)`)
    await uploader.putTree(tileV1, 'tiles/v1', {
      exclude: (rel) => rel === 'catalog.json' || rel === 'catalog.json.br' || rel === 'catalog.json.gz',
      onProgress: (d, t) => {
        if (d % 2000 === 0 || d === t) log(`tile upload ${d}/${t}`)
      },
    })
    if (uploader.errors.length > 0) throw new Error(`tile upload failed: ${uploader.errors[0]}`)

    // Catalog last (siblings then raw JSON marker).
    for (const name of ['catalog.json.br', 'catalog.json.gz', 'catalog.json']) {
      const p = path.join(tileV1, name)
      if (isFile(p)) {
        if (!(await uploader.putFile(p, `tiles/v1/${name}`))) {
          throw new Error(`catalog upload failed: ${uploader.errors[uploader.errors.length - 1] || name}`)
        }
      }
    }
    if (uploader.errors.length > 0) throw new Error('catalog upload failed')

    const finishedAt = nowIso()
    result.ok = true
    result.finished_at = finishedAt
    result.objects_uploaded = uploader.uploaded
    result.objects_skipped = uploader.skipped
    result.catalog_version = report?.version ?? 1
    result.catalog_generated_at = report?.generated_at || finishedAt
    result.build_seconds = report?.build_seconds ?? null
    result.duration_ms = Date.now() - t0
    result.live_uploads = !!liveOut
  } catch (e) {
    result.ok = false
    result.finished_at = nowIso()
    result.errors = [...errors, uploader.errors[0] || e?.message || String(e)]
    result.objects_uploaded = uploader.uploaded
    result.objects_skipped = uploader.skipped
    result.duration_ms = Date.now() - t0
    log(`update failed: ${result.errors[result.errors.length - 1]}`)
  } finally {
    // Always record status (best effort).
    try {
      if (!uploader.initialized) await uploader.init()
      const status = { ...result, generation, updated_at: nowIso() }
      uploader.aborted = false
      await uploader.putBytes(Buffer.from(JSON.stringify(status, null, 2) + '\n'), 'writer/status.json', {
        contentType: 'application/json',
      })
      if (result.ok) {
        await uploader.putBytes(
          Buffer.from(JSON.stringify({ generation, finished_at: result.finished_at, catalog_generated_at: result.catalog_generated_at }, null, 2) + '\n'),
          'generation.json',
          { contentType: 'application/json' },
        )
      }
    } catch {}
    try {
      fs.rmSync(workRoot, { recursive: true, force: true })
    } catch {}
  }
  return result
}

export { HERE as WRITER_SCRIPTS_DIR }
