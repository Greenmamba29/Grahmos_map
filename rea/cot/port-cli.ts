// Parity port CLI for the pytak cot_event seam: JSON fixture on stdin -> {"out": xml | {"error": name}}.
// --mutant rounds coordinates instead of truncating them (the negative control).
import { CotCompatError, cotEventCompat } from '../../src/interop/cot.ts'

const mutant = process.argv.includes('--mutant')
let raw = ''
process.stdin.on('data', (c) => (raw += c))
process.stdin.on('end', () => {
  const fx = JSON.parse(raw)
  let out: unknown
  try {
    const input = { ...fx }
    if (mutant) for (const k of ['lat', 'lon']) if (typeof input[k] === 'number') input[k] = Math.round(input[k] * 1e4) / 1e4
    out = cotEventCompat(input)
  } catch (e) {
    if (!(e instanceof CotCompatError)) throw e
    out = { error: e.message }
  }
  process.stdout.write(JSON.stringify({ out }))
})
