import { describe, expect, it } from 'vitest'
import { clearKeys } from './storage'

describe('panic wipe: local keys', () => {
  it('removes the identity key, callsign and trust list, and leaves other sites data alone', () => {
    localStorage.setItem('grahmos.secretKey', 'aa')
    localStorage.setItem('grahmos.callsign', 'Avery')
    localStorage.setItem('grahmos.trusted', '[]')
    localStorage.setItem('other.app', 'keep')
    expect(clearKeys(localStorage)).toBe(3)
    expect(localStorage.getItem('grahmos.secretKey')).toBeNull()
    expect(localStorage.getItem('other.app')).toBe('keep')
    expect(clearKeys(undefined)).toBe(0)
    localStorage.clear()
  })
})
