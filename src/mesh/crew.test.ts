import { describe, expect, it } from 'vitest'
import { generateKey, signPayload, type DeviceKey } from './identity'
import { MeshNode, verifiedRecord } from './node'
import { CHECKIN_STALE_MS, CHECKIN_TTL_MS, MESSAGE_TTL_MS, relativeVector, type CheckIn, type SignedRecord } from './crew'
import { MemoryTransport } from './transports/memory'

function keyFor(seed: string): DeviceKey {
  const bytes = new Uint8Array(32)
  for (let i = 0; i < seed.length; i++) bytes[i % 32] = (bytes[i % 32] + seed.charCodeAt(i) * (i + 1)) & 0xff
  bytes[31] ^= seed.length
  return generateKey(bytes)
}

/** Nodes share one controllable clock so expiry is deterministic. */
function world(start = 1_800_000_000_000) {
  let t = start
  const node = (seed: string) => new MeshNode({ key: keyFor(seed), name: seed, venueId: 'v', now: () => t })
  return { node, advance: (ms: number) => (t += ms), now: () => t }
}

async function link(a: MeshNode, b: MeshNode, label: string) {
  const [left, right] = MemoryTransport.pair(`${label}-l`, `${label}-r`)
  a.addTransport(left)
  b.addTransport(right)
  await right.start()
  await left.start()
  return () => {
    a.removeTransport(left)
    b.removeTransport(right)
  }
}

function forge(signer: DeviceKey, value: CheckIn, hlcWall: number): SignedRecord {
  const hlc = `${hlcWall.toString(36).padStart(10, '0')}:0000:${signer.peerId}`
  return { key: value.id, value, hlc, pub: signer.publicHex, sig: signPayload(signer, { key: value.id, value, hlc }) }
}

describe('roll call check-ins (after bitchat Crew Mode)', () => {
  it('carries a check-in to someone who was never in range of the sender', async () => {
    const w = world()
    const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(w.node)
    const cut = await link(alice, bob, 'ab')
    alice.checkIn('need-help', { note: 'Twisted ankle, stairwell B', levelId: 'L2', position: [12, 30], battery: 41 })
    cut() // Alice walks out of range; Bob is now the courier.
    w.advance(5 * 60_000)
    await link(bob, carol, 'bc')

    const entry = carol.rollCall().find((p) => p.peerId === alice.peerId)
    expect(entry).toMatchObject({ name: 'alice', status: 'need-help', note: 'Twisted ankle, stairwell B', levelId: 'L2', battery: 41, here: false })
    expect(entry?.stale).toBe(false)
  })

  it('keeps one status per person: the newest check-in wins', async () => {
    const w = world()
    const [alice, bob] = ['alice', 'bob'].map(w.node)
    await link(alice, bob, 'ab')
    alice.checkIn('need-help')
    w.advance(1000)
    alice.checkIn('safe')
    const mine = bob.rollCall().filter((p) => p.peerId === alice.peerId)
    expect(mine).toHaveLength(1)
    expect(mine[0].status).toBe('safe')
  })

  it("rejects a check-in written in someone else's name", async () => {
    const w = world()
    const [alice, bob] = ['alice', 'bob'].map(w.node)
    const mallory = keyFor('mallory')
    const fake: CheckIn = {
      type: 'checkin', id: `checkin:${alice.peerId}:v`, venueId: 'v', author: alice.peerId, authorName: 'alice',
      status: 'safe', note: '', createdAt: w.now(), expiresAt: w.now() + CHECKIN_TTL_MS,
    }
    const forged = forge(mallory, fake, w.now())
    expect(verifiedRecord(forged, w.now())).toBe(false)
    // Signing as herself but claiming Alice's slot is no better.
    expect(verifiedRecord(forge(mallory, { ...fake, author: mallory.peerId }, w.now()), w.now())).toBe(false)
    expect(bob.restore([forged])).toBe(false)
    expect(bob.rollCall()).toHaveLength(0)
    expect(alice.rollCall()).toHaveLength(0)
  })

  it('lists people in range who have not checked in as "no word", most urgent first', async () => {
    const w = world()
    const [alice, bob, carol, dave] = ['alice', 'bob', 'carol', 'dave'].map(w.node)
    await link(alice, bob, 'ab')
    await link(alice, carol, 'ac')
    await link(alice, dave, 'ad')
    bob.checkIn('safe')
    carol.checkIn('sos')
    const roll = alice.rollCall()
    expect(roll.map((p) => [p.name, p.status ?? 'no-word'])).toEqual([
      ['carol', 'sos'],
      ['dave', 'no-word'],
      ['bob', 'safe'],
    ])
    expect(roll.every((p) => p.here)).toBe(true)
  })

  // bitchat drops a check-in 30 minutes after it was sent (CrewRadarStore.defaultCheckInTTLSeconds = 1800).
  // A roll call needs the last known status, so GrahmOS keeps it for 12 hours and marks it stale instead.
  it('bitchat-quirk: a 30-minute-old check-in is kept and marked stale, not dropped', async () => {
    const w = world()
    const [alice, bob] = ['alice', 'bob'].map(w.node)
    await link(alice, bob, 'ab')
    alice.checkIn('safe')
    expect(CHECKIN_STALE_MS).toBe(30 * 60_000)
    w.advance(CHECKIN_STALE_MS + 60_000)
    expect(bob.rollCall().find((p) => p.peerId === alice.peerId)).toMatchObject({ status: 'safe', stale: true })
    w.advance(CHECKIN_TTL_MS)
    expect(bob.rollCall().find((p) => p.peerId === alice.peerId)?.status).toBeUndefined()
  })

  it('refuses records that claim a longer life than the protocol allows, or come from the future', () => {
    const w = world()
    const alice = keyFor('alice')
    const base: CheckIn = {
      type: 'checkin', id: `checkin:${alice.peerId}:v`, venueId: 'v', author: alice.peerId, authorName: 'alice',
      status: 'safe', note: '', createdAt: w.now(), expiresAt: w.now() + CHECKIN_TTL_MS,
    }
    expect(verifiedRecord(forge(alice, base, w.now()), w.now())).toBe(true)
    expect(verifiedRecord(forge(alice, { ...base, expiresAt: w.now() + 10 * CHECKIN_TTL_MS }, w.now()), w.now())).toBe(false)
    // A far-future clock would win last-writer-wins forever.
    expect(verifiedRecord(forge(alice, base, w.now() + 60 * 60_000), w.now())).toBe(false)
    expect(verifiedRecord(forge(alice, { ...base, status: 'fine' as never }, w.now()), w.now())).toBe(false)
  })
})

