// Fixtures for the pytak cot_event seam: one realistic event plus cases aimed at edges
// (coordinate truncation, Python float repr, stale coercion, XML escaping, non-ASCII).
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const now = '2026-12-02T07:15:30.123456Z'
const base = { now, uid: 'GRAHMOS-a1b2c3', lat: 37.7749295, lon: -122.4194155, ce: 5.5, hae: 12.25, le: 3.5, stale: 300, cot_type: 'a-f-G-U-C', how: 'h-g-i-g-o', callsign: 'Responder 1' }
const fx = [{ name: 'realistic friendly unit', input: base }]
const add = (name, over) => fx.push({ name, input: { ...base, ...over } })

// Coordinates: pytak truncates (never rounds) to 4 decimals and strips zeros.
for (const [name, lat, lon] of [
  ['truncates not rounds', 37.77499999, -122.41949999],
  ['integer-valued floats', 38, -122],
  ['short decimals', 37.5, -0.25],
  ['tiny positive', 0.00004, 0.00009],
  ['tiny negative becomes 0.0', -0.00004, -0.00001],
  ['exponent repr', 1e-7, -2.5e-9],
  ['exact 4 decimals', 51.5074, 0.1278],
  ['trailing zero after truncation', 10.10004, 20.20009],
  ['poles and antimeridian', -90, 180],
  ['zero', 0, 0],
  ['large magnitude', 123456789.123456, -1e16],
]) add(`coords: ${name}`, { lat, lon })
for (const [name, lat, lon] of [
  ['numeric strings', '37.77493', '-122.41942'],
  ['integer strings stay integers', '38', '-122'],
  ['exponent strings', '1E2', '2.5e-3'],
  ['padded zeros', '037.5000', '-0.0'],
  ['plus sign', '+12.34567', '+0'],
  ['not a number', 'north', '5'],
  ['empty string', '', '5'],
]) add(`coord strings: ${name}`, { lat, lon })
add('coords: missing', { lat: null, lon: null })

// hae / ce / le go through Python str(): float repr for numbers, verbatim for strings.
for (const [name, v] of [
  ['integer float', 12], ['fraction', 0.1], ['negative', -3.75], ['small exponent', 0.00001], ['smaller exponent', 1.5e-7],
  ['boundary 1e-4', 0.0001], ['large fixed', 123456789012345.6], ['boundary 1e16', 1e16], ['big exponent', 1.2345e22], ['zero', 0],
  ['string verbatim', '9999999.0'], ['string integer', '15'], ['string junk', 'unknown'],
]) add(`hae/ce/le: ${name}`, { hae: v, ce: v, le: v })
add('hae/ce/le: missing', { hae: null, ce: null, le: null })

// stale: int(stale or 120) seconds added to now.
for (const [name, stale] of [['default when missing', null], ['zero means default', 0], ['fraction floors', 30.9], ['negative', -60], ['a day', 86400], ['string', '45'], ['crosses midnight and month', 61470]])
  add(`stale: ${name}`, { stale })

// Type, how, uid, callsign.
add('type: default when missing', { cot_type: null })
add('type: emergency alert', { cot_type: 'b-a-o-tbl', how: 'h-e' })
add('how: default', { how: undefined })
add('callsign: missing', { callsign: null })
add('callsign: empty', { callsign: '' })
add('callsign: xml specials', { callsign: `A&B <"quoted"> 'single'` })
add('callsign: newline and tab', { callsign: 'line1\nline2\tend' })
add('callsign: accents', { callsign: 'Équipe Zoë' })
add('callsign: emoji and CJK', { callsign: '救援 🆘' })
add('uid: specials', { uid: 'grahmos.venue/1:"x"&<y>' })
add('now: end of year', { now: '2026-12-31T23:59:59.999999Z', stale: 2 })
add('now: zero microseconds', { now: '2026-03-01T00:00:00.000000Z' })

writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures.json'), JSON.stringify(fx, null, 2) + '\n')
console.log(`${fx.length} fixtures`)
