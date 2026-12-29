// Worker thread: read one raw asset and write .br (brotli q11, lgwin 24) and
// .gz (gzip level 9) siblings next to it.
import fs from 'node:fs'
import zlib from 'node:zlib'
import { parentPort } from 'node:worker_threads'

parentPort.on('message', (msg) => {
  if (msg === null) {
    process.exit(0)
  }
  const { file, idx } = msg
  try {
    const raw = fs.readFileSync(file)
    const br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
    fs.writeFileSync(`${file}.br`, br)
    const gz = zlib.gzipSync(raw, { level: 9 })
    fs.writeFileSync(`${file}.gz`, gz)
    parentPort.postMessage({ ok: true, idx, file, raw: raw.length, br: br.length, gz: gz.length })
  } catch (err) {
    parentPort.postMessage({
      ok: false,
      idx,
      file,
      error: String(err && err.stack ? err.stack : err),
    })
  }
})

parentPort.postMessage({ ready: true })