describe('store-and-forward messages with receipts', () => {
  it('delivers a message later, through a courier, to someone who was out of range when it was sent', async () => {
    const w = world()
    const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(w.node)
    const cut = await link(alice, bob, 'ab')
    alice.sendText('Exit B is blocked, use Exit D')
    cut()
    expect(carol.messages).toHaveLength(0)
    w.advance(20 * 60_000)
    await link(bob, carol, 'bc')
    expect(carol.messages.map((m) => [m.fromName, m.text])).toEqual([['alice', 'Exit B is blocked, use Exit D']])
    expect(carol.messages[0].at).toBe(w.now() - 20 * 60_000)
  })

  it('tells the sender which devices hold the message once receipts flow back', async () => {
    const w = world()
    const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(w.node)
    await link(alice, bob, 'ab')
    await link(bob, carol, 'bc')
    alice.sendText('Roll call at the east lobby')
    const id = alice.messages[0].id
    expect(alice.heldBy(id)).toEqual([])
    bob.sync()
    carol.sync()
    expect(alice.heldBy(id).sort()).toEqual(['bob', 'carol'])
    // Receipts are one small record per device, not one per message.
    alice.sendText('Second message')
    bob.sync()
    expect(bob.signedRecords().filter((r) => r.value.type === 'receipt' && r.value.author === bob.peerId)).toHaveLength(1)
  })

  it('stops carrying a message after 24 hours', async () => {
    const w = world()
    const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(w.node)
    const cut = await link(alice, bob, 'ab')
    alice.sendText('old news')
    cut()
    w.advance(MESSAGE_TTL_MS + 1000)
    await link(bob, carol, 'bc')
    expect(carol.messages).toHaveLength(0)
    bob.sync()
    expect(bob.signedRecords().some((r) => r.value.type === 'message')).toBe(false)
  })

  it('orders messages by when they were written, whatever order they arrive in', async () => {
    const w = world()
    const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(w.node)
    alice.sendText('first')
    w.advance(1000)
    bob.sendText('second')
    await link(bob, carol, 'bc')
    await link(alice, carol, 'ac')
    expect(carol.messages.map((m) => m.text)).toEqual(['first', 'second'])
  })
})

describe('panic wipe (after bitchat)', () => {
  it('drops every link first, then every record, report, peer and message', async () => {
    const w = world()
    const [alice, bob] = ['alice', 'bob'].map(w.node)
    await link(alice, bob, 'ab')
    bob.checkIn('safe')
    bob.sendText('hello')
    alice.sendText('hi')
    expect(alice.rollCall().length + alice.messages.length).toBeGreaterThan(0)
    alice.wipe()
    expect(alice.links()).toHaveLength(0)
    expect(alice.messages).toHaveLength(0)
    expect(alice.rollCall()).toHaveLength(0)
    expect(alice.signedRecords()).toHaveLength(0)
    expect(alice.signedEntries()).toHaveLength(0)
    expect(alice.activePeers()).toHaveLength(0)
    // Nothing leaves after the wipe.
    const before = bob.stats.received
    alice.sendText('should not leave')
    expect(bob.stats.received).toBe(before)
  })
})

describe('relativeVector (after bitchat Crew Radar, planar)', () => {
  it('gives distance and an 8-point direction on the venue grid', () => {
    // Grid: x east, y south. A point 10 m "up" the plan is north when the grid is north-up.
    expect(relativeVector([0, 0], [0, -10])).toMatchObject({ meters: 10, cardinal: 'N' })
    expect(relativeVector([0, 0], [10, 0]).cardinal).toBe('E')
    expect(relativeVector([0, 0], [7, 7]).cardinal).toBe('SE')
    // The same point with the building rotated 90° clockwise from north.
    expect(relativeVector([0, 0], [0, -10], 90).cardinal).toBe('E')
    expect(relativeVector([3, 4], [3, 4]).meters).toBe(0)
  })
})
