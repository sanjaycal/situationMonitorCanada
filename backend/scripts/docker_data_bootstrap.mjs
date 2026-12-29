#!/usr/bin/env node
// LEGACY (pre-Addendum 31). The reader no longer downloads or extracts the data
// archive (it serves the frontend immediately and reads from the GCS DB); the
// writer rebuilds/uploads tiles from the source archive via writer_pipeline.mjs.
// Kept only for local/reference use; docker-entrypoint.sh does not invoke it.
//
// Container-startup data bootstrap.
//
// Images never contain prepared data (see NOTICE.md: data belongs to its owners
// and is not committed). When SMC_DATA_URL is set, the container downloads a
// prepared data archive at startup into backend/data (default: ./data), verifies
// it, extracts it atomically and records a marker so later starts on the same
// volume skip the download.
//
// Environment:
//   SMC_DATA_URL      https://…, http://… or gs://bucket/key (a .tar.gz archive
//                     whose contents are relative to backend/data, e.g. derived/)
//   SMC_DATA_SHA256   optional expected SHA-256 (hex) of the archive
//   SMC_DATA_DIR      target data directory (default: ./data relative to cwd)
//   SMC_DATA_FORCE=1  re-download even when the marker matches / data exists
//
// Private GCS objects: when a storage.googleapis.com fetch returns 401/403 the
// script tries the Cloud Run / GCE metadata-server service-account token
// (needs storage.objectViewer on the bucket).
//
// Never prints credentials or the contents of files. Exits non-zero on a
// requested-but-failed bootstrap so the container fails fast.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const log = (...a) => console.log('[data-bootstrap]', ...a)
const fail = (msg) => {
  console.error('[data-bootstrap] ERROR:', msg)
  process.exit(1)
}

const dataDir = path.resolve(process.cwd(), process.env.SMC_DATA_DIR || 'data')
const rawUrl = (process.env.SMC_DATA_URL || '').trim()
const force = process.env.SMC_DATA_FORCE === '1'
const expectSha = (process.env.SMC_DATA_SHA256 || '').trim().toLowerCase()
const MARKER = path.join(dataDir, '.smc-data.json')

const REQUIRED = [
  'derived/land_fill.bin',
  'derived/land_fill_solid.bin',
  'derived/coastline.bin',
  'derived/lake_shores.bin',
  'derived/province_borders.bin',
  'derived/elections/2025/meta.json',
  'derived/elections/2021/meta.json'
]

function hasData(dir) {
  return REQUIRED.every((rel) => {
    try {
      return fs.statSync(path.join(dir, rel)).isFile()
    } catch {
      return false
    }
  })
}

function readMarker() {
  try {
    return JSON.parse(fs.readFileSync(MARKER, 'utf8'))
  } catch {
    return null
  }
}

function urlHash(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex')
}

function normalizeUrl(u) {
  if (u.startsWith('gs://')) {
    const rest = u.slice('gs://'.length)
    const slash = rest.indexOf('/')
    if (slash <= 0) fail('invalid gs:// URL (expected gs://bucket/key)')
    const bucket = rest.slice(0, slash)
    const key = rest.slice(slash + 1)
    return { url: `https://storage.googleapis.com/${bucket}/${encodeURI(key)}`, gcs: true }
  }
  let parsed
  try {
    parsed = new URL(u)
  } catch {
    fail('SMC_DATA_URL is not a valid URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    fail('SMC_DATA_URL must be http(s):// or gs://')
  }
  // The GCS console "storage.cloud.google.com" URL redirects browsers to a
  // Google login page; the direct API host serves public objects (and accepts
  // metadata-server bearer tokens for private ones).
  if (parsed.hostname === 'storage.cloud.google.com') {
    return { url: `https://storage.googleapis.com${parsed.pathname}${parsed.search}`, gcs: true }
  }
  return { url: parsed.toString(), gcs: parsed.hostname === 'storage.googleapis.com' }
}

async function metadataToken() {
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(2500) }
    )
    if (!res.ok) return null
    const j = await res.json()
    return typeof j.access_token === 'string' && j.access_token ? j.access_token : null
  } catch {
    return null
  }
}

