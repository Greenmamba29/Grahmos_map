import { unzipSync as unzip } from 'fflate'
import { describe, expect, it } from 'vitest'
import golden from '../../rea/cot/golden.json'
import { createDemoVenue } from '../indoor/demoVenue'
import type { Venue } from '../indoor/types'
import { CHECKIN_TTL_MS, type CheckIn } from '../mesh/crew'
import type { Annotation } from '../mesh/protocol'
import {
  CotCompatError,
  annotationToCot,
  buildTakPackage,
  checkInToCot,
  cotEventCompat,
  cotToDrafts,
  geoToLocal,
  localToGeo,
  parseCot,
  pyFloatRepr,
  readTakFile,
  serializeCot,
  truncateFloat,
  venueToCot,
  type CotCompatInput,
} from './cot'

type Case = { name: string; input: CotCompatInput; expected: { value: { out: string | { error: string } } } }
const cases = golden as unknown as Case[]
const NOW = Date.UTC(2026, 11, 2, 7, 15, 30)

const venue: Venue = { ...createDemoVenue(), anchor: { lng: -122.4194, lat: 37.7749, bearing: 30 } }
const L = venue.levels[0].id

function report(over: Partial<Annotation> = {}): Annotation {
  return {
    id: 'r1', venueId: venue.id, type: 'closure', levelId: L, position: [42.5, 18.25], radius: 3, text: 'Smoke in corridor',
    author: 'aaaaaaaaaaaa', authorName: 'Avery', createdAt: NOW, expiresAt: NOW + 3_600_000, resolved: false, ...over,
  }
}
function status(over: Partial<CheckIn> = {}): CheckIn {
  return {
    type: 'checkin', id: 'checkin:bbbbbbbbbbbb:v', venueId: venue.id, author: 'bbbbbbbbbbbb', authorName: 'Blake', status: 'safe', note: '',
    levelId: L, position: [10, 12], battery: 64, createdAt: NOW, expiresAt: NOW + CHECKIN_TTL_MS, ...over,
  }
}

describe('cotEventCompat: parity with unmodified pytak 7.6.1 (rea/cot/golden.json)', () => {
  it('has a golden worth trusting', () => {
    expect(cases.length).toBeGreaterThanOrEqual(50)
    expect(cases.some((c) => typeof c.expected.value.out !== 'string')).toBe(true)
  })

  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const want = c.expected.value.out
    if (typeof want === 'string') expect(cotEventCompat(c.input)).toBe(want)
    else expect(() => cotEventCompat(c.input)).toThrowError(new CotCompatError(want.error))
  })

  it('reproduces Python float repr and Decimal truncation', () => {
    expect([12, 0.1, 1e-5, 1e16, 123456789012345.6].map(pyFloatRepr)).toEqual(['12.0', '0.1', '1e-05', '1e+16', '123456789012345.6'])
    expect(truncateFloat(37.77499999)).toBe('37.7749')
    expect(truncateFloat('38')).toBe('38')
    expect(truncateFloat(-0.00004)).toBe('0.0')
  })
})

