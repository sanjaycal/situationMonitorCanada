#!/usr/bin/env node
// Fire-and-forget "update this" signal from the reader service to the writer.
//
//   SMC_WRITER_URL=https://situationmonitorcanada-writer-...run.app
//   SMC_WRITER_SECRET=...                # goes in X-SMC-Writer-Secret
//
// Sends POST {SMC_WRITER_URL}/internal/update with JSON {reason:"reader-start"}.
// Never blocks the reader (launched in the background by the entrypoint), times
// out quickly, retries with backoff on transient failures, and never logs the
// shared secret. Disabled (exit 0) when SMC_WRITER_URL is unset.
//
// Optional env:
//   SMC_TRIGGER_REASON           default "reader-start"
//   SMC_TRIGGER_TIMEOUT_MS       default 4000
//   SMC_TRIGGER_MAX_ATTEMPTS     default 5
//   SMC_TRIGGER_BACKOFF_MS       default 1500 (capped at 30000)
//   SMC_TRIGGER_INTERVAL_SECONDS default 0 (if >0, re-trigger periodically)
//   SMC_TRIGGER_QUIET=1          suppress success/attempt logs
//   SMC_TRIGGER_DEBOUNCE_MS      default 5000 for --watch-file signals
//
// --watch-file <path>: after the initial startup signal, also watch a local
//   request file written by reader ?refresh=1 handlers and signal the writer
//   (debounced) whenever it appears. Never blocks the Blood server.
//
// Self-test (starts a local mock writer, exercises retry + auth + body):
//   node backend/scripts/reader_start_trigger.mjs --self-test

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'

const log = (quiet, ...args) => {
  if (!quiet) console.log('[writer-trigger]', ...args)
}

function envInt(name, def, min = 0) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return def
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min) return def
  return Math.floor(n)
}

export function updateEndpoint(baseUrl) {
  const u = String(baseUrl || '').trim()
  if (!u) return ''
  if (u.endsWith('/internal/update')) return u
  return `${u.replace(/\/+$/, '')}/internal/update`
}

function postOnce(endpoint, secret, body, timeoutMs) {
  return new Promise((resolve) => {
    let parsed
    try {
      parsed = new URL(endpoint)
    } catch {
      resolve({ ok: false, retryable: false, error: 'invalid SMC_WRITER_URL' })
      return
    }
    const mod = parsed.protocol === 'https:' ? https : http
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'User-Agent': 'situation-monitor-canada-reader/0.1',
    }
    if (secret) headers['X-SMC-Writer-Secret'] = secret
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    let req
    try {
      req = mod.request(
        parsed,
        { method: 'POST', headers, timeout: timeoutMs },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const status = res.statusCode || 0
            const ok = (status >= 200 && status < 300) || status === 409
            const retryable = status === 429 || status >= 500
            finish({
              ok,
              retryable,
              status,
              body: Buffer.concat(chunks).toString('utf8').slice(0, 300),
            })
          })
          res.on('error', () => finish({ ok: false, retryable: true, error: 'response error' }))
        },
      )
    } catch {
      finish({ ok: false, retryable: false, error: 'request setup failed' })
      return
    }
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
    })
    req.on('error', (e) => {
      const msg = e && e.message ? e.message : 'request error'
      finish({ ok: false, retryable: true, error: msg })
    })
    req.end(body)
    setTimeout(() => finish({ ok: false, retryable: true, error: 'timeout' }), timeoutMs + 250).unref?.()
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function triggerOnce(config = {}) {
  const url = config.url ?? process.env.SMC_WRITER_URL ?? ''
  const secret = config.secret ?? process.env.SMC_WRITER_SECRET ?? ''
  const endpoint = updateEndpoint(url)
  const quiet = config.quiet ?? process.env.SMC_TRIGGER_QUIET === '1'
  if (!endpoint) {
    log(quiet, 'disabled (SMC_WRITER_URL unset)')
    return { ok: true, disabled: true, attempts: 0 }
  }
  const reason = config.reason ?? (process.env.SMC_TRIGGER_REASON || 'reader-start')
  const timeoutMs = config.timeoutMs ?? envInt('SMC_TRIGGER_TIMEOUT_MS', 4000, 100)
  const maxAttempts = config.maxAttempts ?? envInt('SMC_TRIGGER_MAX_ATTEMPTS', 5, 1)
  const baseBackoff = config.backoffMs ?? envInt('SMC_TRIGGER_BACKOFF_MS', 1500, 0)
  const body = JSON.stringify({ reason, source: 'reader', at: new Date().toISOString() })
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    log(quiet, `signalling writer (attempt ${attempt}/${maxAttempts})`)
    const res = await postOnce(endpoint, secret, body, timeoutMs)
    if (res.ok) {
      log(quiet, `writer update accepted (HTTP ${res.status || (res.disabled ? 0 : 200)}${res.status === 409 ? ', already running' : ''})`)
      return { ok: true, attempts: attempt, status: res.status || 200 }
    }
    const detail = res.status ? `HTTP ${res.status}` : res.error || 'request failed'
    log(quiet, `writer update failed (attempt ${attempt}/${maxAttempts}): ${detail}`)
    if (!res.retryable || attempt === maxAttempts) {
      return { ok: false, attempts: attempt, status: res.status || 0, error: detail }
    }
    const delay = Math.min(baseBackoff * Math.pow(2, attempt - 1), 30000)
    await sleep(delay)
  }
  return { ok: false, attempts: maxAttempts }
}

