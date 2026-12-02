import { useState } from 'react'
import { Bluetooth, CheckCircle2, MessageSquare, MonitorSmartphone, Send, Share2, ShieldCheck, Trash2, Users, X } from 'lucide-react'
import type { Level, Point } from '../indoor/types'
import { CHECKIN_STATUSES, relativeVector, type RollCallEntry } from '../mesh/crew'
import type { MeshNode } from '../mesh/node'
import type { AnnotationType } from '../mesh/protocol'
import { annotationStyle, statusStyle } from './mapStyles'

interface MeshSheetProps {
  node: MeshNode
  levels: Level[]
  bluetoothSupported: boolean
  error: string | null
  onConnectBluetooth: () => void
  onRename: (name: string) => void
  onReport: (type: AnnotationType) => void
  onShareVenue: () => void
  onFocus: (levelId: string, position: [number, number]) => void
  onClose: () => void
  /** Where this device is, attached to check-ins and used for "42 m NE" in the roll call. */
  myPosition?: { levelId: string; position: Point } | null
  /** Clockwise rotation of the venue grid from north-up, degrees. */
  gridBearing?: number
  battery?: number
  /** Erases everything on this device (two-step confirm lives here). */
  onPanicWipe: () => void
}

function ago(at: number) {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  return `${Math.round(s / 3600)}h ago`
}

