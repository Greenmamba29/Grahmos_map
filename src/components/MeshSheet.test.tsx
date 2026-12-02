import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { generateKey } from '../mesh/identity'
import { MeshNode } from '../mesh/node'
import { MemoryTransport } from '../mesh/transports/memory'
import { MeshSheet } from './MeshSheet'

function node(seed: number, name: string) {
  return new MeshNode({ key: generateKey(new Uint8Array(32).fill(seed)), name, venueId: 'v' })
}

async function pair() {
  const me = node(1, 'Avery')
  const other = node(2, 'Blake')
  const [l, r] = MemoryTransport.pair('l', 'r')
  me.addTransport(l)
  other.addTransport(r)
  await r.start()
  await l.start()
  return { me, other }
}

function sheet(me: MeshNode, over: Partial<Parameters<typeof MeshSheet>[0]> = {}) {
  const props = {
    node: me, levels: [{ id: 'L1', name: 'Ground Level', shortName: 'G', ordinal: 0, outline: [] }], bluetoothSupported: false, error: null,
    onConnectBluetooth: vi.fn(), onRename: vi.fn(), onReport: vi.fn(), onShareVenue: vi.fn(), onFocus: vi.fn(), onClose: vi.fn(), onPanicWipe: vi.fn(),
    myPosition: { levelId: 'L1', position: [0, 0] as [number, number] }, ...over,
  }
  return { props, ...render(<MeshSheet {...props} />) }
}

describe('MeshSheet', () => {
  it('shows the roll call with status, distance and direction, and lets me check in', async () => {
    const { me, other } = await pair()
    other.checkIn('need-help', { note: 'Twisted ankle', levelId: 'L1', position: [30, -40], battery: 41 })
    const { props, rerender } = sheet(me)

    const people = screen.getByRole('list', { name: 'People' })
    const row = within(people).getByRole('button', { name: /Need help Blake/ })
    expect(row).toHaveTextContent('Need help')
    expect(row).toHaveTextContent('50 m NE')
    expect(row).toHaveTextContent('battery 41%')
    expect(row).toHaveTextContent('Twisted ankle')
    expect(screen.getByLabelText('Roll call summary')).toHaveTextContent('1 need help')
    fireEvent.click(row)
    expect(props.onFocus).toHaveBeenCalledWith('L1', [30, -40])

    const safe = within(screen.getByRole('group', { name: 'Your status' })).getByRole('button', { name: 'Safe' })
    expect(safe).toHaveAttribute('aria-pressed', 'false')
    fireEvent.change(screen.getByLabelText('Status note'), { target: { value: 'At the east door' } })
    fireEvent.click(safe)
    rerender(<MeshSheet {...props} />)
    expect(within(screen.getByRole('group', { name: 'Your status' })).getByRole('button', { name: 'Safe' })).toHaveAttribute('aria-pressed', 'true')
    expect(other.rollCall().find((p) => p.name === 'Avery')).toMatchObject({ status: 'safe', levelId: 'L1', note: 'At the east door' })
  })

  it('shows how many devices hold a message I sent', async () => {
    const { me, other } = await pair()
    const { props, rerender } = sheet(me)
    fireEvent.change(screen.getByLabelText('Venue message'), { target: { value: 'Meet at the east lobby' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    rerender(<MeshSheet {...props} />)
    expect(screen.getByText(/waiting for a device in range/)).toBeInTheDocument()
    other.sync()
    rerender(<MeshSheet {...props} />)
    expect(screen.getByText(/reached 1 device/)).toBeInTheDocument()
  })

  it('erases only after a second, deliberate tap', async () => {
    const { me } = await pair()
    const { props } = sheet(me)
    fireEvent.click(screen.getByRole('button', { name: 'Erase everything' }))
    expect(props.onPanicWipe).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Erase everything' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tap again to erase everything' }))
    expect(props.onPanicWipe).toHaveBeenCalledTimes(1)
  })
})