async function main() {
  if (process.argv.includes('--self-test')) {
    await selfTest()
    return
  }
  let watchFile = ''
  const wfIdx = process.argv.indexOf('--watch-file')
  if (wfIdx >= 0 && wfIdx + 1 < process.argv.length) watchFile = process.argv[wfIdx + 1]
  if (watchFile) {
    try {
      fs.unlinkSync(watchFile)
    } catch {}
  }
  let result = await triggerOnce()
  if (!result.ok) process.exitCode = 1
  const intervalSec = envInt('SMC_TRIGGER_INTERVAL_SECONDS', 0, 0)
  const debounceMs = envInt('SMC_TRIGGER_DEBOUNCE_MS', 5000, 0)
  if (!watchFile && intervalSec <= 0) return
  let lastTrigger = Date.now()
  let nextPeriodic = intervalSec > 0 ? Date.now() + intervalSec * 1000 : 0
  for (;;) {
    await sleep(watchFile ? 400 : 1000)
    const now = Date.now()
    let due = false
    if (watchFile) {
      try {
        if (fs.existsSync(watchFile)) {
          fs.unlinkSync(watchFile)
          if (now - lastTrigger >= debounceMs) due = true
        }
      } catch {}
    }
    if (intervalSec > 0 && now >= nextPeriodic) {
      nextPeriodic = now + intervalSec * 1000
      due = true
    }
    if (due) {
      lastTrigger = now
      await triggerOnce()
    }
  }
}

async function selfTest() {
  const expectedSecret = 'self-test-secret-do-not-log'
  let attempts = 0
  let seenOk = false
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      attempts += 1
      let body = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {}
      const auth = req.headers['x-smc-writer-secret'] === expectedSecret
      const proper = req.method === 'POST' && req.url === '/internal/update' && auth && body && body.reason === 'reader-start'
      if (!proper) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end('{"ok":false,"error":"bad request"}')
        return
      }
      if (attempts === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end('{"ok":false,"error":"try again"}')
        return
      }
      seenOk = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true,"generation":"self-test"}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const url = `http://127.0.0.1:${addr.port}`
  try {
    const result = await triggerOnce({
      url,
      secret: expectedSecret,
      quiet: true,
      timeoutMs: 2000,
      maxAttempts: 3,
      backoffMs: 20,
    })
    if (!result.ok || result.attempts !== 2 || !seenOk || attempts !== 2) {
      throw new Error(`self-test failed: result=${JSON.stringify(result)} attempts=${attempts} seenOk=${seenOk}`)
    }
    const disabled = await triggerOnce({ url: '', quiet: true })
    if (!disabled.ok || !disabled.disabled) throw new Error('self-test disabled mode failed')
    console.log('reader_start_trigger self-test ok')
  } finally {
    server.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error('[writer-trigger] unexpected error:', e && e.message ? e.message : e)
    process.exit(1)
  })
}
