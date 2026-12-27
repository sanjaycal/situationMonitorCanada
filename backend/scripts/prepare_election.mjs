#!/usr/bin/env node
// Prepare one Canadian federal election dataset served by the Blood backend.
//
//   node scripts/prepare_election.mjs <raw_dir> <out_dir>
//   node scripts/prepare_election.mjs data/raw/election-2025 data/derived/elections/2025
//   node scripts/prepare_election.mjs data/raw/election-2021 data/derived/elections/2021
//
// Input : <raw_dir>/info.json ({id, title, short_title, date, source, source_url}),
//         <raw_dir>/ridings.json, <raw_dir>/results.json, <raw_dir>/polls/<ed>.json
// Output: <out_dir>/meta.json, ridings/<ed>.json, polls/<ed>.json,
//         ridings_fill.bin, ridings_borders.bin, ridings_pick.bin,
//         polls/<ed>_fill.bin, polls/<ed>_borders.bin
//
// The heavy lifting (earcut triangulation of hundreds of ridings and tens of
// thousands of polling divisions, ring normalisation, binary packing) happens
// here once; the browser only uploads the finished vertex buffers, and the
// Blood backend loads ridings_pick.bin for point picking.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import earcut from './vendor/earcut.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const PARTY_COLORS = {
  Liberal: '#e5424b',
  Conservative: '#2f6fd0',
  'Bloc Québécois': '#4aa3df',
  'NDP-New Democratic Party': '#f0803c',
  'Green Party': '#39a24b',
  "People's Party - PPC": '#8a63c8',
  'Canadian Future Party': '#12a0a0',
  Independent: '#9aa5a0',
  'Parti Rhinocéros Party': '#d16ba5',
  'Animal Protection Party': '#8a5a3b',
  'Christian Heritage Party': '#5a7d9a',
  Communist: '#7d1a1a',
  'Marxist-Leninist': '#5c1a1a',
  Libertarian: '#e0b13e',
  'Marijuana Party': '#2e6b4f',
  Centrist: '#c9a227',
  'No Affiliation': '#b0b8b2',
  'United Party of Canada (UP)': '#5b8c5a',
  // 2021-only affiliations
  'Free Party Canada': '#2f8f8a',
  'Maverick Party': '#b55d3d',
  "Pour l'Indépendance du Québec": '#5b7fa6',
  VCP: '#8b6fb0',
  'National Citizens Alliance': '#7a6a55',
  "CFF - Canada's Fourth Front": '#c27ba0',
  'Parti Patriote': '#a0522d',
  Nationalist: '#6d7f5b',
}
const PARTY_ABBR = {
  Liberal: 'LPC',
  Conservative: 'CPC',
  'NDP-New Democratic Party': 'NDP',
  'Bloc Québécois': 'BQ',
  'Green Party': 'GPC',
  "People's Party - PPC": 'PPC',
  'Canadian Future Party': 'CFP',
  Independent: 'IND',
  'Parti Rhinocéros Party': 'PRP',
  'Animal Protection Party': 'APP',
  'Christian Heritage Party': 'CHP',
  Communist: 'COM',
  'Marxist-Leninist': 'ML',
  Libertarian: 'LIB',
  'Marijuana Party': 'MJP',
  Centrist: 'CEN',
  'No Affiliation': 'IND',
  'United Party of Canada (UP)': 'UPC',
  // 2021-only affiliations
  'Free Party Canada': 'FPC',
  'Maverick Party': 'MAV',
  "Pour l'Indépendance du Québec": 'PIQ',
  VCP: 'VCP',
  'National Citizens Alliance': 'NCA',
  "CFF - Canada's Fourth Front": 'CFF',
  'Parti Patriote': 'PPA',
  Nationalist: 'NAT',
}
const NO_DATA_COLOR = '#c0c6c0'
const BORDER_RIDING = '#7d8a84'
const BORDER_POLL = '#63706a'

