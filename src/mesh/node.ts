import { LwwMap } from './crdt'
import { HybridLogicalClock, decodeHlc } from './hlc'
import { fromHex, peerIdFor, signPayload, toHex, verifyPayload, type DeviceKey } from './identity'
import { buildFilter, bucket, contains, decodeToSortedSet } from './bitchat/gcs'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  MESH_PROTOCOL_VERSION,
  decodeEnvelope,
  encodeEnvelope,
  randomId,
  signedPart,
  type Annotation,
  type MeshBody,
  type MeshEnvelope,
  type PeerPresence,
  type GcsDigest,
  type SignedEntry,
} from './protocol'
import type { MeshTransport } from './transport'
import {
  CHECKIN_STALE_MS,
  CHECKIN_TTL_MS,
  MESSAGE_TTL_MS,
  RECEIPT_MAX_IDS,
  RECEIPT_TTL_MS,
  STATUS_URGENCY,
  checkInKey,
  isCrewShaped,
  messageKey,
  receiptKey,
  verifiedRecord,
  type CheckIn,
  type CheckInStatus,
  type ChannelMessage,
  type CrewRecord,
  type RollCallEntry,
  type SignedRecord,
} from './crew'

export { verifiedRecord }

export interface MeshNodeOptions {
  /** Ed25519 identity; the node's peer id is derived from its public key. */
  key: DeviceKey
  name: string
  venueId?: string
  now?: () => number
  /** Default flood radius in hops. */
  defaultTtl?: number
  initialAnnotations?: SignedEntry[]
  /** Peer ids whose reports are marked trusted (e.g. venue staff). */
  trusted?: Iterable<string>
}

export interface MeshStats {
  sent: number
  received: number
  relayed: number
  duplicates: number
  rejected: number
  /** Envelopes or CRDT entries whose signature, key or authorship did not check out. */
  forged: number
}

export interface MeshMessage {
  id: string
  from: string
  fromName: string
  text: string
  /** When the author wrote it (not when it reached this device). */
  at: number
}

const MAX_FRAME_CHARS = 512 * 1024
const SEEN_TTL_MS = 10 * 60 * 1000
const PRESENCE_TTL_MS = 90 * 1000
/** Same budget and false-positive rate bitchat uses for REQUEST_SYNC filters. */
const GCS_MAX_BYTES = 400
const GCS_FPR = 0.01
const OPS_PER_FRAME = 20
const encoder = new TextEncoder()

/** 16-byte id of one entry VERSION under a salt (bitchat ids are unsalted; see digestFor). */
function syncId(salt: string, e: { key: string; hlc: string }) {
  return sha256(encoder.encode(`${salt}|${e.key}|${e.hlc}`)).slice(0, 16)
}

/**
 * Store-and-forward flooding mesh node with CRDT anti-entropy.
 *
 * - Every envelope carries a unique id and a hop budget (TTL); nodes drop
 *   duplicates and relay the rest over all *other* links, so messages hop
 *   across phones, tabs and BLE relay radios without any infrastructure.
 * - Shared map state (closures, hazards, SOS) is a last-writer-wins CRDT,
 *   reconciled by digest exchange whenever a link comes up, so devices that
 *   were never online at the same time still converge via intermediaries.
 */
export class MeshNode {
  readonly peerId: string
  readonly publicHex: string
  name: string
  venueId?: string
  readonly clock: HybridLogicalClock
  readonly annotations: LwwMap<Annotation, SignedEntry>
  readonly stats: MeshStats = { sent: 0, received: 0, relayed: 0, duplicates: 0, rejected: 0, forged: 0 }
  readonly trusted: Set<string>
  /** People-side state: check-ins, venue messages and delivery receipts (see ./crew.ts). */
  readonly records = new LwwMap<CrewRecord, SignedRecord>()
  onVenue: (venue: unknown, from: string) => void = () => {}
  /** Signals addressed to this node for a direct WebRTC link (see transports/webrtc.ts). */
  onRtcSignal: (from: string, signal: Extract<MeshBody, { kind: 'rtc' }>['signal']) => void = () => {}

  private readonly peers = new Map<string, PeerPresence>()
  private readonly seen = new Map<string, number>()
  private readonly transports = new Set<MeshTransport>()
  private readonly listeners = new Set<() => void>()
  private readonly now: () => number
  private readonly defaultTtl: number
  private version = 0
  private readonly key: DeviceKey
  private lastReceipt = ''

