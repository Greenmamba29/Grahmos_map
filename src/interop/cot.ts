/**
 * TAK interoperability: Cursor on Target (CoT) events and TAK data packages, so GrahmOS reports and
 * roll-call statuses open in ATAK / iTAK / WinTAK, and TAK markers import as map reports.
 *
 * Two layers:
 *  - `cotEventCompat` reproduces pytak's `cot_event` + `serialize_cot` byte for byte (golden recorded from
 *    unmodified pytak 7.6.1, Apache-2.0: rea/cot). Quirks included; do not fix them here.
 *  - Everything else is the GrahmOS layer. Each difference from pytak has a named test in cot.test.ts.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { GeoAnchor, Point, Venue } from '../indoor/types'
import type { CheckIn, CheckInStatus } from '../mesh/crew'
import type { Annotation, AnnotationType } from '../mesh/protocol'

// ---------------------------------------------------------------- pytak parity layer (do not fix)

export interface CotCompatInput {
  /** Wall clock, W3C dateTime with microseconds: 2026-12-02T07:15:30.123456Z. */
  now: string
  uid: string
  lat?: number | string | null
  lon?: number | string | null
  ce?: number | string | null
  hae?: number | string | null
  le?: number | string | null
  stale?: number | string | null
  cot_type?: string | null
  how?: string
  callsign?: string | null
}

/** Names the Python exception upstream raises for this input. */
export class CotCompatError extends Error {}

/** Python's repr() of a float: shortest round-trip digits, exponent form below 1e-4 and from 1e16. */
export function pyFloatRepr(x: number): string {
  if (Number.isNaN(x)) return 'nan'
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-inf'
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0'
  const [mantissa, e] = Math.abs(x).toExponential().split('e')
  const digits = mantissa.replace('.', '')
  const exp = Number(e)
  const sign = x < 0 ? '-' : ''
  if (exp >= -4 && exp < 16) {
    if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`
    return `${sign}${digits.slice(0, exp + 1).padEnd(exp + 1, '0')}.${digits.slice(exp + 1) || '0'}`
  }
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits
  return `${sign}${m}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`
}

/**
 * pytak.truncate_float: Decimal(str(value)) cut (never rounded) to `precision` decimals, trailing zeros
 * stripped, ".0" kept when the input looked like a float.
 */
export function truncateFloat(value: number | string, precision = 4): string {
  const original = typeof value === 'string' ? value : pyFloatRepr(value)
  const m = /^\s*([+-]?)(?:(\d+)\.?(\d*)|\.(\d+))(?:[eE]([+-]?\d+))?\s*$/.exec(original)
  if (!m) throw new CotCompatError('InvalidOperation')
  const digits = (m[2] ?? '') + (m[3] ?? m[4] ?? '')
  const scale = (m[3] ?? m[4] ?? '').length - Number(m[5] ?? 0)
  let whole: string
  let frac: string
  if (scale <= 0) {
    whole = digits + '0'.repeat(-scale)
    frac = ''
  } else {
    const padded = digits.padStart(scale + 1, '0')
    whole = padded.slice(0, -scale)
    frac = padded.slice(-scale)
  }
  whole = whole.replace(/^0+(?=\d)/, '')
  let text = `${m[1] === '-' ? '-' : ''}${whole}.${frac.slice(0, precision).padEnd(precision, '0')}`
  text = text.replace(/0+$/, '').replace(/\.$/, '')
  if (!text.includes('.') && /[.e]/i.test(original)) text += '.0'
  if (text === '-0' || text === '-0.0') return text.includes('.') ? '0.0' : '0'
  return text
}

/** ElementTree attribute escaping followed by ASCII output with numeric character references. */
function attr(value: string): string {
  let out = ''
  for (const ch of value) {
    const code = ch.codePointAt(0)!
    if (ch === '&') out += '&amp;'
    else if (ch === '<') out += '&lt;'
    else if (ch === '>') out += '&gt;'
    else if (ch === '"') out += '&quot;'
    else if (ch === '\n') out += '&#10;'
    else if (ch === '\r') out += '&#13;'
    else if (ch === '\t') out += '&#09;'
    else out += code > 127 ? `&#${code};` : ch
  }
  return out
}

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>'

