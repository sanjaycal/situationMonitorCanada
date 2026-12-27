// Weather alert type colours and province names (CONTRACT.md). Unknown alert
// types are drawn and labelled as `statement`.

export const WEATHER_TYPES = ['warning', 'watch', 'advisory', 'statement']

export const WEATHER_COLORS = {
  warning: { fill: '#d64a2b', border: '#9f2d16' },
  watch: { fill: '#e0a020', border: '#a06a08' },
  advisory: { fill: '#3a7cc4', border: '#255c9c' },
  statement: { fill: '#788796', border: '#4f5d6b' }
}

export function alertType(type) {
  return WEATHER_COLORS[type] ? type : 'statement'
}

export function alertFill(type, colors) {
  const key = alertType(type)
  return colors?.[key]?.fill ?? WEATHER_COLORS[key].fill
}

export function alertBorder(type, colors) {
  const key = alertType(type)
  return colors?.[key]?.border ?? WEATHER_COLORS[key].border
}

export const PROVINCE_NAMES = {
  AB: 'Alberta',
  BC: 'British Columbia',
  MB: 'Manitoba',
  NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia',
  NT: 'Northwest Territories',
  NU: 'Nunavut',
  ON: 'Ontario',
  PE: 'Prince Edward Island',
  QC: 'Quebec',
  SK: 'Saskatchewan',
  YT: 'Yukon'
}

export function provinceName(code) {
  if (!code) return '—'
  return PROVINCE_NAMES[code] ?? code
}