async function download(url, dest, isGcs) {
  const doFetch = async (headers) => {
    const res = await fetch(url, { redirect: 'follow', headers })
    if (!res.ok || !res.body) return { res, contentType: res.headers.get('content-type') || '' }
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest))
    return { res, contentType: res.headers.get('content-type') || '' }
  }
  let out = await doFetch({})
  if ((out.res.status === 401 || out.res.status === 403) && isGcs) {
    const token = await metadataToken()
    if (token) {
      out = await doFetch({ Authorization: `Bearer ${token}` })
    }
  }
  if (!out.res.ok) {
    let detail = ''
    try {
      const txt = await out.res.text()
      detail = txt ? ' — ' + txt.slice(0, 180).replace(/\s+/g, ' ') : ''
    } catch {}
    throw new Error(`HTTP ${out.res.status}${detail}`)
  }
  // Fail fast with a useful message if the URL returned HTML (e.g. a Google
  // login redirect) or anything else that isn't a gzip archive.
  const fd = fs.openSync(dest, 'r')
  const magic = Buffer.alloc(2)
  try {
    fs.readSync(fd, magic, 0, 2, 0)
  } finally {
    fs.closeSync(fd)
  }
  if (magic[0] !== 0x1f || magic[1] !== 0x8b) {
    const ct = out.contentType || 'unknown content-type'
    const hint = /text\/html/i.test(ct)
      ? ' (got an HTML page — likely a Google login redirect; use https://storage.googleapis.com/<bucket>/<object> or gs://…)'
      : ''
    throw new Error(`downloaded content is not a gzip archive (Content-Type: ${ct})${hint}; check SMC_DATA_URL`)
  }
}

async function sha256File(file) {
  const h = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(file), h)
  return h.digest('hex')
}

function findRoot(tmpRoot) {
  const candidates = [tmpRoot, path.join(tmpRoot, 'data'), path.join(tmpRoot, 'backend', 'data')]
  for (const c of candidates) {
    if (hasData(c)) return c
  }
  return null
}

function moveInto(srcRoot, dstRoot) {
  fs.mkdirSync(dstRoot, { recursive: true })
  for (const name of fs.readdirSync(srcRoot)) {
    const src = path.join(srcRoot, name)
    const dst = path.join(dstRoot, name)
    fs.rmSync(dst, { recursive: true, force: true })
    fs.renameSync(src, dst)
  }
}

async function main() {
  const have = hasData(dataDir)
  const marker = readMarker()

  if (!rawUrl) {
    if (!have) {
      log(`no SMC_DATA_URL set and no prepared data in ${dataDir}; starting without data (mount backend/data or set SMC_DATA_URL)`)
    } else {
      log('prepared data present; no SMC_DATA_URL set, nothing to pull')
    }
    return
  }

  const { url, gcs } = normalizeUrl(rawUrl)

  // Runtime rule: if prepared data is already present (baked into the image
  // or mounted), never re-download unless explicitly forced — Cloud Run cold
  // starts must not pull the archive again. Build-time usage starts with an
  // empty data dir, so it always downloads when SMC_DATA_URL is set.
  if (!force && have) {
    const why = marker ? 'baked or previously pulled' : 'mounted volume'
    log(`prepared data already present (${why}); skipping download (set SMC_DATA_FORCE=1 to replace)`)
    return
  }

  fs.mkdirSync(dataDir, { recursive: true })
  const stamp = `${process.pid}-${Date.now()}`
  const archive = path.join(dataDir, `.smc-data-${stamp}.tar.gz`)
  const tmpRoot = path.join(dataDir, `.smc-extract-${stamp}`)
  const cleanup = () => {
    fs.rmSync(archive, { force: true })
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }

  try {
    log('downloading prepared data archive…')
    const t0 = Date.now()
    await download(url, archive, gcs)
    const size = fs.statSync(archive).size
    const sha = await sha256File(archive)
    if (expectSha && sha !== expectSha) {
      throw new Error(`checksum mismatch (expected ${expectSha}, got ${sha})`)
    }
    log(`downloaded ${(size / 1048576).toFixed(1)} MiB in ${((Date.now() - t0) / 1000).toFixed(1)}s (sha256 ${sha.slice(0, 12)}…)`)

    fs.mkdirSync(tmpRoot, { recursive: true })
    const tar = spawnSync('tar', ['-xzf', archive, '-C', tmpRoot], { stdio: ['ignore', 'ignore', 'pipe'] })
    if (tar.status !== 0) {
      throw new Error(`tar extraction failed: ${(tar.stderr || '').toString().trim().slice(0, 200)}`)
    }
    const root = findRoot(tmpRoot)
    if (!root) {
      throw new Error('archive does not contain prepared data (expected derived/land_fill.bin, derived/elections/…)')
    }
    moveInto(root, dataDir)
    // Store only a hash of the URL (signed URLs may contain credentials).
    fs.writeFileSync(
      MARKER,
      JSON.stringify({ url_sha256: urlHash(rawUrl), sha256: sha, bytes: size, pulled_at: new Date().toISOString() }, null, 2) + '\n'
    )
    if (!hasData(dataDir)) throw new Error('data validation failed after extraction')
    log('prepared data installed')
  } catch (err) {
    cleanup()
    fail(err && err.message ? err.message : String(err))
  } finally {
    cleanup()
  }
}

main().catch((err) => fail(err && err.message ? err.message : String(err)))
