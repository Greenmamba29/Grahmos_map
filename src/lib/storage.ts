import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { Venue } from '../indoor/types'
import type { SignedRecord } from '../mesh/crew'
import type { SignedEntry } from '../mesh/protocol'

/** Everything the mesh replicates: map reports and crew records share one keyed store. */
export type StoredEntry = SignedEntry | SignedRecord

interface GrahmosDb extends DBSchema {
  venues: { key: string; value: Venue }
  annotations: { key: string; value: StoredEntry }
  settings: { key: string; value: unknown }
}

let dbPromise: Promise<IDBPDatabase<GrahmosDb>> | null = null

function db() {
  if (typeof indexedDB === 'undefined') return null
  dbPromise ??= openDB<GrahmosDb>('grahmos-indoor', 1, {
    upgrade(database) {
      database.createObjectStore('venues', { keyPath: 'id' })
      database.createObjectStore('annotations', { keyPath: 'key' })
      database.createObjectStore('settings')
    },
  })
  return dbPromise
}

async function safe<T>(fallback: T, run: (database: IDBPDatabase<GrahmosDb>) => Promise<T>): Promise<T> {
  const pending = db()
  if (!pending) return fallback
  try {
    return await run(await pending)
  } catch (error) {
    console.warn('[grahmos] storage unavailable', error)
    return fallback
  }
}

export const storage = {
  listVenues: () => safe<Venue[]>([], (d) => d.getAll('venues')),
  saveVenue: (venue: Venue) => safe(undefined, async (d) => void (await d.put('venues', venue))),
  deleteVenue: (id: string) => safe(undefined, (d) => d.delete('venues', id)),
  loadAnnotations: () => safe<StoredEntry[]>([], (d) => d.getAll('annotations')),
  /** Replaces the stored set in one transaction, so expired and wiped entries don't linger on disk. */
  saveAnnotations: (entries: StoredEntry[]) =>
    safe(undefined, async (d) => {
      const tx = d.transaction('annotations', 'readwrite')
      await Promise.all([tx.store.clear(), ...entries.map((e) => tx.store.put(e)), tx.done])
    }),
  /** Panic wipe: deletes the whole database (reports, crew records, saved maps, settings). */
  wipe: async () => {
    const pending = dbPromise
    dbPromise = null
    try {
      ;(await pending)?.close()
    } catch {
      // never opened, or already broken: deleting is still right
    }
    if (typeof indexedDB === 'undefined') return true
    return new Promise<boolean>((resolve) => {
      const request = indexedDB.deleteDatabase('grahmos-indoor')
      request.onsuccess = () => resolve(true)
      request.onerror = () => resolve(false)
      request.onblocked = () => resolve(false)
    })
  },
  getSetting: <T>(key: string) => safe<T | undefined>(undefined, async (d) => (await d.get('settings', key)) as T | undefined),
  setSetting: (key: string, value: unknown) => safe(undefined, async (d) => void (await d.put('settings', value, key))),
  /** Asks the browser not to evict offline data under storage pressure. */
  persist: async () => {
    try {
      return (await navigator.storage?.persist?.()) ?? false
    } catch {
      return false
    }
  },
  estimate: async () => {
    try {
      return (await navigator.storage?.estimate?.()) ?? null
    } catch {
      return null
    }
  },
}

/** Removes every key with the given prefix from a Web Storage area; returns how many were removed. */
export function clearKeys(store: Pick<Storage, 'length' | 'key' | 'removeItem'> | undefined, prefix = 'grahmos.') {
  if (!store) return 0
  const doomed: string[] = []
  try {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key?.startsWith(prefix)) doomed.push(key)
    }
    for (const key of doomed) store.removeItem(key)
  } catch {
    return 0
  }
  return doomed.length
}