  constructor(options: MeshNodeOptions) {
    this.key = options.key
    this.peerId = options.key.peerId
    this.publicHex = options.key.publicHex
    this.trusted = new Set(options.trusted)
    this.name = options.name
    this.venueId = options.venueId
    this.now = options.now ?? (() => Date.now())
    this.defaultTtl = options.defaultTtl ?? 6
    this.clock = new HybridLogicalClock(this.peerId, this.now)
    this.annotations = new LwwMap<Annotation, SignedEntry>()
    if (options.initialAnnotations) this.restore(options.initialAnnotations)
  }

  setTrusted(peerId: string, trusted: boolean) {
    if (trusted) this.trusted.add(peerId)
    else this.trusted.delete(peerId)
    this.emit()
  }

  /** Peer id that wrote the current version of an annotation (verified on merge). */
  writerOf(annotationId: string): string | undefined {
    const entry = this.annotations.all().find((e) => e.key === annotationId)
    return entry ? decodeHlc(entry.hlc)?.node : undefined
  }

  /** Signed entries as stored, for persistence. */
  signedEntries(): SignedEntry[] {
    return this.annotations.all()
  }

  signedRecords(): SignedRecord[] {
    return this.records.all()
  }

  private venueKey() {
    return this.venueId ?? '*'
  }

  private liveRecords(venueId: string | undefined = this.venueId): CrewRecord[] {
    const now = this.now()
    return this.records.values().filter((r) => r.expiresAt > now && (!venueId || venueId === '*' || r.venueId === venueId))
  }

  /** Venue messages this device holds, oldest first by when they were written. */
  get messages(): MeshMessage[] {
    return this.liveRecords()
      .filter((r): r is ChannelMessage => r.type === 'message')
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((m) => ({ id: m.id, from: m.author, fromName: m.authorName, text: m.text, at: m.createdAt }))
  }

  private publishRecord(value: CrewRecord) {
    const hlc = this.clock.tick()
    const entry: SignedRecord = {
      key: value.id,
      value,
      hlc,
      pub: this.publicHex,
      sig: signPayload(this.key, { key: value.id, value, hlc }),
    }
    this.records.merge(entry)
    this.broadcast(this.envelope({ kind: 'ops', entries: [entry] }))
    this.emit()
    return entry
  }

  private recordBase(ttl: number) {
    const now = this.now()
    return { venueId: this.venueKey(), author: this.peerId, authorName: this.name, createdAt: now, expiresAt: now + ttl }
  }

  /** Tells everyone, now and later (store and forward), how this person is doing. One status per person. */
  checkIn(status: CheckInStatus, details: Pick<CheckIn, 'levelId' | 'position' | 'battery'> & { note?: string } = {}) {
    return this.publishRecord({
      ...this.recordBase(CHECKIN_TTL_MS),
      type: 'checkin',
      id: checkInKey(this.peerId, this.venueKey()),
      status,
      note: (details.note ?? '').slice(0, 200),
      levelId: details.levelId,
      position: details.position,
      battery: details.battery,
    })
  }

  /** Live check-ins for a venue, this device's included (for export). */
  checkIns(venueId: string | undefined = this.venueId): CheckIn[] {
    return this.liveRecords(venueId).filter((r): r is CheckIn => r.type === 'checkin')
  }

  myCheckIn(): CheckIn | undefined {
    const mine = this.records.get(checkInKey(this.peerId, this.venueKey()))
    return mine?.type === 'checkin' && mine.expiresAt > this.now() ? mine : undefined
  }

  /**
   * Everyone this device knows about in the venue, most urgent first: their last check-in (even if the
   * person has since gone out of range), or "no word" for people heard on the mesh who haven't checked in.
   */
  rollCall(venueId: string | undefined = this.venueId): RollCallEntry[] {
    const now = this.now()
    const roll = new Map<string, RollCallEntry>()
    for (const r of this.liveRecords(venueId)) {
      if (r.type !== 'checkin' || r.author === this.peerId) continue
      roll.set(r.author, {
        peerId: r.author,
        name: r.authorName,
        status: r.status,
        note: r.note || undefined,
        levelId: r.levelId,
        position: r.position,
        battery: r.battery,
        at: r.createdAt,
        stale: now - r.createdAt > CHECKIN_STALE_MS,
        here: false,
        trusted: this.trusted.has(r.author),
      })
    }
    for (const p of this.activePeers()) {
      if (venueId && p.venueId && p.venueId !== venueId) continue
      const known = roll.get(p.peerId)
      if (known) {
        known.here = true
        // Live presence is fresher than the position recorded at check-in time.
        if (p.position && p.levelId) Object.assign(known, { levelId: p.levelId, position: p.position })
      } else {
        roll.set(p.peerId, {
          peerId: p.peerId, name: p.name, levelId: p.levelId, position: p.position, battery: p.battery,
          at: p.at, stale: false, here: true, trusted: this.trusted.has(p.peerId),
        })
      }
    }
    return [...roll.values()].sort(
      (a, b) => STATUS_URGENCY[a.status ?? 'no-word'] - STATUS_URGENCY[b.status ?? 'no-word'] || a.name.localeCompare(b.name),
    )
  }