function addSeconds(now: string, seconds: number): string {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)\.(\d{6})Z$/.exec(now)
  if (!m) throw new CotCompatError('ValueError')
  const at = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + seconds * 1000)
  return `${at.toISOString().slice(0, 19)}.${m[7]}Z`
}

/** Byte-for-byte pytak.serialize_cot(pytak.cot_event(..., flow_tag=False)). */
export function cotEventCompat(input: CotCompatInput): string {
  // int(stale or 120): zero and missing both mean the 120 s default; fractions truncate.
  let stale = 120
  if (typeof input.stale === 'number' && input.stale !== 0) stale = Math.trunc(input.stale)
  else if (typeof input.stale === 'string' && input.stale !== '') {
    if (!/^\s*[+-]?\d+\s*$/.test(input.stale)) throw new CotCompatError('ValueError')
    stale = parseInt(input.stale, 10)
  }
  const pyStr = (v: number | string | null | undefined) => (v === null || v === undefined ? '9999999.0' : typeof v === 'number' ? pyFloatRepr(v) : v)
  const coord = (v: number | string | null | undefined) => (v === null || v === undefined ? '0.0' : truncateFloat(v, 4))
  const lat = coord(input.lat)
  const lon = coord(input.lon)
  const event =
    `<event version="2.0" type="${attr(input.cot_type || 'a-u-G')}" uid="${attr(input.uid)}" how="${attr(input.how ?? 'm-g')}"` +
    ` time="${input.now}" start="${input.now}" stale="${stale ? addSeconds(input.now, stale) : input.now}">`
  const point = `<point lat="${lat}" lon="${lon}" hae="${attr(pyStr(input.hae))}" ce="${attr(pyStr(input.ce))}" le="${attr(pyStr(input.le))}" />`
  const detail = input.callsign ? `<detail><contact callsign="${attr(input.callsign)}" /></detail>` : '<detail />'
  return `${XML_DECLARATION}\n${event}${point}${detail}</event>`
}

// ---------------------------------------------------------------- GrahmOS layer

const M_PER_DEG_LAT = 111_320

/** Venue grid (x east, y south, rotated anchor.bearing clockwise from north-up) → WGS84. */
export function localToGeo(anchor: GeoAnchor, [x, y]: Point): { lat: number; lon: number } {
  const b = (anchor.bearing * Math.PI) / 180
  const east = x * Math.cos(b) - y * Math.sin(b)
  const north = -x * Math.sin(b) - y * Math.cos(b)
  return {
    lat: anchor.lat + north / M_PER_DEG_LAT,
    lon: anchor.lng + east / (M_PER_DEG_LAT * Math.cos((anchor.lat * Math.PI) / 180)),
  }
}

export function geoToLocal(anchor: GeoAnchor, lat: number, lon: number): Point {
  const b = (anchor.bearing * Math.PI) / 180
  const north = (lat - anchor.lat) * M_PER_DEG_LAT
  const east = (lon - anchor.lng) * M_PER_DEG_LAT * Math.cos((anchor.lat * Math.PI) / 180)
  return [east * Math.cos(b) - north * Math.sin(b), -east * Math.sin(b) - north * Math.cos(b)]
}

export interface CotEvent {
  uid: string
  type: string
  how: string
  /** ms since epoch. */
  time: number
  stale: number
  lat: number
  lon: number
  /** Circular error, metres. */
  ce?: number
  callsign?: string
  remarks?: string
  /** ARGB as a signed 32-bit integer, the form TAK writes. */
  color?: number
  /** TAK emergency detail: type text ("911 Alert") and whether this event cancels it. */
  emergency?: { type: string; cancel: boolean }
  battery?: number
  /** TAK team colour name (unit markers). */
  team?: string
  /** GrahmOS round-trip detail; TAK clients carry unknown detail elements untouched. */
  grahmos?: { kind: string; level?: string; radius?: number; status?: string }
}

const TYPE_911 = 'b-a-o-tbl'
const TYPE_CANCEL = 'b-a-o-can'
const TYPE_SPOT = 'b-m-p-s-m'
const TYPE_FRIENDLY = 'a-f-G-U-C'

