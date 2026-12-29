// Parallel .br + .gz sibling writer using worker_threads (Node built-ins only).
import fs from 'node:fs'
import os from 'node:os'
import zlib from 'node:zlib'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const WORKER_URL = new URL('./compress_worker.mjs', import.meta.url)

export function defaultCompressionWorkers() {
  const cpus =
    typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
  return Math.max(1, Math.min(cpus, 16))
}

export async function compressFiles(files, { concurrency = defaultCompressionWorkers(), onProgress = null } = {}) {
  if (!files || files.length === 0) return []
  const nWorkers = Math.max(1, Math.min(concurrency, files.length))
  const results = new Array(files.length)
  const errors = []
  let next = 0
  let completed = 0

  await new Promise((resolve) => {
    let exited = 0
    let settled = false
    const finish = () => {
      if (!settled && exited === nWorkers) {
        settled = true
        resolve()
      }
    }
    const dispatch = (w) => {
      if (next < files.length) {
        const idx = next
        const file = files[idx]
        next += 1
        w.postMessage({ file, idx })
      } else {
        w.postMessage(null)
      }
    }
    for (let i = 0; i < nWorkers; i++) {
      const w = new Worker(fileURLToPath(WORKER_URL))
      w.on('message', (msg) => {
        if (msg && msg.ready) {
          dispatch(w)
          return
        }
        if (!msg.ok) {
          errors.push(`${msg.file}: ${msg.error}`)
        }
        results[msg.idx] = msg
        completed += 1
        if (onProgress) onProgress(completed, files.length, msg)
        dispatch(w)
      })
      w.on('error', (err) => {
        errors.push(String(err && err.stack ? err.stack : err))
      })
      w.on('exit', () => {
        exited += 1
        finish()
      })
    }
  })

  if (errors.length > 0) {
    throw new Error(`compression failed:\n${errors.slice(0, 10).join('\n')}`)
  }
  return results
}

export function compressBufferToSiblings(file, raw) {
  const br = zlib.brotliCompressSync(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  })
  const gz = zlib.gzipSync(raw, { level: 9 })
  const stamp = `.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(`${file}.br${stamp}`, br)
  fs.writeFileSync(`${file}.gz${stamp}`, gz)
  fs.writeFileSync(`${file}${stamp}`, raw)
  fs.renameSync(`${file}.br${stamp}`, `${file}.br`)
  fs.renameSync(`${file}.gz${stamp}`, `${file}.gz`)
  fs.renameSync(`${file}${stamp}`, file)
  return { raw: raw.length, br: br.length, gz: gz.length }
}
