#!/usr/bin/env node
// Precompress the static data served by the Blood backend into .br (brotli
// quality 11, lgwin 24) and .gz (gzip level 9) siblings next to each file.
//
//   node backend/scripts/compress_assets.mjs [--force]
//
// Covers backend/data/derived/** (all JSON + SMCG binaries, recursive), the
// weather/temperature cache dirs (backend/data/weather, backend/data/temperature)
// and frontend/dist/** (skipping fonts .woff/.woff2 and any .br/.gz files).
// Siblings newer than their source are left alone unless --force is given.
// Safe to run from any working directory; the server serves the siblings when
// the client accepts the encoding and falls back to the raw file otherwise.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { Worker, isMainThread, parentPort } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BACKEND = path.resolve(HERE, '..')
const REPO = path.resolve(BACKEND, '..')
const DERIVED = path.join(BACKEND, 'data', 'derived')
const CACHE_DIRS = [path.join(BACKEND, 'data', 'weather'), path.join(BACKEND, 'data', 'temperature')]
const DIST = path.join(REPO, 'frontend', 'dist')
const SKIP_EXT = new Set(['.br', '.gz', '.woff', '.woff2'])
const FORCE = process.argv.includes('--force')

function walk(dir, out) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      walk(p, out)
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase()
      if (!SKIP_EXT.has(ext)) out.push(p)
    }
  }
}

function statSize(p) {
  try {
    const st = fs.statSync(p)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

function siblingFresh(src, sib) {
  try {
    const a = fs.statSync(src)
    const b = fs.statSync(sib)
    return b.isFile() && b.size > 0 && b.mtimeMs >= a.mtimeMs
  } catch {
    return false
  }
}

function compressOne(file) {
  const st = fs.statSync(file)
  const raw = fs.readFileSync(file)
  const brPath = `${file}.br`
  const gzPath = `${file}.gz`
  let didBr = false
  let didGz = false
  if (FORCE || !siblingFresh(file, brPath)) {
    const br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    fs.writeFileSync(brPath, br)
    didBr = true
  }
  if (FORCE || !siblingFresh(file, gzPath)) {
    const gz = zlib.gzipSync(raw, { level: 9 })
    fs.writeFileSync(gzPath, gz)
    didGz = true
  }
  return {
    file,
    raw: st.size,
    br: statSize(brPath),
    gz: statSize(gzPath),
    didBr,
    didGz,
  }
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

async function main() {
  const t0 = Date.now()
  const files = []
  walk(DERIVED, files)
  const derivedCount = files.length
  for (const dir of CACHE_DIRS) walk(dir, files)
  const cacheCount = files.length - derivedCount
  const hasDist = fs.existsSync(DIST)
  if (hasDist) walk(DIST, files)
  else console.log('compress_assets: frontend/dist not found — skipping static assets')
  const distCount = files.length - derivedCount - cacheCount

  let rawTotal = 0
  let brTotal = 0
  let gzTotal = 0
  let upToDate = 0
  let freshBr = 0
  let freshGz = 0
  const work = []
  for (const file of files) {
    const size = statSize(file)
    rawTotal += size
    const needBr = FORCE || !siblingFresh(file, `${file}.br`)
    const needGz = FORCE || !siblingFresh(file, `${file}.gz`)
    if (!needBr) freshBr += 1
    if (!needGz) freshGz += 1
    if (!needBr || !needGz) {
      // fresh siblings: their sizes still count toward the totals
      if (!needBr) brTotal += statSize(`${file}.br`)
      if (!needGz) gzTotal += statSize(`${file}.gz`)
    }
    if (needBr || needGz) work.push({ file, size })
    else upToDate += 1
  }
  work.sort((a, b) => b.size - a.size)
  const queue = work.map((w) => w.file)

  let updated = 0
  let updatedBr = 0
  let updatedGz = 0
  const errors = []

  if (queue.length > 0) {
    const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
    const nWorkers = Math.max(1, Math.min(cpus, 16, queue.length))
    let next = 0
    await new Promise((resolve) => {
      let active = 0
      let exited = 0
      let resolved = false
      const maybeDone = () => {
        if (!resolved && exited === nWorkers) {
          resolved = true
          resolve()
        }
      }
      const dispatch = (w) => {
        if (next < queue.length) {
          active += 1
          w.postMessage(queue[next])
          next += 1
        } else {
          w.postMessage(null)
        }
      }
      const onMessage = (w, msg) => {
        if (msg === 'ready') {
          dispatch(w)
          return
        }
        active -= 1
        if (msg.ok) {
          updated += 1
          if (msg.didBr) updatedBr += 1
          if (msg.didGz) updatedGz += 1
          brTotal += msg.br
          gzTotal += msg.gz
        } else {
          errors.push(`${msg.file}: ${msg.error}`)
        }
        dispatch(w)
      }
      for (let i = 0; i < nWorkers; i++) {
        const w = new Worker(fileURLToPath(import.meta.url))
        w.on('message', (msg) => onMessage(w, msg))
        w.on('error', (err) => {
          errors.push(String(err && err.message ? err.message : err))
        })
        w.on('exit', () => {
          exited += 1
          maybeDone()
        })
      }
    })
  }

  const pct = (n) => (rawTotal > 0 ? `${((100 * n) / rawTotal).toFixed(1)}%` : '0%')
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  console.log(
    `compress_assets: ${files.length} files (derived ${derivedCount}, caches ${cacheCount}, dist ${distCount}); ` +
      `${updated} updated (.br ${updatedBr}, .gz ${updatedGz}), ${upToDate} up to date`
  )
  console.log(
    `raw ${fmtBytes(rawTotal)} -> br ${fmtBytes(brTotal)} (${pct(brTotal)}), gz ${fmtBytes(gzTotal)} (${pct(gzTotal)}) in ${secs}s`
  )
  if (errors.length) {
    for (const e of errors.slice(0, 10)) console.error(`compress_assets error: ${e}`)
    process.exitCode = 1
  }
}

if (!isMainThread) {
  parentPort.on('message', (msg) => {
    if (msg === null) {
      process.exit(0)
    }
    try {
      parentPort.postMessage({ ok: true, ...compressOne(msg) })
    } catch (err) {
      parentPort.postMessage({ ok: false, file: msg, error: String(err && err.message ? err.message : err) })
    }
  })
  parentPort.postMessage('ready')
} else {
  main().catch((err) => {
    console.error('compress_assets failed:', err && err.stack ? err.stack : err)
    process.exit(1)
  })
}