const PROVINCE_ABBR = {
  'Newfoundland and Labrador': 'NL',
  'Prince Edward Island': 'PE',
  'Nova Scotia': 'NS',
  'New Brunswick': 'NB',
  Quebec: 'QC',
  Ontario: 'ON',
  Manitoba: 'MB',
  Saskatchewan: 'SK',
  Alberta: 'AB',
  'British Columbia': 'BC',
  Yukon: 'YT',
  'Northwest Territories': 'NT',
  Nunavut: 'NU',
}
const PREFERRED_PROVINCE_ORDER = ['ON', 'QC', 'BC', 'AB', 'MB', 'SK', 'NS', 'NB', 'NL', 'PE', 'YT', 'NT', 'NU']

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
function partyColor(party) {
  return PARTY_COLORS[party] ?? '#7d8a84'
}
function partyAbbr(party) {
  if (PARTY_ABBR[party]) return PARTY_ABBR[party]
  const words = String(party ?? '').split(/\s+/).filter(Boolean)
  if (words.length < 2) return party ?? '—'
  return words.map((w) => w[0].toUpperCase()).join('').slice(0, 4)
}
const round2 = (v) => Math.round(v * 100) / 100
const round1 = (v) => Math.round(v * 10) / 10

// ---------------------------------------------------------------- geometry

/** Signed area of an open ring [x0,y0,x1,y1,...]; positive = CCW. */
function signedAreaOpen(pts) {
  const n = pts.length / 2
  let a = 0
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    a += pts[2 * i] * pts[2 * j + 1] - pts[2 * j] * pts[2 * i + 1]
  }
  return a / 2
}

function reverseRing(ring) {
  const n = ring.length / 2
  const out = new Array(ring.length)
  for (let i = 0; i < n; i++) {
    const j = n - 1 - i
    out[2 * i] = ring[2 * j]
    out[2 * i + 1] = ring[2 * j + 1]
  }
  return out
}

/** Open copy of a closed ring (drops a repeated first/last point). */
function openRing(ring) {
  const n = ring.length
  if (n >= 4 && ring[0] === ring[n - 2] && ring[1] === ring[n - 1]) return ring.slice(0, n - 2)
  return ring.slice()
}

/**
 * Flatten a polygon (ring 0 = outer boundary, rest holes) into earcut input.
 * Normalises winding (outer CCW, holes CW), strips closing duplicates.
 * Returns null for degenerate polygons.
 */
function flattenPoly(poly) {
  const flat = []
  const holes = []
  let off = 0
  for (let k = 0; k < poly.length; k++) {
    let ring = openRing(poly[k])
    if (ring.length < 6) return null
    const ccw = signedAreaOpen(ring) > 0
    if (k === 0 ? !ccw : ccw) ring = reverseRing(ring)
    if (k > 0) holes.push(off >> 1)
    for (let m = 0; m < ring.length; m++) flat.push(ring[m])
    off += ring.length
  }
  return flat.length >= 6 ? { flat, holes } : null
}

/** Growable binary writer for one SMCG geometry buffer. */
class Geom {
  constructor(kind) {
    this.kind = kind
    this.count = 0
    this.parts = []
    this.buf = Buffer.allocUnsafe(12 * 16384)
    this.off = 0
  }
  _ensure() {
    if (this.off + 12 > this.buf.length) {
      this.parts.push(this.buf.subarray(0, this.off))
      this.buf = Buffer.allocUnsafe(12 * 16384)
      this.off = 0
    }
  }
  vertex(x, y, r, g, b, a = 255) {
    this._ensure()
    this.buf.writeFloatLE(x, this.off)
    this.buf.writeFloatLE(y, this.off + 4)
    this.buf[this.off + 8] = r
    this.buf[this.off + 9] = g
    this.buf[this.off + 10] = b
    this.buf[this.off + 11] = a
    this.off += 12
    this.count += 1
  }
  finish() {
    const header = Buffer.alloc(16)
    header.write('SMCG', 0, 'ascii')
    header[4] = 1
    header[5] = this.kind
    header.writeUInt16LE(0, 6)
    header.writeUInt32LE(this.count, 8)
    header.writeUInt32LE(0, 12)
    const chunks = [header]
    for (const p of this.parts) chunks.push(p)
    if (this.off > 0) chunks.push(this.buf.subarray(0, this.off))
    return Buffer.concat(chunks)
  }
}

/** Triangulate one polygon into fill vertices; returns triangle count. */
function emitPolygonFill(geom, poly, rgb) {
  const t = flattenPoly(poly)
  if (!t) return 0
  const { flat, holes } = t
  const tris = earcut(flat, holes, 2)
  for (let i = 0; i < tris.length; i++) {
    const vi = tris[i] * 2
    geom.vertex(flat[vi], flat[vi + 1], rgb[0], rgb[1], rgb[2], 255)
  }
  return tris.length / 3
}

