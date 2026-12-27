#!/usr/bin/env node
// Fetch one transit feed URL with Node's TLS/HTTP stack (supports TLS 1.2
// hosts and redirects that the Blood TLS 1.3 client cannot reach) and write
// the raw response body to a temp file. The request JSON is read from a temp
// file and unlinked immediately, so API keys never appear in argv or logs.
//
// request file: {"url":"...","headers":{"Name":"value"},"timeout_ms":12000,"out":"/path"}
// stdout: {"ok":true,"status":200} (no URLs/headers/keys are ever printed)

import fs from 'node:fs'

async function main() {
  const reqPath = process.argv[2]
  let req = null
  if (reqPath) {
    try {
      req = JSON.parse(fs.readFileSync(reqPath, 'utf8'))
    } catch {
      req = null
    }
    try { fs.unlinkSync(reqPath) } catch {}
  }
  if (!req || typeof req.url !== 'string' || !req.out) {
    console.log(JSON.stringify({ ok: false, status: 0 }))
    return
  }
  const url = req.url
  const out = req.out
  const timeoutMs = Math.max(1000, Math.min(120000, Number(req.timeout_ms) || 12000))
  if (!/^https?:\/\//.test(url)) {
    console.log(JSON.stringify({ ok: false, status: 0 }))
    return
  }
  const headers = { 'User-Agent': 'situation-monitor-canada/0.1' }
  if (req.headers && typeof req.headers === 'object') {
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string' && k) headers[k] = v
    }
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { redirect: 'follow', headers, signal: ctrl.signal })
    const buf = Buffer.from(await res.arrayBuffer())
    if (res.status === 200) {
      fs.writeFileSync(out, buf)
      console.log(JSON.stringify({ ok: true, status: 200, bytes: buf.length }))
    } else {
      console.log(JSON.stringify({ ok: false, status: res.status }))
    }
  } catch {
    console.log(JSON.stringify({ ok: false, status: 0 }))
  } finally {
    clearTimeout(timer)
  }
}

main().catch(() => {
  console.log(JSON.stringify({ ok: false, status: 0 }))
})