export function MeshSheet(props: MeshSheetProps) {
  const { node, levels } = props
  const [name, setName] = useState(node.name)
  const [text, setText] = useState('')
  const [armed, setArmed] = useState(false)
  const [note, setNote] = useState('')
  const peers = node.activePeers()
  const roll = node.rollCall()
  const mine = node.myCheckIn()
  const tally = (['sos', 'need-help', 'no-word', 'moving', 'at-meetup', 'safe'] as const)
    .map((s) => [s, roll.filter((p) => (p.status ?? 'no-word') === s).length] as const)
    .filter(([, n]) => n > 0)
  const levelName = (id?: string) => levels.find((l) => l.id === id)?.name ?? '—'
  const whereIs = (p: RollCallEntry) => {
    if (!p.levelId) return 'Location not shared'
    const me = props.myPosition
    if (me && p.position && me.levelId === p.levelId) {
      const v = relativeVector(me.position, p.position, props.gridBearing)
      return v.meters < 3 ? 'Next to you' : `${Math.round(v.meters)} m ${v.cardinal}`
    }
    return levelName(p.levelId)
  }
  const annotations = node.activeAnnotations().sort((a, b) => b.createdAt - a.createdAt)
  const links = node.links()

  return (
    <section className="sheet tall" aria-label="Mesh network">
      <div className="sheet-handle" aria-hidden="true" />
      <header className="sheet-header">
        <div>
          <h2>Offline mesh</h2>
          <p className="muted">
            {peers.length} peer{peers.length === 1 ? '' : 's'} · {node.stats.received} received · {node.stats.relayed} relayed
            {node.stats.forged > 0 && ` · ${node.stats.forged} forged blocked`}
          </p>
        </div>
        <button type="button" className="icon-button" aria-label="Close mesh panel" onClick={props.onClose}>
          <X size={20} />
        </button>
      </header>

      <div className="report-grid" aria-label="Report to everyone nearby">
        {(['sos', 'closure', 'hazard', 'note'] as AnnotationType[]).map((type) => {
          const { icon: Icon, color, label } = annotationStyle[type]
          return (
            <button key={type} type="button" onClick={() => props.onReport(type)} style={{ '--accent': color } as React.CSSProperties}>
              <Icon size={20} />
              {label}
            </button>
          )
        })}
      </div>

      <h3>
        <Users size={15} /> Roll call
      </h3>
      <div className="status-grid" role="group" aria-label="Your status">
        {CHECKIN_STATUSES.map((status) => (
          <button
            key={status}
            type="button"
            aria-pressed={mine?.status === status}
            style={{ '--accent': statusStyle[status].color } as React.CSSProperties}
            onClick={() => {
              node.checkIn(status, { ...props.myPosition, battery: props.battery, note: note.trim() })
              setNote('')
            }}
          >
            {statusStyle[status].label}
          </button>
        ))}
      </div>
      <input
        className="status-note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        maxLength={200}
        placeholder="Optional note, then tap a status"
        aria-label="Status note"
      />
      <p className="hint">
        {mine
          ? `You checked in "${statusStyle[mine.status].label}" ${ago(mine.createdAt)}. It keeps travelling device to device for 12 hours.`
          : 'Tell everyone how you are. Your status travels device to device and reaches people who arrive later.'}
      </p>
      {tally.length > 0 && (
        <p className="tally" aria-label="Roll call summary">
          {tally.map(([s, n]) => (
            <span key={s} className="status-chip" style={{ background: statusStyle[s].color }}>
              {n} {statusStyle[s].label.toLowerCase()}
            </span>
          ))}
        </p>
      )}
      {roll.length === 0 && <p className="hint">Nobody else yet. Open the app in another tab, or connect a relay node, to see people.</p>}
      <ul className="peer-list" aria-label="People">
        {roll.map((p) => {
          const style = statusStyle[p.status ?? 'no-word']
          return (
            <li key={p.peerId}>
              <button
                type="button"
                className="peer-main roll-main"
                disabled={!p.levelId || !p.position}
                onClick={() => p.levelId && p.position && props.onFocus(p.levelId, p.position)}
              >
                <strong>
                  <span className="status-chip" style={{ background: style.color }}>{style.label}</span> {p.name}
                  {p.trusted && <span className="trusted-badge">Trusted</span>}
                </strong>
                <small>
                  {whereIs(p)} · {ago(p.at)}
                  {p.stale && ' · may be out of date'}
                  {!p.here && ' · out of range'}
                  {p.battery !== undefined && ` · battery ${Math.round(p.battery)}%`}
                  {` · key ${p.peerId.slice(0, 6)}`}
                </small>
                {p.note && <small className="roll-note">“{p.note}”</small>}
              </button>
              <button
                type="button"
                className="secondary-action compact"
                aria-pressed={p.trusted}
                aria-label={`${p.trusted ? 'Untrust' : 'Trust'} ${p.name}`}
                onClick={() => node.setTrusted(p.peerId, !p.trusted)}
              >
                {p.trusted ? 'Untrust' : 'Trust'}
              </button>
            </li>
          )
        })}
      </ul>

      <h3>Links</h3>
      <ul className="link-list">
        {links.map((link) => (
          <li key={link.id}>
            {link.id.startsWith('ble') ? <Bluetooth size={17} /> : <MonitorSmartphone size={17} />}
            <span>{link.label}</span>
            <span className={`status ${link.status}`}>{link.detail ?? link.status}</span>
          </li>
        ))}
      </ul>
      <div className="action-row">
        <button type="button" className="secondary-action" onClick={props.onConnectBluetooth} disabled={!props.bluetoothSupported}>
          <Bluetooth size={17} /> Connect relay node
        </button>
        <button type="button" className="secondary-action" onClick={props.onShareVenue}>
          <Share2 size={17} /> Share map
        </button>
      </div>
      {!props.bluetoothSupported && (
        <p className="hint">Web Bluetooth isn't available in this browser. Use Chrome or Edge on Android or desktop, or the native shell.</p>
      )}
      {props.error && <p className="problem">{props.error}</p>}

      <h3>Shared reports</h3>
      {annotations.length === 0 && <p className="hint">No active reports. Anything you report reaches every device in range, even hop by hop.</p>}
      <ul className="annotation-list">
        {annotations.map((a) => {
          const { icon: Icon, color, label } = annotationStyle[a.type]
          return (
            <li key={a.id}>
              <button type="button" className="annotation-main" onClick={() => props.onFocus(a.levelId, a.position)}>
                <span className="badge" style={{ background: color }}>
                  <Icon size={14} color="#fff" />
                </span>
                <span>
                  <strong>{label}: {a.text || 'No details'}</strong>
                  <small>
                    {levelName(a.levelId)} · {a.authorName} · {ago(a.createdAt)}
                  </small>
                  <small className="provenance">
                    <ShieldCheck size={12} aria-hidden="true" /> Signed by {a.author === node.peerId ? 'you' : a.authorName} ({a.author.slice(0, 6)})
                    {node.trusted.has(a.author) && <span className="trusted-badge">Trusted</span>}
                  </small>
                </span>
              </button>
              <button type="button" className="icon-button" aria-label={`Mark ${label} resolved`} onClick={() => node.resolveAnnotation(a.id)}>
                <CheckCircle2 size={18} />
              </button>
            </li>
          )
        })}
      </ul>

      <h3>
        <MessageSquare size={15} /> Venue messages
      </h3>
      <p className="hint">Kept for 24 hours and handed on to people who were out of range when you sent them.</p>
      <ul className="message-list">
        {node.messages.slice(-8).map((m) => {
          const holders = m.from === node.peerId ? node.heldBy(m.id) : []
          return (
            <li key={m.id}>
              <strong>{m.from === node.peerId ? 'You' : m.fromName}</strong> {m.text}
              <small>
                {' '}· {ago(m.at)}
                {m.from === node.peerId && (holders.length ? ` · reached ${holders.length} device${holders.length === 1 ? '' : 's'}` : ' · waiting for a device in range')}
              </small>
            </li>
          )
        })}
      </ul>
      <form
        className="message-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (!text.trim()) return
          node.sendText(text.trim())
          setText('')
        }}
      >
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Message everyone in this venue" aria-label="Venue message" maxLength={500} />
        <button type="submit" className="icon-button" aria-label="Send message">
          <Send size={18} />
        </button>
      </form>

      <form
        className="identity-form"
        onSubmit={(e) => {
          e.preventDefault()
          props.onRename(name)
        }}
      >
        <label>
          Your callsign (key {node.peerId})
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
        </label>
        <button type="submit" className="secondary-action">Save</button>
      </form>

      <h3>Erase this device</h3>
      <p className="hint">
        Removes your key, callsign, reports, messages and saved maps from this device and restarts it as a new one. Copies other
        devices already hold stay with them.
      </p>
      <div className="action-row">
        <button
          type="button"
          className="danger-action"
          onClick={() => {
            if (armed) props.onPanicWipe()
            else setArmed(true)
          }}
        >
          <Trash2 size={17} /> {armed ? 'Tap again to erase everything' : 'Erase everything'}
        </button>
        {armed && (
          <button type="button" className="secondary-action" onClick={() => setArmed(false)}>
            Cancel
          </button>
        )}
      </div>
    </section>
  )
}