/** Emit closed-ring line segments for every ring of a polygon. */
function emitPolygonLines(geom, poly, rgb, localize) {
  for (const raw of poly) {
    const ring = openRing(raw)
    const n = ring.length / 2
    if (n < 2) continue
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      let x0 = ring[2 * i]
      let y0 = ring[2 * i + 1]
      let x1 = ring[2 * j]
      let y1 = ring[2 * j + 1]
      if (localize) {
        x0 -= localize[0]; y0 -= localize[1]
        x1 -= localize[0]; y1 -= localize[1]
      }
      geom.vertex(x0, y0, rgb[0], rgb[1], rgb[2], 255)
      geom.vertex(x1, y1, rgb[0], rgb[1], rgb[2], 255)
    }
  }
}

function bboxOfPolys(polys, localize, computed) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const poly of polys) {
    for (const raw of poly) {
      const ring = openRing(raw)
      for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i] - (localize ? localize[0] : 0)
        const y = ring[i + 1] - (localize ? localize[1] : 0)
        if (x < x0) x0 = x
        if (y < y0) y0 = y
        if (x > x1) x1 = x
        if (y > y1) y1 = y
      }
    }
  }
  if (computed) return [x0, y0, x1, y1]
  return [round2(x0), round2(y0), round2(x1), round2(y1)]
}

/** Flat list of open rings as JSON [[x,y],...] arrays (rounded to 2 dp). */
function ringsJson(polys) {
  const out = []
  for (const poly of polys) {
    for (const raw of poly) {
      const ring = openRing(raw)
      const pts = []
      for (let i = 0; i < ring.length; i += 2) pts.push([round2(ring[i]), round2(ring[i + 1])])
      if (pts.length >= 3) out.push(pts)
    }
  }
  return out
}

// ---------------------------------------------------------------- pick file

function buildPick(ridings) {
  const chunks = []
  const header = Buffer.alloc(16)
  header.write('SMCP', 0, 'ascii')
  header[4] = 1
  header.writeUInt32LE(ridings.length, 8)
  chunks.push(header)
  for (const r of ridings) {
    const head = Buffer.alloc(4 + 16 + 4)
    head.writeUInt32LE(r.ed, 0)
    for (let i = 0; i < 4; i++) head.writeFloatLE(r.bboxNums[i], 4 + i * 4)
    head.writeUInt32LE(r.rings.length, 20)
    chunks.push(head)
    for (const ring of r.rings) {
      const rh = Buffer.alloc(4)
      rh.writeUInt32LE(ring.length / 2, 0)
      chunks.push(rh)
      const rb = Buffer.alloc(ring.length * 4)
      for (let i = 0; i < ring.length; i++) rb.writeFloatLE(ring[i], i * 4)
      chunks.push(rb)
    }
  }
  return Buffer.concat(chunks)
}

// ---------------------------------------------------------------- main

