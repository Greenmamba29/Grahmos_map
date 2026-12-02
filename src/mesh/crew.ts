import type { Point } from '../indoor/types'
import type { LwwEntry } from './crdt'
import { decodeHlc } from './hlc'
import { peerIdFor, verifyPayload } from './identity'

/**
 * Crew records: the people side of the mesh. Signed, replicated by the same anti-entropy as map reports,
 * so they reach devices that were out of range when they were written (store and forward).
 *
 * - CheckIn: one status per person per venue. Status vocabulary from bitchat's Offline Crew Mode
 *   (CrewCheckInStatus, Unlicense); see CHECKIN_STALE_MS for where we differ.
 * - ChannelMessage: a venue-wide message that any device holding it keeps offering to newcomers.
 * - Receipt: one small record per device listing the message ids it holds, so senders see delivery
 *   without a per-message acknowledgement storm.
 */
export type CheckInStatus = 'safe' | 'moving' | 'at-meetup' | 'need-help' | 'sos'

export const CHECKIN_STATUSES: readonly CheckInStatus[] = ['safe', 'moving', 'at-meetup', 'need-help', 'sos']

/** Most urgent first; `undefined` (no word) sits between "need help" and the reassuring statuses. */
export const STATUS_URGENCY: Record<CheckInStatus | 'no-word', number> = {
  sos: 0,
  'need-help': 1,
  'no-word': 2,
  moving: 3,
  'at-meetup': 4,
  safe: 5,
}

/** bitchat drops a check-in at this age. We keep it (last known status matters in a roll call) and flag it. */
export const CHECKIN_STALE_MS = 30 * 60_000
export const CHECKIN_TTL_MS = 12 * 60 * 60_000
export const MESSAGE_TTL_MS = 24 * 60 * 60_000
export const RECEIPT_TTL_MS = MESSAGE_TTL_MS
/** Records stamped further ahead than this are refused: a far-future clock would win forever. */
export const MAX_CLOCK_AHEAD_MS = 10 * 60_000
export const RECEIPT_MAX_IDS = 48

interface RecordBase {
  id: string
  venueId: string
  author: string
  authorName: string
  createdAt: number
  expiresAt: number
}

export interface CheckIn extends RecordBase {
  type: 'checkin'
  status: CheckInStatus
  note: string
  levelId?: string
  position?: Point
  /** Battery percent, 0–100. */
  battery?: number
}

export interface ChannelMessage extends RecordBase {
  type: 'message'
  text: string
}

export interface Receipt extends RecordBase {
  type: 'receipt'
  /** Ids of other people's messages this device holds (newest first, capped). */
  have: string[]
}

export type CrewRecord = CheckIn | ChannelMessage | Receipt

export interface SignedRecord extends LwwEntry<CrewRecord> {
  pub: string
  sig: string
}

export const checkInKey = (peerId: string, venueId: string) => `checkin:${peerId}:${venueId}`
export const receiptKey = (peerId: string, venueId: string) => `receipt:${peerId}:${venueId}`
export const messageKey = (id: string) => `msg:${id}`

const MAX_TTL: Record<CrewRecord['type'], number> = {
  checkin: CHECKIN_TTL_MS,
  message: MESSAGE_TTL_MS,
  receipt: RECEIPT_TTL_MS,
}

export function isCrewShaped(entry: unknown): boolean {
  const type = (entry as SignedRecord)?.value?.type
  return type === 'checkin' || type === 'message' || type === 'receipt'
}

/**
 * A crew record is accepted only when its author signed exactly { key, value, hlc }, it sits in the slot
 * that author owns (nobody can write another person's check-in or receipt), its lifetime is within the
 * protocol's cap, and its clock is not from the future. There is no "anyone may resolve" exception here.
 */
export function verifiedRecord(entry: unknown, now: number): entry is SignedRecord {
  const e = entry as SignedRecord
  const v = e?.value
  if (typeof e?.key !== 'string' || typeof e.hlc !== 'string' || typeof e.pub !== 'string' || typeof e.sig !== 'string') return false
  if (!v || typeof v.id !== 'string' || v.id !== e.key || typeof v.venueId !== 'string' || typeof v.author !== 'string') return false
  if (typeof v.createdAt !== 'number' || typeof v.expiresAt !== 'number') return false
  if (typeof v.authorName !== 'string' || v.authorName.length > 40) return false

  let signer: string
  try {
    signer = peerIdFor(e.pub)
  } catch {
    return false
  }
  const clock = decodeHlc(e.hlc)
  if (!clock || clock.node !== signer || v.author !== signer) return false
  if (clock.wall > now + MAX_CLOCK_AHEAD_MS || v.createdAt > now + MAX_CLOCK_AHEAD_MS) return false

  switch (v.type) {
    case 'checkin':
      if (e.key !== checkInKey(signer, v.venueId)) return false
      if (!CHECKIN_STATUSES.includes(v.status) || typeof v.note !== 'string' || v.note.length > 200) return false
      if (v.position !== undefined && !(Array.isArray(v.position) && v.position.length === 2 && v.position.every(Number.isFinite))) return false
      if (v.battery !== undefined && !(Number.isFinite(v.battery) && v.battery >= 0 && v.battery <= 100)) return false
      break
    case 'message':
      if (!e.key.startsWith('msg:') || typeof v.text !== 'string' || v.text.length === 0 || v.text.length > 500) return false
      break
    case 'receipt':
      if (e.key !== receiptKey(signer, v.venueId)) return false
      if (!Array.isArray(v.have) || v.have.length > RECEIPT_MAX_IDS || !v.have.every((id) => typeof id === 'string' && id.length <= 40)) return false
      break
    default:
      return false
  }
  if (v.expiresAt - v.createdAt > MAX_TTL[v.type] || v.expiresAt <= v.createdAt) return false
  return verifyPayload(e.pub, e.sig, { key: e.key, value: e.value, hlc: e.hlc })
}

export interface RollCallEntry {
  peerId: string
  name: string
  /** Undefined: in range (or seen recently) but no check-in — "no word". */
  status?: CheckInStatus
  note?: string
  levelId?: string
  position?: Point
  battery?: number
  /** When the status (or, with no status, the last radio contact) was recorded. */
  at: number
  /** The check-in is older than CHECKIN_STALE_MS. */
  stale: boolean
  /** Heard on the mesh within the presence window. */
  here: boolean
  trusted: boolean
}

const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const

/**
 * Distance and 8-point direction from one venue-grid point to another (bitchat's Crew Radar does this
 * with Haversine on GPS fixes; indoors we already have metres). Grid: x east, y south, rotated
 * `gridBearingDeg` clockwise from north-up (venue.anchor.bearing).
 */
export function relativeVector(from: Point, to: Point, gridBearingDeg = 0) {
  const dx = to[0] - from[0]
  const dy = to[1] - from[1]
  const meters = Math.hypot(dx, dy)
  const bearing = (((Math.atan2(dx, -dy) * 180) / Math.PI + gridBearingDeg) % 360 + 360) % 360
  return { meters, bearing, cardinal: CARDINALS[Math.round(bearing / 45) % 8] }
}
