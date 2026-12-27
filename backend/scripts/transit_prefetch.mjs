#!/usr/bin/env node
// Persistent GTFS-RT prefetcher for live transit. Started detached by the
// Blood server; reads all feed URLs/headers (including optional API keys) from
// a private mode-600 config file, polls triggers for manual ?refresh=1, keeps
// keep-alive HTTP(S) connections, fetches due feeds in parallel and atomically
// writes raw bodies + metadata under data/transit/live/<city>/.
//
// Never prints URLs/headers/keys. Single instance per server pid; auto-exits
// when the server process is gone.

import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKEND = path.resolve(HERE, '..')
const TMP = path.join(BACKEND, 'data', 'transit', 'tmp')
const LIVE = path.join(BACKEND, 'data', 'transit', 'live')
const CONFIG = path.join(TMP, 'prefetch-config.json')
const PIDFILE = path.join(TMP, 'prefetch.pid')
const TRIGGER = path.join(TMP, 'prefetch-trigger.json')

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

let ownsPid = false
function cleanupPid() {
  if (!ownsPid) return
  ownsPid = false
  try {
    const cur = JSON.parse(fs.readFileSync(PIDFILE, 'utf8'))
    if (cur && cur.pid === process.pid) fs.unlinkSync(PIDFILE)
  } catch {}
}

async function acquirePid(serverPid) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const fd = fs.openSync(PIDFILE, 'wx', 0o600)
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, server_pid: serverPid }))
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      ownsPid = true
      return true
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false
    }
    let existing = null
    try {
      existing = JSON.parse(fs.readFileSync(PIDFILE, 'utf8'))
    } catch {}
    if (existing && Number.isInteger(existing.pid) && isAlive(existing.pid)) {
      if (existing.server_pid === serverPid) return false // already running for this server
      // stale prefetcher from an old server: terminate it
      try { process.kill(existing.pid, 'SIGTERM') } catch {}
      for (let i = 0; i < 20 && isAlive(existing.pid); i++) await sleep(50)
      if (isAlive(existing.pid)) {
        try { process.kill(existing.pid, 'SIGKILL') } catch {}
        await sleep(50)
      }
    }
    try { fs.unlinkSync(PIDFILE) } catch {}
  }
  return false
}

function readConfig() {
  try { fs.chmodSync(TMP, 0o700) } catch {}
  try { fs.chmodSync(CONFIG, 0o600) } catch {}
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'))
  if (!cfg || !Array.isArray(cfg.cities) || !Number.isInteger(cfg.server_pid)) return null
  return cfg
}

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 })
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 })

function fetchOnce(urlStr, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u
    try { u = new URL(urlStr) } catch { reject(new Error('bad url')); return }
    const mod = u.protocol === 'https:' ? https : http
    const agent = u.protocol === 'https:' ? httpsAgent : httpAgent
    const req = mod.request(
      u,
      { method: 'GET', headers: { 'User-Agent': 'situation-monitor-canada/0.1', 'Accept-Encoding': 'identity', ...headers }, agent },
      (res) => {
        const status = res.statusCode || 0
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume()
          resolve({ redirect: res.headers.location, status })
          return
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status, body: Buffer.concat(chunks) }))
        res.on('error', () => reject(new Error('response error')))
      }
    )
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout')) })
    req.on('error', () => reject(new Error('request error')))
    req.end()
  })
}

async function fetchUrl(url, headers, timeoutMs = 12000, depth = 0) {
  if (depth > 5) return { ok: false, status: 0, body: null }
  try {
    const res = await fetchOnce(url, headers || {}, timeoutMs)
    if (res.redirect) {
      // Strip custom headers (API keys) when redirecting to another origin.
      let nextHeaders = headers || {}
      try {
        if (new URL(res.redirect, url).origin !== new URL(url).origin) nextHeaders = {}
      } catch {}
      return fetchUrl(new URL(res.redirect, url).toString(), nextHeaders, timeoutMs, depth + 1)
    }
    if (res.status === 200 && res.body) return { ok: true, status: 200, body: res.body }
    return { ok: false, status: res.status || 0, body: null }
  } catch {
    return { ok: false, status: 0, body: null }
  }
}

function writeAtomic(dest, data) {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  fs.writeFileSync(tmp, data, { mode: 0o600 })
  fs.renameSync(tmp, dest)
}

let versionSeq = 0
function nextVersion() {
  // Milliseconds * 1000 keeps monotonically increasing integer versions in a
  // safe JS integer range, unique per write within a process.
  versionSeq = (versionSeq + 1) % 1000
  return Date.now() * 1000 + versionSeq
}