function main() {
  const args = process.argv.slice(2)
  if (args.length < 2) {
    console.error('usage: node scripts/prepare_election.mjs <raw_dir> <out_dir>')
    process.exit(1)
  }
  const RAW = path.resolve(args[0])
  const OUT = path.resolve(args[1])
  const info = JSON.parse(fs.readFileSync(path.join(RAW, 'info.json'), 'utf8'))
  const eid = String(info.id ?? '')
  if (!eid) throw new Error('info.json is missing id')
  const apiBase = `/api/elections/${eid}`
  fs.mkdirSync(path.join(OUT, 'ridings'), { recursive: true })
  fs.mkdirSync(path.join(OUT, 'polls'), { recursive: true })
  console.log(`election ${eid}: ${RAW} -> ${OUT}`)

  const ridingsDoc = JSON.parse(fs.readFileSync(path.join(RAW, 'ridings.json'), 'utf8'))
  const resultsDoc = JSON.parse(fs.readFileSync(path.join(RAW, 'results.json'), 'utf8'))
  const results = resultsDoc.ridings

  // clear stale derived polls (keep directory)
  for (const f of fs.readdirSync(path.join(OUT, 'polls'))) {
    if (f.endsWith('.json') || f.endsWith('.bin')) fs.rmSync(path.join(OUT, 'polls', f))
  }
  for (const f of fs.readdirSync(path.join(OUT, 'ridings'))) fs.rmSync(path.join(OUT, 'ridings', f))

  const ridingFill = new Geom(1)
  const ridingLines = new Geom(2)
  const pollBorderRgb = hexToRgb(BORDER_POLL)

  const pickRidings = []
  const metaRidings = []
  const partyStats = new Map() // name -> { seats, votes, candidates }
  const provinceStats = new Map()
  const provinceSeatTotals = new Map()
  let totalElectors = 0, totalValid = 0, totalRejected = 0, totalBallots = 0, totalPolls = 0

  const ensureParty = (name) => {
    if (!partyStats.has(name)) partyStats.set(name, { name, seats: 0, votes: 0, candidates: 0 })
    return partyStats.get(name)
  }

  const t0 = Date.now()
  for (const geoRiding of ridingsDoc.ridings) {
    const ed = geoRiding.ed
    const info = results[String(ed)]
    if (!info) throw new Error(`riding ${ed} has no result row`)

    const winner = info.winner ?? null
    const winnerRgb = hexToRgb(winner ? partyColor(winner) : NO_DATA_COLOR)

    // fill + borders for this riding
    let triCount = 0
    for (const poly of geoRiding.polys) {
      triCount += emitPolygonFill(ridingFill, poly, winnerRgb)
      emitPolygonLines(ridingLines, poly, hexToRgb(BORDER_RIDING))
    }
    const bboxNums = bboxOfPolys(geoRiding.polys, null, true)
    const bbox = bboxNums.map(round2)
    const rings = []
    for (const poly of geoRiding.polys) {
      for (const raw of poly) {
        const ring = openRing(raw)
        if (ring.length >= 6) rings.push(ring.map((v) => Math.fround(v)))
      }
    }
    pickRidings.push({ ed, bboxNums, rings })

    // ---- results aggregation
    const candidates = [...(info.candidates ?? [])].sort((a, b) =>
      b.votes - a.votes || a.name.localeCompare(b.name, 'en')
    )
    const ballots = info.valid + info.rejected
    totalElectors += info.electors
    totalValid += info.valid
    totalRejected += info.rejected
    totalBallots += ballots
    for (const c of candidates) {
      const p = ensureParty(c.party)
      p.votes += c.votes
      p.candidates += 1
    }
    if (winner) ensureParty(winner).seats += 1

    // ---- poll files
    let pollDoc = null
    let hasPolls = false
    let pollCount = 0
    const pollWinners = {}
    const pollPath = path.join(RAW, 'polls', `${ed}.json`)
    if (fs.existsSync(pollPath)) {
      pollDoc = JSON.parse(fs.readFileSync(pollPath, 'utf8'))
      pollCount = pollDoc.polls?.length ?? 0
      hasPolls = pollCount > 0
      if (hasPolls) {
        const center = pollDoc.center
        const pfill = new Geom(3)
        const plines = new Geom(4)
        const pollDetails = []
        for (const poll of pollDoc.polls) {
          const key = poll.winner || 'No winner'
          pollWinners[key] = (pollWinners[key] ?? 0) + 1
          const rgb = hexToRgb(poll.winner ? partyColor(poll.winner) : NO_DATA_COLOR)
          const polys = poll.polys ?? []
          for (const poly of polys) {
            // Poll polygons are already poll-local (relative to `center`);
            // the map adds `center` through a layer offset uniform.
            emitPolygonFill(pfill, poly, rgb)
            emitPolygonLines(plines, poly, pollBorderRgb)
          }
          // Hover detail: poll-local open rings (rounded 2 dp), bbox and votes.
          const entryRings = ringsJson(polys)
          const entryBbox = entryRings.length ? bboxOfPolys(polys, null, false) : [0, 0, 0, 0]
          pollDetails.push({
            n: poll.n ?? null,
            name: poll.name ?? '',
            winner: poll.winner ?? null,
            votes: poll.votes ?? {},
            electors: poll.electors ?? 0,
            rejected: poll.rejected ?? 0,
            bbox: entryBbox,
            rings: entryRings,
          })
        }
        fs.writeFileSync(path.join(OUT, 'polls', `${ed}_fill.bin`), pfill.finish())
        fs.writeFileSync(path.join(OUT, 'polls', `${ed}_borders.bin`), plines.finish())
        fs.writeFileSync(
          path.join(OUT, 'polls', `${ed}.json`),
          JSON.stringify({
            ed,
            name: info.name,
            center: [round2(center[0]), round2(center[1])],
            poll_count: pollCount,
            winners: pollWinners,
            polls: pollDetails,
            fill_url: `${apiBase}/polls/${ed}/fill`,
            borders_url: `${apiBase}/polls/${ed}/borders`,
          })
        )
        totalPolls += pollCount
      }
    }

    const province = info.province
    const abbr = PROVINCE_ABBR[province] ?? province.slice(0, 2).toUpperCase()
    if (!provinceStats.has(province)) {
      provinceStats.set(province, { name: province, abbr, ridings: 0, seats: {} })
      provinceSeatTotals.set(abbr, { name: province, abbr, ridings: 0, seats: {} })
    }
    provinceStats.get(province).ridings += 1
    provinceSeatTotals.get(abbr).ridings += 1
    if (winner) {
      const pst = provinceStats.get(province)
      pst.seats[winner] = (pst.seats[winner] ?? 0) + 1
      const pst2 = provinceSeatTotals.get(abbr)
      pst2.seats[winner] = (pst2.seats[winner] ?? 0) + 1
    }

    // ---- per-riding detail
    const detail = {
      ed,
      name: info.name,
      province,
      province_abbr: abbr,
      electors: info.electors,
      desks: info.desks,
      valid: info.valid,
      rejected: info.rejected,
      ballots,
      turnout: info.turnout,
      winner,
      winner_name: info.winnerName,
      has_polls: hasPolls,
      poll_count: pollCount,
      bbox,
      candidates: candidates.map((c) => ({
        name: c.name,
        party: c.party,
        votes: c.votes,
        pct: c.pct,
        elected: !!c.elected,
      })),
      rings: ringsJson(geoRiding.polys),
      polls_url: `${apiBase}/polls/${ed}`,
    }
    fs.writeFileSync(path.join(OUT, 'ridings', `${ed}.json`), JSON.stringify(detail))

    metaRidings.push({
      ed,
      name: info.name,
      province,
      province_abbr: abbr,
      winner,
      winner_name: info.winnerName,
      turnout: info.turnout,
      candidates: candidates.length,
      has_polls: hasPolls,
      bbox,
    })
  }

  const ridingsFillBuf = ridingFill.finish()
  const ridingsLinesBuf = ridingLines.finish()
  const pickBuf = buildPick(pickRidings)
  fs.writeFileSync(path.join(OUT, 'ridings_fill.bin'), ridingsFillBuf)
  fs.writeFileSync(path.join(OUT, 'ridings_borders.bin'), ridingsLinesBuf)
  fs.writeFileSync(path.join(OUT, 'ridings_pick.bin'), pickBuf)

  // ---- parties (all that ran candidates), seats desc then votes desc
  const parties = [...partyStats.values()]
    .map((p) => ({
      name: p.name,
      abbr: partyAbbr(p.name),
      seats: p.seats,
      votes: p.votes,
      pct: totalValid > 0 ? round1((p.votes / totalValid) * 100) : 0,
      color: partyColor(p.name),
    }))
    .sort((a, b) => b.seats - a.seats || b.votes - a.votes || a.name.localeCompare(b.name, 'en'))

  const seats = {}
  for (const p of parties) if (p.seats > 0) seats[p.name] = p.seats

  const provinces = [...provinceSeatTotals.values()].sort((a, b) => {
    const ia = PREFERRED_PROVINCE_ORDER.indexOf(a.abbr)
    const ib = PREFERRED_PROVINCE_ORDER.indexOf(b.abbr)
    return ia - ib
  })

  const meta = {
    id: eid,
    title: info.title ?? '',
    short_title: info.short_title ?? '',
    date: info.date ?? '',
    source: info.source ?? '',
    source_url: info.source_url ?? '',
    origin: ridingsDoc.origin,
    extent: ridingsDoc.extent,
    seats,
    parties,
    totals: {
      ridings: metaRidings.length,
      electors: totalElectors,
      valid: totalValid,
      rejected: totalRejected,
      ballots: totalBallots,
      turnout: totalElectors > 0 ? round1((totalBallots / totalElectors) * 100) : 0,
      polls: totalPolls,
    },
    provinces,
    ridings: metaRidings,
    geometry: {
      ridings_fill: `${apiBase}/geometry/ridings/fill`,
      ridings_borders: `${apiBase}/geometry/ridings/borders`,
    },
  }
  fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify(meta))

  const kb = (n) => `${(n / 1024).toFixed(1)} KB`
  console.log(`ridings: ${metaRidings.length}, polls: ${totalPolls}`)
  console.log(`ridings_fill.bin   ${kb(ridingsFillBuf.length)} (${ridingFill.count} verts)`)
  console.log(`ridings_borders.bin ${kb(ridingsLinesBuf.length)} (${ridingLines.count} verts)`)
  console.log(`ridings_pick.bin   ${kb(pickBuf.length)}`)
  console.log(`meta.json          ${kb(fs.statSync(path.join(OUT, 'meta.json')).size)}`)
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  console.log('seats:', JSON.stringify(seats))
  console.log(`parties: ${parties.length}, totals: ${JSON.stringify(meta.totals)}`)
}

main()
