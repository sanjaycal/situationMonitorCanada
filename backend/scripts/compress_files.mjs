#!/usr/bin/env node
// Compress specific data files into fresh .br (brotli q11) and .gz (gzip 9)
// siblings, atomically. Used after a live temperature refresh so the
// precompressed geometry/doc siblings are never older than the raw files.
//
//   node scripts/compress_files.mjs <file> [<file> ...]

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

let quality = 11
const files = []
for (const a of process.argv.slice(2)) {
  if (!a) continue
  if (a.startsWith('--quality=')) {
    const q = Number(a.slice('--quality='.length))
    if (Number.isFinite(q) && q >= 0 && q <= 11) quality = Math.floor(q)
  } else {
    files.push(a)
  }
}
if (files.length === 0) {
  console.error('compress_files: usage: compress_files.mjs <file> [...]')
  process.exit(1)
}

let ok = true
for (const file of files) {
  try {
    const raw = fs.readFileSync(file)
    const br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    const gz = zlib.gzipSync(raw, { level: 9 })
    // Write siblings atomically; raw already exists and is not modified here.
    const stamp = `.tmp-${process.pid}`
    const brPath = `${file}.br`
    const gzPath = `${file}.gz`
    fs.writeFileSync(`${brPath}${stamp}`, br)
    fs.writeFileSync(`${gzPath}${stamp}`, gz)
    fs.renameSync(`${brPath}${stamp}`, brPath)
    fs.renameSync(`${gzPath}${stamp}`, gzPath)
    // Ensure sibling mtime is not earlier than raw even on coarse clocks.
    const rawStat = fs.statSync(file)
    const now = new Date(Math.max(Date.now(), rawStat.mtimeMs))
    fs.utimesSync(brPath, now, now)
    fs.utimesSync(gzPath, now, now)
    console.log(`compress_files: ${path.basename(file)} raw=${raw.length} br=${br.length} gz=${gz.length}`)
  } catch (e) {
    ok = false
    console.error(`compress_files: ${file}: ${e && e.message ? e.message : e}`)
  }
}
process.exit(ok ? 0 : 1)
