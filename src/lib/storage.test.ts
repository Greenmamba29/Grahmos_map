import { describe, expect, it } from 'vitest'
import { clearKeys } from './storage'

/** Minimal Web Storage stand-in: the function only needs length, key() and removeItem(). */
function fakeStore(initial: Record<string, string>) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    get length() {
      return data.size
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => void data.delete(k),
  }
}

describe('panic wipe: local keys', () => {
  it("removes every GrahmOS key (identity, callsign, trust list) and leaves other apps' data alone", () => {
    const store = fakeStore({ 'grahmos.identity': 'aa', 'grahmos.callsign': 'Avery', 'grahmos.trusted': '[]', 'other.app': 'keep' })
    expect(clearKeys(store)).toBe(3)
    expect([...store.data.keys()]).toEqual(['other.app'])
    expect(clearKeys(undefined)).toBe(0)
  })

  it('reports nothing removed when storage throws (private mode), without raising', () => {
    const broken = { length: 1, key: () => { throw new Error('denied') }, removeItem: () => {} }
    expect(clearKeys(broken)).toBe(0)
  })
})
