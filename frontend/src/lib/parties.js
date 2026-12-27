// Party colours and short labels (palette fixed by CONTRACT.md, same as
// byelectionView plus the minor parties that appear in the poll-by-poll data
// and the 2021-only affiliations).

export const PARTY_COLORS = {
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
  // 2021-only affiliations.
  'Free Party Canada': '#2f8f8a',
  'Maverick Party': '#b55d3d',
  "Pour l'Indépendance du Québec": '#5b7fa6',
  VCP: '#8b6fb0',
  'National Citizens Alliance': '#7a6a55',
  "CFF - Canada's Fourth Front": '#c27ba0',
  'Parti Patriote': '#a0522d',
  Nationalist: '#6d7f5b'
}

export const FALLBACK_PARTY_COLOR = '#7d8a84'

// Polling divisions with no clear winner (no votes / tie).
export const NO_DATA_COLOR = '#c0c6c0'

// Riding borders / poll borders from the contract, used by legend notes.
export const RIDING_BORDER_COLOR = '#7d8a84'
export const POLL_BORDER_COLOR = '#63706a'

const ALIASES = {
  LPC: 'Liberal',
  CPC: 'Conservative',
  BQ: 'Bloc Québécois',
  NDP: 'NDP-New Democratic Party',
  GPC: 'Green Party',
  PPC: "People's Party - PPC",
  CFP: 'Canadian Future Party',
  IND: 'Independent'
}

export const PARTY_ABBREVIATIONS = {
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
  'No winner': 'No wnr',
  // 2021-only affiliations.
  'Free Party Canada': 'FPC',
  'Maverick Party': 'MAV',
  "Pour l'Indépendance du Québec": 'PIQ',
  VCP: 'VCP',
  'National Citizens Alliance': 'NCA',
  "CFF - Canada's Fourth Front": 'CFF',
  'Parti Patriote': 'PPA',
  Nationalist: 'NAT'
}

// Short display names used in the base-map legend so long party names fit the
// two-column legend grid. Falls back to the full party name.
const LEGEND_NAMES = {
  'NDP-New Democratic Party': 'New Democratic',
  "People's Party - PPC": 'People’s Party',
  'United Party of Canada (UP)': 'United Party',
  "CFF - Canada's Fourth Front": "Canada's Fourth Front"
}

function normalizePartyKey(value) {
  return String(value ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

const CANONICAL_BY_NORM = new Map(
  Object.keys(PARTY_COLORS).map((name) => [normalizePartyKey(name), name])
)

/** Maps a party label onto its palette key (tolerating apostrophe/spacing
 *  variants from different election feeds). */
export function canonicalParty(party) {
  if (!party) return party
  if (PARTY_COLORS[party] || PARTY_ABBREVIATIONS[party]) return party
  const key = CANONICAL_BY_NORM.get(normalizePartyKey(party))
  if (key) return key
  const alias = ALIASES[party] ?? ALIASES[String(party).trim().toUpperCase()]
  return alias ?? party
}

export function partyColor(party) {
  if (!party) return FALLBACK_PARTY_COLOR
  const key = canonicalParty(party)
  if (PARTY_COLORS[key]) return PARTY_COLORS[key]
  return FALLBACK_PARTY_COLOR
}

export function abbreviateParty(party) {
  if (!party) return '—'
  const key = canonicalParty(party)
  if (PARTY_ABBREVIATIONS[key]) return PARTY_ABBREVIATIONS[key]
  const words = String(party).split(/\s+/).filter(Boolean)
  if (words.length < 2) return String(party)
  return words
    .map((word) => word[0].toUpperCase())
    .join('')
    .slice(0, 4)
}

/** Short readable party name for the legend (falls back to the full name). */
export function legendPartyName(party) {
  if (!party) return '—'
  const key = canonicalParty(party)
  return LEGEND_NAMES[key] ?? String(party)
}