describe('GrahmOS CoT layer', () => {
  // pytak cuts coordinates to 4 decimals (~11 m): fine for vehicles, a different room indoors.
  it('pytak-quirk: upstream writes 4-decimal coordinates; GrahmOS writes 7', () => {
    const upstream = cases.find((c) => c.name === 'realistic friendly unit')!
    expect(upstream.input.lat).toBe(37.7749295)
    expect(upstream.expected.value.out).toContain('lat="37.7749" lon="-122.4194"')
    const ours = serializeCot({ uid: 'u', type: 'a-f-G-U-C', how: 'm-g', time: NOW, stale: NOW + 1000, lat: 37.7749295, lon: -122.4194155 })
    expect(ours).toContain('lat="37.7749295" lon="-122.4194155"')
  })

  // pytak's stale is "seconds from now" where 0 silently becomes 120 s; ours is the report's own expiry.
  it('pytak-quirk: upstream stale 0 means 120 s; GrahmOS writes the absolute expiry', () => {
    const upstream = cases.find((c) => c.name === 'stale: zero means default')!
    expect(upstream.expected.value.out).toContain('stale="2026-12-02T07:17:30.123456Z"')
    expect(serializeCot(annotationToCot(report(), venue, NOW))).toContain('stale="2026-12-02T08:15:30.000Z"')
  })

  it('projects venue metres to WGS84 and back within a centimetre, bearing included', () => {
    for (const p of [[0, 0], [42.5, 18.25], [-12, 80], [120, -3]] as const) {
      const g = localToGeo(venue.anchor!, [p[0], p[1]])
      const back = geoToLocal(venue.anchor!, g.lat, g.lon)
      expect(Math.hypot(back[0] - p[0], back[1] - p[1])).toBeLessThan(0.01)
    }
    // Grid "up" points along the building's bearing: 30° east of north here.
    const up = localToGeo(venue.anchor!, [0, -100])
    expect(up.lat).toBeGreaterThan(venue.anchor!.lat)
    expect(up.lon).toBeGreaterThan(venue.anchor!.lng)
  })

  it('writes an SOS as a TAK 911 alert and a roll-call SOS as a unit plus its -9-1-1 alert', () => {
    const sos = serializeCot(annotationToCot(report({ type: 'sos', text: 'Injured, need medic' }), venue, NOW))
    expect(sos).toContain('type="b-a-o-tbl"')
    expect(sos).toContain('<emergency type="911 Alert">SOS: Injured, need medic</emergency>')
    const events = checkInToCot(status({ status: 'sos', note: 'Trapped' }), venue)
    expect(events.map((e) => [e.uid, e.type])).toEqual([
      ['GRAHMOS-bbbbbbbbbbbb', 'a-f-G-U-C'],
      ['GRAHMOS-bbbbbbbbbbbb-9-1-1', 'b-a-o-tbl'],
    ])
    expect(serializeCot(events[0])).toContain('<__group name="Red" role="Team Member" /><status battery="64" />')
    expect(checkInToCot(status({ position: undefined }), venue)).toEqual([])
  })

  it('round-trips reports through a TAK data package: type, level, place and radius survive', () => {
    const reports = [report(), report({ id: 'r2', type: 'hazard', text: 'Wet floor & "glass"', radius: 4.5, position: [60, 30] }), report({ id: 'r3', type: 'sos', text: 'Équipe bloquée 🆘', radius: 1 })]
    const zip = buildTakPackage('Civic Center', venueToCot(venue, reports, [status()], NOW))
    const events = readTakFile(zip)
    expect(events).toHaveLength(4)
    const { drafts, skipped } = cotToDrafts(events, venue, venue.levels[1].id, NOW)
    expect(skipped).toBe(1) // the roll-call unit marker is a person, not a map report
    expect(drafts.map((d) => [d.type, d.levelId, d.radius, d.text])).toEqual([
      ['closure', L, 3, 'Smoke in corridor'],
      ['hazard', L, 4.5, 'Wet floor & "glass"'],
      ['sos', L, 1, 'Équipe bloquée 🆘'],
    ])
    drafts.forEach((d, i) => expect(Math.hypot(d.position[0] - reports[i].position[0], d.position[1] - reports[i].position[1])).toBeLessThan(0.02))
  })

  it('lists every event in the package manifest', () => {
    const zip = buildTakPackage('Drill', venueToCot(venue, [report()], [], NOW))
    const files = Object.keys(readZip(zip))
    expect(files.sort()).toEqual(['GRAHMOS-r1/GRAHMOS-r1.cot', 'MANIFEST/manifest.xml'])
    expect(readZip(zip)['MANIFEST/manifest.xml']).toContain('<Content ignore="false" zipEntry="GRAHMOS-r1/GRAHMOS-r1.cot"><Parameter name="uid" value="GRAHMOS-r1" /></Content>')
  })

  it('imports markers written by TAK itself: alerts become SOS, cancels all-clear, the rest notes', () => {
    const at = localToGeo(venue.anchor!, [30, 20])
    const far = localToGeo(venue.anchor!, [5000, 5000])
    const ev = (uid: string, type: string, lat: number, lon: number, detail: string, stale = '2026-12-02T09:00:00Z') =>
      `<event version="2.0" uid="${uid}" type="${type}" how="h-g-i-g-o" time="2026-12-02T07:00:00Z" start="2026-12-02T07:00:00Z" stale="${stale}"><point lat="${lat}" lon="${lon}" hae="9999999.0" ce="9999999.0" le="9999999.0"/><detail>${detail}</detail></event>`
    const xml = `<events>
      ${ev('ANDROID-1-9-1-1', 'b-a-o-tbl', at.lat, at.lon, '<link uid="ANDROID-1" type="a-f-G-U-C" relation="p-p"/><contact callsign="VIPER-1-Alert"/><emergency type="911 Alert">VIPER-1</emergency>')}
      ${ev('spot-1', 'b-m-p-s-m', at.lat, at.lon, '<contact callsign="Triage point"/><color argb="-65536"/><remarks>Bring stretchers</remarks>')}
      ${ev('ANDROID-1-9-1-1b', 'b-a-o-can', at.lat, at.lon, '<emergency cancel="true">VIPER-1</emergency>')}
      ${ev('ANDROID-2', 'a-f-G-U-C', at.lat, at.lon, '<contact callsign="VIPER-2"/>')}
      ${ev('elsewhere', 'b-m-p-s-m', far.lat, far.lon, '<contact callsign="Other building"/>')}
      ${ev('old', 'b-m-p-s-m', at.lat, at.lon, '<contact callsign="Yesterday"/>', '2026-12-01T09:00:00Z')}
      <event uid="broken" type="b-m-p-s-m"><point lat="north" lon="5"/></event>
    </events>`
    const { drafts, skipped } = cotToDrafts(parseCot(xml), venue, L, NOW)
    expect(drafts.map((d) => [d.type, d.text])).toEqual([
      ['sos', 'TAK: VIPER-1-Alert'],
      ['note', 'TAK: Triage point'],
      ['all-clear', 'TAK: All clear'],
    ])
    expect(skipped).toBe(3)
    expect(parseCot('<event')).toEqual([])
  })

  it('refuses to export a venue that has no place on the globe', () => {
    expect(() => annotationToCot(report(), { ...venue, anchor: undefined }, NOW)).toThrow(/no geographic anchor/)
  })
})

function readZip(zip: Uint8Array): Record<string, string> {
  // Parsed with the same reader the importer uses, then decoded as text.
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(unzip(zip))) out[k] = new TextDecoder().decode(v)
  return out
}