const argb = (hex: number) => (0xff000000 | hex) | 0
const REPORT_COLOR: Record<AnnotationType, number> = {
  closure: argb(0xd93025),
  hazard: argb(0xf9ab00),
  sos: argb(0xc5221f),
  note: argb(0x5f6368),
  'all-clear': argb(0x188038),
}
const REPORT_LABEL: Record<AnnotationType, string> = { closure: 'Closure', hazard: 'Hazard', sos: 'SOS', note: 'Note', 'all-clear': 'All clear' }
const STATUS_TEAM: Record<CheckInStatus, string> = { safe: 'Green', moving: 'Cyan', 'at-meetup': 'Blue', 'need-help': 'Yellow', sos: 'Red' }
export const STATUS_LABEL: Record<CheckInStatus, string> = {
  safe: 'Safe',
  moving: 'On the move',
  'at-meetup': 'At meetup',
  'need-help': 'Need help',
  sos: 'SOS',
}

const iso = (ms: number) => new Date(ms).toISOString()
const text = (value: string) => attr(value)

/**
 * GrahmOS serialization. Differences from pytak, each with a named test: coordinates keep 7 decimals
 * (pytak cuts to 4, about 11 m — a different room indoors), and stale is an absolute time.
 */
export function serializeCot(e: CotEvent): string {
  const detail: string[] = []
  if (e.callsign) detail.push(`<contact callsign="${attr(e.callsign)}" />`)
  if (e.emergency) detail.push(`<emergency ${e.emergency.cancel ? 'cancel="true"' : `type="${attr(e.emergency.type)}"`}>${text(e.callsign ?? '')}</emergency>`)
  if (e.team) detail.push(`<__group name="${attr(e.team)}" role="Team Member" />`)
  if (e.battery !== undefined) detail.push(`<status battery="${Math.round(e.battery)}" />`)
  if (e.color !== undefined) detail.push(`<color argb="${e.color}" />`)
  if (e.remarks) detail.push(`<remarks>${text(e.remarks)}</remarks>`)
  if (e.grahmos) {
    const g = e.grahmos
    detail.push(
      `<__grahmos kind="${attr(g.kind)}"${g.level ? ` level="${attr(g.level)}"` : ''}${g.radius !== undefined ? ` radius="${g.radius}"` : ''}${g.status ? ` status="${attr(g.status)}"` : ''} />`,
    )
  }
  return (
    `${XML_DECLARATION}\n<event version="2.0" type="${attr(e.type)}" uid="${attr(e.uid)}" how="${attr(e.how)}" time="${iso(e.time)}" start="${iso(e.time)}" stale="${iso(e.stale)}">` +
    `<point lat="${e.lat.toFixed(7)}" lon="${e.lon.toFixed(7)}" hae="9999999.0" ce="${(e.ce ?? 9999999).toFixed(1)}" le="9999999.0" />` +
    `<detail>${detail.join('')}</detail></event>`
  )
}

function requireAnchor(venue: Venue): GeoAnchor {
  if (!venue.anchor) throw new Error(`"${venue.name}" has no geographic anchor, so it can't be placed on a TAK map`)
  return venue.anchor
}

const levelName = (venue: Venue, levelId?: string) => venue.levels.find((l) => l.id === levelId)?.name

export function annotationToCot(a: Annotation, venue: Venue, now: number): CotEvent {
  const { lat, lon } = localToGeo(requireAnchor(venue), a.position)
  const label = REPORT_LABEL[a.type]
  const where = levelName(venue, a.levelId)
  return {
    uid: `GRAHMOS-${a.id}`,
    type: a.type === 'sos' ? TYPE_911 : a.type === 'all-clear' ? TYPE_CANCEL : TYPE_SPOT,
    how: 'h-g-i-g-o',
    time: a.createdAt,
    stale: a.expiresAt ?? now + 12 * 60 * 60_000,
    lat,
    lon,
    ce: Math.max(a.radius, 1),
    callsign: `${label}: ${a.text}`.slice(0, 80),
    remarks: `${label}: ${a.text}${where ? ` | ${venue.name}, ${where}` : ''} | reported by ${a.authorName} via GrahmOS Maps`,
    color: REPORT_COLOR[a.type],
    emergency: a.type === 'sos' ? { type: '911 Alert', cancel: false } : a.type === 'all-clear' ? { type: '911 Alert', cancel: true } : undefined,
    grahmos: { kind: a.type, level: a.levelId, radius: a.radius },
  }
}

