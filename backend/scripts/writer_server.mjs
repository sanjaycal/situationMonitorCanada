#!/usr/bin/env node
// Writer service HTTP endpoint (Addendum 31).
//
//   POST|GET /internal/update   X-SMC-Writer-Secret required; runs the full
//                                tile build + data artifact + live snapshot
//                                publisher synchronously and returns JSON.
//   GET      /healthz           liveness + last update summary.
//
// Env: PORT (default 8787), BIND (default 0.0.0.0),
//      SMC_WRITER_SECRET (required for /internal/update; missing => 503),
//      SMC_SERVICE_ROLE=writer selects this server in docker-entrypoint.sh,
//      plus the writer_pipeline.mjs env vars (SMC_GCS_BUCKET, SMC_GCS_PREFIX,
//      SMC_SOURCE_URL, SMC_DB_DIR, SMC_GCS_UPLOAD_MOCK, ...).

import http from 'node:http'
import crypto from 'node:crypto'
import { runUpdatePipeline } from './writer_pipeline.mjs'

const PORT = Number(process.env.PORT || 8787)
const BIND = (process.env.BIND || '0.0.0.0').trim() || '0.0.0.0'
const SECRET = process.env.SMC_WRITER_SECRET || ''

const log = (...a) => console.log('[writer-server]', ...a)

let running = null // { promise, started_at }
let lastStatus = null

function secretDigest(s) {
  return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest()
}

function secretMatches(provided) {
  if (!SECRET) return false
  const a = secretDigest(provided)
  const b = secretDigest(SECRET)
  return crypto.timingSafeEqual(a, b)
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function summarizeStatus(s) {
  if (!s) return null
  return {
    ok: !!s.ok,
    generation: s.generation || null,
    started_at: s.started_at || null,
    finished_at: s.finished_at || null,
    tiles_written: s.tiles_written || 0,
    objects_uploaded: s.objects_uploaded || 0,
    objects_skipped: s.objects_skipped || 0,
    errors: s.errors || [],
    warnings: s.warnings || [],
    live: s.live || null,
    duration_ms: s.duration_ms ?? null,
  }
}

async function handleUpdate(req, res) {
  if (!SECRET) {
    sendJson(res, 503, { ok: false, error: 'writer secret not configured' })
    return
  }
  const provided = req.headers['x-smc-writer-secret']
  if (typeof provided !== 'string' || !secretMatches(provided)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' })
    return
  }
  if (running) {
    sendJson(res, 409, {
      ok: false,
      running: true,
      started_at: running.started_at,
      error: 'update already in progress',
    })
    return
  }
  const startedAt = new Date().toISOString()
  log(`update requested (${new Date().toISOString()})`)
  const slot = { started_at: startedAt, promise: null }
  running = slot
  slot.promise = (async () => {
    try {
      const result = await runUpdatePipeline({
        onProgress: (p) => {
          if (p && p.phase) log(`progress: ${p.phase} generation=${p.generation}`)
        },
      })
      lastStatus = result
      return result
    } catch (e) {
      const result = {
        ok: false,
        generation: null,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        tiles_written: 0,
        objects_uploaded: 0,
        objects_skipped: 0,
        errors: [e?.message || String(e)],
      }
      lastStatus = result
      return result
    }
  })()
  let result
  try {
    result = await slot.promise
  } finally {
    if (running === slot) running = null
  }
  log(
    `update finished ok=${result.ok} generation=${result.generation || '-'} ` +
      `tiles=${result.tiles_written} uploaded=${result.objects_uploaded} skipped=${result.objects_skipped}`,
  )
  sendJson(res, result.ok ? 200 : 500, result)
}

const server = http.createServer((req, res) => {
  let url
  try {
    url = new URL(req.url || '/', 'http://localhost')
  } catch {
    sendJson(res, 400, { ok: false, error: 'bad request' })
    return
  }
  const pathname = url.pathname
  if (pathname === '/healthz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const body = {
      ok: true,
      role: 'writer',
      running: !!running,
      started_at: running ? running.started_at : null,
      configured: !!SECRET,
      last_update: summarizeStatus(lastStatus),
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    sendJson(res, 200, body)
    return
  }
  if (pathname === '/internal/update') {
    if (req.method !== 'POST' && req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    req.resume()
    handleUpdate(req, res).catch((e) => {
      log(`update handler error: ${e?.message || e}`)
      try {
        sendJson(res, 500, { ok: false, error: 'internal error' })
      } catch {}
    })
    return
  }
  req.resume()
  sendJson(res, 404, { ok: false, error: 'not found' })
})

server.listen(PORT, BIND, () => {
  log(`listening on http://${BIND}:${PORT} (secret configured: ${SECRET ? 'yes' : 'no'})`)
})

function shutdown(signal) {
  log(`received ${signal}; shutting down`)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