  /** Names of the other devices known to hold a message (from their receipts). */
  heldBy(messageId: string): string[] {
    return this.liveRecords()
      .filter((r) => r.type === 'receipt' && r.author !== this.peerId && r.have.includes(messageId))
      .map((r) => r.authorName)
  }

  /** Publishes this device's receipt when the set of other people's messages it holds has changed. */
  private publishReceipt() {
    const have = this.liveRecords()
      .filter((r): r is ChannelMessage => r.type === 'message' && r.author !== this.peerId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, RECEIPT_MAX_IDS)
      .map((m) => m.id)
    const fingerprint = `${this.venueKey()}|${have.join(',')}`
    if (!have.length || fingerprint === this.lastReceipt) return
    this.lastReceipt = fingerprint
    this.publishRecord({ ...this.recordBase(RECEIPT_TTL_MS), type: 'receipt', id: receiptKey(this.peerId, this.venueKey()), have })
  }

  /**
   * Panic wipe (order after bitchat's panicClearAllData): cut every link first so nothing more leaves or
   * arrives, then drop all replicated state. The caller erases storage and the identity key.
   */
  wipe() {
    for (const transport of this.transports) transport.stop()
    this.transports.clear()
    this.annotations.delete(() => true)
    this.records.delete(() => true)
    this.peers.clear()
    this.seen.clear()
    this.lastReceipt = ''
    this.emit()
  }

  setVenue(venueId: string | undefined) {
    this.venueId = venueId
    this.sync()
  }

  setName(name: string) {
    this.name = name
    this.sync()
  }

  setVenueHandler(handler: (venue: unknown, from: string) => void) {
    this.onVenue = handler
  }