function iso(sec) {
  if (!sec) return ''
  return new Date(sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function readMetaFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

async function main() {
  const cfg = readConfig()
  if (!cfg) process.exit(1)
  const serverPid = cfg.server_pid
  if (!isAlive(serverPid)) process.exit(0)
  const ok = await acquirePid(serverPid)
  if (!ok) process.exit(0)
  run(cfg).catch(() => { cleanupPid(); process.exit(1) })
}

async function run(cfg) {
  if (!ownsPid) return
  const serverPid = cfg.server_pid
  const intervalMs = {
    vehicles: Math.max(8, Number(cfg.vehicles_ttl_s) || 10) * 1000,
    trips: Math.max(8, Number(cfg.trips_ttl_s) || 10) * 1000,
    alerts: Math.max(45, Number(cfg.alerts_ttl_s) || 50) * 1000,
  }
  const schedule = []
  const cities = new Map()
  for (const c of cfg.cities) {
    cities.set(c.id, c)
    const dir = path.join(LIVE, c.id)
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    for (const feed of ['vehicles', 'trips', 'alerts']) {
      const urls = Array.isArray(c[feed]) ? c[feed] : []
      if (feed === 'alerts' && c.alerts_supported === false) continue
      if (urls.length === 0) continue
      schedule.push({
        city: c.id, feed, urls,
        nextDue: 0, inFlight: false, pending: false,
      })
    }
  }
  const findTask = (city, feed) => schedule.find((s) => s.city === city && s.feed === feed)

  async function runTask(task, force) {
    if (task.inFlight) {
      if (force) task.pending = true
      return
    }
    task.inFlight = true
    const attemptEpoch = Math.floor(Date.now() / 1000)
    const dir = path.join(LIVE, task.city)
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const metaPath = path.join(dir, `${task.feed}.json`)
    const prev = readMetaFile(metaPath)
    const results = await Promise.all(
      task.urls.map(async (spec, i) => {
        const r = await fetchUrl(spec.url, spec.headers || {}, 12000)
        if (r.ok && r.body) {
          const bodyPath = path.join(dir, `${task.feed}-${i}.bin`)
          try { writeAtomic(bodyPath, r.body) } catch { r.ok = false }
        }
        return { spec, i, ...r }
      })
    )
    const anyOk = results.some((r) => r.ok)
    const allOk = results.every((r) => r.ok)
    const prevEpoch = prev && Number.isFinite(prev.fetched_at_epoch) ? prev.fetched_at_epoch : 0
    const fetchedEpoch = anyOk ? attemptEpoch : prevEpoch
    const fetchedAt = anyOk ? iso(attemptEpoch) : (prev && prev.fetched_at ? prev.fetched_at : '')
    const meta = {
      city: task.city,
      feed: task.feed,
      version: nextVersion(),
      fetched_at: fetchedAt,
      fetched_at_epoch: fetchedEpoch,
      attempted_at: iso(attemptEpoch),
      attempted_epoch: attemptEpoch,
      ok: allOk,
      success: anyOk,
      error: allOk ? '' : (anyOk ? `${results.filter((r) => !r.ok).length} source(s) failed` : 'live feed unavailable'),
      urls: results.map((r) => ({
        i: r.i,
        ok: !!r.ok,
        status: r.status || 0,
        bytes: r.ok && r.body ? r.body.length : 0,
        from_subway: !!r.spec.from_subway,
        error: r.ok ? '' : 'fetch failed',
      })),
    }
    try { writeAtomic(metaPath, JSON.stringify(meta)) } catch {}
    task.inFlight = false
    task.nextDue = Date.now() + (intervalMs[task.feed] || 10000)
    if (task.pending) {
      task.pending = false
      runTask(task, true)
    }
  }

  // Poll triggers + due schedules on a light 200ms tick (no busy loop).
  let lastAliveCheck = Date.now()
  let triggerBusy = false
  const timer = setInterval(async () => {
    const nowMs = Date.now()
    if (nowMs - lastAliveCheck >= 1000) {
      lastAliveCheck = nowMs
      if (!isAlive(serverPid)) {
        clearInterval(timer)
        cleanupPid()
        process.exit(0)
      }
    }
    if (!triggerBusy) {
      try {
        if (fs.existsSync(TRIGGER)) {
          let trig = null
          try {
            trig = JSON.parse(fs.readFileSync(TRIGGER, 'utf8'))
            fs.unlinkSync(TRIGGER)
          } catch {}
          if (trig && typeof trig.city === 'string' && Array.isArray(trig.kinds)) {
            for (const feed of trig.kinds) {
              const task = findTask(trig.city, feed)
              if (task) runTask(task, true)
            }
          }
        }
      } catch {}
    }
    const now = Date.now()
    for (const task of schedule) {
      if (!task.inFlight && now >= task.nextDue) {
        runTask(task, false)
      }
    }
  }, 200)

  const shutdown = () => {
    clearInterval(timer)
    cleanupPid()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  process.on('exit', cleanupPid)
}

main()