/** A roll-call status as a TAK friendly-unit marker; an SOS status also raises a TAK 911 alert. */
export function checkInToCot(c: CheckIn, venue: Venue): CotEvent[] {
  if (!c.position) return []
  const { lat, lon } = localToGeo(requireAnchor(venue), c.position)
  const where = levelName(venue, c.levelId)
  const unit: CotEvent = {
    uid: `GRAHMOS-${c.author}`,
    type: TYPE_FRIENDLY,
    how: 'h-g-i-g-o',
    time: c.createdAt,
    stale: c.expiresAt,
    lat,
    lon,
    ce: 5,
    callsign: c.authorName,
    remarks: `${STATUS_LABEL[c.status]}${c.note ? `: ${c.note}` : ''}${where ? ` | ${venue.name}, ${where}` : ''} | via GrahmOS Maps`,
    team: STATUS_TEAM[c.status],
    battery: c.battery,
    grahmos: { kind: 'checkin', level: c.levelId, status: c.status },
  }
  if (c.status !== 'sos') return [unit]
  // TAK convention: a device's emergency event uses the device uid with a -9-1-1 suffix.
  return [unit, { ...unit, uid: `${unit.uid}-9-1-1`, type: TYPE_911, emergency: { type: '911 Alert', cancel: false }, team: undefined, battery: undefined }]
}

/** Parses one CoT document: a single <event>, or any wrapper containing events. Malformed events are skipped. */
export function parseCot(xml: string): CotEvent[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length) return []
  const out: CotEvent[] = []
  for (const el of Array.from(doc.getElementsByTagName('event'))) {
    const point = el.getElementsByTagName('point')[0]
    const lat = Number(point?.getAttribute('lat'))
    const lon = Number(point?.getAttribute('lon'))
    const uid = el.getAttribute('uid')
    const type = el.getAttribute('type')
    if (!point || !uid || !type || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue
    const first = (tag: string) => el.getElementsByTagName(tag)[0]
    const time = Date.parse(el.getAttribute('time') ?? '')
    const stale = Date.parse(el.getAttribute('stale') ?? '')
    const ce = Number(point.getAttribute('ce'))
    const emergency = first('emergency')
    const color = Number(first('color')?.getAttribute('argb'))
    const battery = Number(first('status')?.getAttribute('battery'))
    const g = first('__grahmos')
    const radius = Number(g?.getAttribute('radius'))
    out.push({
      uid,
      type,
      how: el.getAttribute('how') ?? 'm-g',
      time: Number.isFinite(time) ? time : 0,
      stale: Number.isFinite(stale) ? stale : 0,
      lat,
      lon,
      ce: Number.isFinite(ce) && ce < 9_000_000 ? ce : undefined,
      callsign: first('contact')?.getAttribute('callsign') ?? undefined,
      remarks: first('remarks')?.textContent ?? undefined,
      color: first('color') && Number.isFinite(color) ? color : undefined,
      emergency: emergency
        ? { type: emergency.getAttribute('type') ?? 'Alert', cancel: emergency.getAttribute('cancel') === 'true' }
        : undefined,
      battery: first('status')?.hasAttribute('battery') && Number.isFinite(battery) ? battery : undefined,
      team: first('__group')?.getAttribute('name') ?? undefined,
      grahmos: g
        ? {
            kind: g.getAttribute('kind') ?? '',
            level: g.getAttribute('level') ?? undefined,
            radius: g.hasAttribute('radius') && Number.isFinite(radius) ? radius : undefined,
            status: g.getAttribute('status') ?? undefined,
          }
        : undefined,
    })
  }
  return out
}

export type AnnotationDraft = Pick<Annotation, 'type' | 'levelId' | 'position' | 'radius' | 'text' | 'expiresAt'> & { source: string }

const REPORT_TYPES: readonly AnnotationType[] = ['closure', 'hazard', 'sos', 'note', 'all-clear']