  /** Monotonic counter bumped on every observable change (for React). */
  get revision() {
    return this.version
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit() {
    this.version++
    for (const listener of this.listeners) listener()
  }

  addTransport(transport: MeshTransport) {
    this.transports.add(transport)
    transport.onFrame = (frame) => this.receive(frame, transport)
    transport.onStatusChange = () => this.emit()
    transport.onLinkUp = () => this.syncOn(transport)
    if (transport.status === 'up') transport.onLinkUp()
    this.emit()
  }

  removeTransport(transport: MeshTransport) {
    transport.stop()
    this.transports.delete(transport)
    this.emit()
  }

  links() {
    return [...this.transports]
  }

  activePeers(): PeerPresence[] {
    const cutoff = this.now() - PRESENCE_TTL_MS
    return [...this.peers.values()].filter((p) => p.at >= cutoff && p.peerId !== this.peerId)
  }

  activeAnnotations(venueId = this.venueId): Annotation[] {
    const now = this.now()
    return this.annotations
      .values()
      .filter((a) => (!venueId || a.venueId === venueId) && !a.resolved && (!a.expiresAt || a.expiresAt > now))
  }

  private envelope(body: MeshBody, ttl = this.defaultTtl): MeshEnvelope {
    const unsigned = {
      v: MESH_PROTOCOL_VERSION,
      id: randomId(),
      origin: this.peerId,
      ttl,
      hops: 0,
      hlc: this.clock.tick(),
      body,
      pub: this.publicHex,
    }
    return { ...unsigned, sig: signPayload(this.key, signedPart(unsigned)) }
  }

  private signEntry(annotation: Annotation): SignedEntry {
    const hlc = this.clock.tick()
    const sig = signPayload(this.key, { key: annotation.id, value: annotation, hlc })
    return { key: annotation.id, value: annotation, hlc, pub: this.publicHex, sig }
  }

  private broadcast(envelope: MeshEnvelope, except?: MeshTransport) {
    this.seen.set(envelope.id, this.now())
    const frame = encodeEnvelope(envelope)
    for (const transport of this.transports) {
      if (transport === except || transport.status !== 'up') continue
      transport.send(frame)
      this.stats.sent++
    }
  }

  private sendOn(transport: MeshTransport, envelope: MeshEnvelope) {
    if (transport.status !== 'up') return
    this.seen.set(envelope.id, this.now())
    transport.send(encodeEnvelope(envelope))
    this.stats.sent++
  }

  /** Creates or updates an annotation locally and floods it to the mesh. */
  publishAnnotation(annotation: Annotation) {
    const entry = this.signEntry(annotation)
    this.annotations.merge(entry)
    this.broadcast(this.envelope({ kind: 'ops', entries: [entry] }))
    this.emit()
    return entry
  }

  /** Merges entries from local storage or an import; emits when state changed. */
  restore(entries: unknown[]) {
    let changed = false
    for (const entry of entries) changed = this.mergeVerified(entry) === 'merged' || changed
    if (changed) this.emit()
    return changed
  }

  /** Routes an incoming entry to the store it belongs in, after verifying it for that store. */
  private mergeVerified(entry: unknown): 'merged' | 'known' | 'forged' {
    if (isCrewShaped(entry)) {
      if (!verifiedRecord(entry, this.now())) return 'forged'
      return this.records.merge(entry) ? 'merged' : 'known'
    }
    if (!verifiedEntry(entry)) return 'forged'
    return this.annotations.merge(entry) ? 'merged' : 'known'
  }

  resolveAnnotation(id: string) {
    const current = this.annotations.get(id)
    if (!current) return
    this.publishAnnotation({ ...current, resolved: true })
  }

  updatePresence(presence: Omit<PeerPresence, 'peerId' | 'name' | 'at' | 'venueId'>) {
    const full: PeerPresence = {
      ...presence,
      peerId: this.peerId,
      name: this.name,
      venueId: this.venueId,
      at: this.now(),
    }
    this.broadcast(this.envelope({ kind: 'presence', presence: full }, 3))
  }

  /**
   * Sends a venue-wide message. It is a signed record, not a one-shot broadcast: every device that holds
   * it offers it to newcomers for 24 hours, so people who were out of range still get it.
   */
  sendText(text: string) {
    const body = text.trim().slice(0, 500)
    if (!body) return
    this.publishRecord({ ...this.recordBase(MESSAGE_TTL_MS), type: 'message', id: messageKey(randomId()), text: body })
  }

  /** Sends a WebRTC signal to one peer over whatever links exist (signed, flooded, small TTL). */
  sendRtcSignal(to: string, signal: Extract<MeshBody, { kind: 'rtc' }>['signal']) {
    this.broadcast(this.envelope({ kind: 'rtc', to, signal }, 3))
  }

  shareVenue(venue: unknown) {
    this.broadcast(this.envelope({ kind: 'venue', venue }, 2))
  }

  /** Runs anti-entropy with every connected neighbour. */
  sync() {
    const now = this.now()
    this.records.delete((e) => e.value.expiresAt <= now)
    this.publishReceipt()
    for (const transport of this.transports) this.syncOn(transport)
    this.pruneSeen()
  }

  private hello(): MeshBody {
    return { kind: 'hello', name: this.name, venueId: this.venueId }
  }

  /** Hello doubles as a heartbeat so neighbours keep us in their peer list. */
  private syncOn(transport: MeshTransport) {
    this.sendOn(transport, this.envelope(this.hello(), 0))
    this.sendOn(
      transport,
      this.envelope({ kind: 'digest', venueId: this.venueId ?? '*', gcs: this.digestFor(this.venueId) }, 0),
    )
  }

  /** Everything worth offering a neighbour for this venue: map reports plus unexpired crew records. */
  private entriesFor(venueId?: string): (SignedEntry | SignedRecord)[] {
    const now = this.now()
    const inVenue = (v: { venueId: string }) => !venueId || venueId === '*' || v.venueId === venueId
    return [
      ...this.annotations.all().filter((e) => inVenue(e.value)),
      ...this.records.all().filter((e) => inVenue(e.value) && e.value.expiresAt > now),
    ]
  }

  /** GCS filter over salted ids of every entry version we hold (newest first, so trimming drops the oldest). */
  private digestFor(venueId?: string): GcsDigest {
    const salt = randomId(8)
    const entries = this.entriesFor(venueId).sort((a, b) => (a.hlc < b.hlc ? 1 : -1))
    const params = buildFilter(entries.map((e) => syncId(salt, e)), GCS_MAX_BYTES, GCS_FPR)
    return { p: params.p, m: params.m, data: toHex(params.data), salt, count: params.includedCount }
  }

  private pruneSeen() {
    const cutoff = this.now() - SEEN_TTL_MS
    for (const [id, at] of this.seen) if (at < cutoff) this.seen.delete(id)
  }

  /** Entry point for frames arriving from any transport. */
  receive(frame: string, from?: MeshTransport) {
    if (frame.length > MAX_FRAME_CHARS) {
      this.stats.rejected++
      return
    }
    const envelope = decodeEnvelope(frame)
    if (!envelope) {
      this.stats.rejected++
      return
    }
    if (envelope.origin === this.peerId || this.seen.has(envelope.id)) {
      this.stats.duplicates++
      return
    }
    // Authenticate before anything else touches the envelope. A forged copy is NOT marked seen, so it
    // can't shadow the genuine message with the same id when that arrives later.
    if (peerIdFor(envelope.pub) !== envelope.origin || !verifyPayload(envelope.pub, envelope.sig, signedPart(envelope))) {
      this.stats.forged++
      this.stats.rejected++
      return
    }
    if (!this.clock.receive(envelope.hlc)) {
      this.stats.rejected++
      return
    }
    this.seen.set(envelope.id, this.now())
    this.stats.received++
    if (this.seen.size > 5000) this.pruneSeen()

    const changed = this.handle(envelope, from)

    if (envelope.ttl > 0) {
      this.broadcast({ ...envelope, ttl: envelope.ttl - 1, hops: envelope.hops + 1 }, from)
      this.stats.relayed++
    }
    if (changed) this.emit()
  }

  private handle(envelope: MeshEnvelope, from?: MeshTransport): boolean {
    const body = envelope.body
    switch (body.kind) {
      case 'hello': {
        const existing = this.peers.get(envelope.origin)
        const fresh = !existing || this.now() - existing.at > PRESENCE_TTL_MS
        this.peers.set(envelope.origin, {
          ...existing,
          peerId: envelope.origin,
          name: String(body.name).slice(0, 40),
          venueId: body.venueId,
          at: this.now(),
        })
        // Introduce ourselves to newcomers so discovery is symmetric. The peer
        // is recorded first, so the reply cannot bounce back and forth.
        if (fresh && from) this.sendOn(from, this.envelope(this.hello(), 0))
        return true
      }
      case 'presence': {
        const p = body.presence
        if (!p || p.peerId !== envelope.origin) return false
        this.peers.set(p.peerId, { ...p, name: String(p.name).slice(0, 40), at: this.now() })
        return true
      }
      case 'ops': {
        let changed = false
        for (const entry of body.entries ?? []) {
          const outcome = this.mergeVerified(entry)
          if (outcome === 'forged') this.stats.forged++
          changed = outcome === 'merged' || changed
        }
        return changed
      }
      case 'digest': {
        if (!from) return false
        const gcs = body.gcs
        if (!gcs || typeof gcs.salt !== 'string' || typeof gcs.data !== 'string') return false
        let held: bigint[] = []
        try {
          held = decodeToSortedSet(gcs.p, gcs.m, fromHex(gcs.data))
        } catch {
          return false
        }
        const missing = this.entriesFor(body.venueId).filter((e) => !contains(held, bucket(syncId(gcs.salt, e), gcs.m)))
        for (let i = 0; i < missing.length; i += OPS_PER_FRAME) {
          this.sendOn(from, this.envelope({ kind: 'ops', entries: missing.slice(i, i + OPS_PER_FRAME) }, 0))
        }
        // A filter can't say what the sender has that we lack, so answer every first digest with our own.
        if (!body.reply) {
          this.sendOn(from, this.envelope({ kind: 'digest', venueId: body.venueId, gcs: this.digestFor(body.venueId), reply: true }, 0))
        }
        return false
      }
      case 'venue':
        this.onVenue(body.venue, envelope.origin)
        return false
      case 'rtc':
        if (body.to === this.peerId) this.onRtcSignal(envelope.origin, body.signal)
        return false
      default:
        return false
    }
  }
}

/**
 * A CRDT entry is accepted only if its signature covers exactly { key, value, hlc }, the HLC's node is the
 * signer's peer id, and the signer is the author — or the entry only marks the report resolved (any
 * responder may clear a hazard; nobody can create or edit one in someone else's name).
 */
export function verifiedEntry(entry: unknown): entry is SignedEntry {
  if (!isAnnotationEntry(entry)) return false
  const e = entry as SignedEntry
  if (typeof e.pub !== 'string' || typeof e.sig !== 'string') return false
  const signer = peerIdFor(e.pub)
  if (decodeHlc(e.hlc)?.node !== signer) return false
  if (e.value.author !== signer && e.value.resolved !== true) return false
  return verifyPayload(e.pub, e.sig, { key: e.key, value: e.value, hlc: e.hlc })
}

function isAnnotationEntry(entry: unknown): boolean {
  const e = entry as SignedEntry
  return (
    typeof e?.key === 'string' &&
    typeof e.hlc === 'string' &&
    typeof e.value?.id === 'string' &&
    e.value.id === e.key &&
    typeof e.value.levelId === 'string' &&
    Array.isArray(e.value.position) &&
    typeof e.value.radius === 'number'
  )
}
