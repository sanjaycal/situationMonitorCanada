const MONTHS_SHORT = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const MONTHS_LONG = [
  'JANUARY',
  'FEBRUARY',
  'MARCH',
  'APRIL',
  'MAY',
  'JUNE',
  'JULY',
  'AUGUST',
  'SEPTEMBER',
  'OCTOBER',
  'NOVEMBER',
  'DECEMBER'
]

/** Picks a readable text colour to sit on top of a background colour. */
export function contrastText(hex) {
  const value = String(hex ?? '').replace('#', '')
  if (value.length !== 6) return '#14181a'
  const r = parseInt(value.slice(0, 2), 16) / 255
  const g = parseInt(value.slice(2, 4), 16) / 255
  const b = parseInt(value.slice(4, 6), 16) / 255
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return luma > 0.55 ? '#14181a' : '#ffffff'
}

export function formatNumber(value) {
  if (value == null || Number.isNaN(Number(value))) return '—'
  return Number(value).toLocaleString('en-CA')
}

export function formatPct(value) {
  if (value == null || Number.isNaN(Number(value))) return '—'
  return `${Number(value).toFixed(1)}%`
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function parseDate(value) {
  if (value == null || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d))
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** "2025-04-28" -> "28 APRIL 2025". */
export function formatDateLong(value) {
  const date = parseDate(value)
  if (!date) return '—'
  return `${date.getUTCDate()} ${MONTHS_LONG[date.getUTCMonth()]} ${date.getUTCFullYear()}`
}

/** UTC clock, e.g. "22:08" (caller appends " UTC"). */
export function formatUtcClock(value) {
  const date = parseDate(value)
  if (!date) return '—'
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
}

/** Compact UTC expiry for the alert list, e.g. "26 DEC 12:23 UTC". */
export function formatExpiry(value) {
  const date = parseDate(value)
  if (!date) return '—'
  return `${pad2(date.getUTCDate())} ${MONTHS_SHORT[date.getUTCMonth()]} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`
}

/** Full UTC stamp for the alert detail card, e.g. "25 DEC 2026 · 20:23 UTC". */
export function formatUtcStamp(value) {
  const date = parseDate(value)
  if (!date) return '—'
  return `${pad2(date.getUTCDate())} ${MONTHS_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()} · ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`
}

/** "changed_from" -> "CHANGED FROM". */
export function formatStatus(value) {
  if (!value) return '—'
  return String(value).replace(/_/g, ' ')
}

/** Only plain http(s) URLs are allowed as credit/source anchor hrefs. */
export function safeHref(url) {
  if (typeof url !== 'string') return null
  return /^https?:\/\/[^\s]+$/i.test(url) ? url : null
}

/** "2026-12-25T22:35:14.704457953Z" -> "25 DEC 2026 · 22:35 UTC" (UTC). */
export function formatSourceUpdated(value) {
  const date = parseDate(value)
  if (!date) return value ? String(value) : '—'
  return `${pad2(date.getUTCDate())} ${MONTHS_SHORT[date.getUTCMonth()]} ${date.getUTCFullYear()} · ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`
}

/** Date-only strings ("2025-04-28") stay as-is; timestamps get the UTC stamp. */
export function formatUpdated(value) {
  if (!value) return '—'
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  return formatSourceUpdated(value)
}