/**
 * Turns TAK events into map-report drafts for a venue. GrahmOS exports round-trip exactly; anything else
 * becomes an SOS (TAK emergency alerts), an all-clear (alert cancelled) or a note. Events more than
 * `marginMeters` outside the building, already stale, or roll-call unit markers are skipped.
 */
export function cotToDrafts(events: CotEvent[], venue: Venue, defaultLevelId: string, now: number, marginMeters = 50) {
  const anchor = requireAnchor(venue)
  const xs = venue.levels.flatMap((l) => l.outline.map((p) => p[0]))
  const ys = venue.levels.flatMap((l) => l.outline.map((p) => p[1]))
  const inside = ([x, y]: Point) =>
    x >= Math.min(...xs) - marginMeters && x <= Math.max(...xs) + marginMeters && y >= Math.min(...ys) - marginMeters && y <= Math.max(...ys) + marginMeters
  const drafts: AnnotationDraft[] = []
  let skipped = 0
  for (const e of events) {
    const position = geoToLocal(anchor, e.lat, e.lon)
    if (e.grahmos?.kind === 'checkin' || e.type.startsWith('a-') || !inside(position) || (e.stale && e.stale < now)) {
      skipped++
      continue
    }
    const known = REPORT_TYPES.find((t) => t === e.grahmos?.kind)
    const type: AnnotationType = known ?? (e.emergency?.cancel || e.type === TYPE_CANCEL ? 'all-clear' : e.emergency || e.type.startsWith('b-a-') ? 'sos' : 'note')
    const levelId = venue.levels.some((l) => l.id === e.grahmos?.level) ? e.grahmos!.level! : defaultLevelId
    const body = (known ? e.callsign?.replace(/^[^:]+:\s*/, '') : e.callsign || e.remarks) || REPORT_LABEL[type]
    drafts.push({
      type,
      levelId,
      position,
      radius: e.grahmos?.radius ?? (type === 'closure' || type === 'hazard' ? Math.min(Math.max(e.ce ?? 3, 1), 30) : 1),
      text: (known ? body : `TAK: ${body}`).slice(0, 200),
      expiresAt: e.stale || undefined,
      source: e.uid,
    })
  }
  return { drafts, skipped }
}

/** A TAK data package (zip): one .cot file per event plus MANIFEST/manifest.xml. Import it in ATAK, iTAK or WinTAK. */
export function buildTakPackage(name: string, events: CotEvent[]): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  const contents: string[] = []
  for (const e of events) {
    const safe = e.uid.replace(/[^A-Za-z0-9._-]/g, '_')
    const entry = `${safe}/${safe}.cot`
    files[entry] = strToU8(serializeCot(e))
    contents.push(`<Content ignore="false" zipEntry="${attr(entry)}"><Parameter name="uid" value="${attr(e.uid)}" /></Content>`)
  }
  const packageUid = `GRAHMOS-${name.replace(/[^A-Za-z0-9._-]/g, '_')}`
  files['MANIFEST/manifest.xml'] = strToU8(
    `<MissionPackageManifest version="2"><Configuration><Parameter name="uid" value="${attr(packageUid)}" /><Parameter name="name" value="${attr(name)}" /></Configuration>` +
      `<Contents>${contents.join('')}</Contents></MissionPackageManifest>`,
  )
  return zipSync(files, { level: 6 })
}

/** Reads CoT from a TAK data package (zip), or from a bare .cot / .xml file. */
export function readTakFile(bytes: Uint8Array): CotEvent[] {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b
  if (!isZip) return parseCot(strFromU8(bytes))
  const events: CotEvent[] = []
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    if (/\.(cot|xml)$/i.test(path) && !/manifest\.xml$/i.test(path)) events.push(...parseCot(strFromU8(data)))
  }
  return events
}

/** Everything shareable about a venue right now, as CoT. */
export function venueToCot(venue: Venue, annotations: Annotation[], checkIns: CheckIn[], now: number): CotEvent[] {
  return [...annotations.map((a) => annotationToCot(a, venue, now)), ...checkIns.flatMap((c) => checkInToCot(c, venue))]
}
