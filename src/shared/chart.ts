import type { Cell } from './types.ts'

export type Sum = 'none' | 'sum' | 'avg' | 'count'
export interface Dot {
  x: string
  y: number
}
/** One value for each row, or for each different X. Rows without a number are left out. */
export function dots(rows: Cell[][], x: number, y: number, how: Sum): Dot[] {
  // Beyond this the scale itself would overflow.
  const ok = (v: number) => Math.abs(v) <= 1e300
  const label = (v: Cell) => (v === null ? 'NULL' : String(v)),
    num = (v: Cell) => (v === null || v === '' || typeof v === 'boolean' ? NaN : Number(v))
  if (how === 'none')
    return rows.flatMap((r) => {
      const v = num(r[y]!)
      return ok(v) ? [{ x: label(r[x]!), y: v }] : []
    })
  const by = new Map<string, { n: number; s: number }>()
  for (const r of rows) {
    const v = how === 'count' ? 0 : num(r[y]!)
    if (!ok(v)) continue
    const k = label(r[x]!),
      e = by.get(k) ?? { n: 0, s: 0 }
    e.n++
    e.s += v
    by.set(k, e)
  }
  return [...by].map(([k, e]) => ({ x: k, y: how === 'count' ? e.n : how === 'avg' ? e.s / e.n : e.s }))
}
/** Round steps from below the smallest value to above the largest. Bars start at zero. */
export function ticks(min: number, max: number, zero: boolean, n = 5): number[] {
  if (zero) {
    min = Math.min(0, min)
    max = Math.max(0, max)
  }
  if (min === max) {
    max += Math.abs(max) || 1
    if (!zero) min -= Math.abs(min) || 1
  }
  // Closer together than a number that size can tell apart: 10000000000000000 and 10000000000000004.
  const least = Math.max(Math.max(Math.abs(min), Math.abs(max)) * 1e-10, 1e-300)
  if (max - min < least) {
    max += least
    if (!zero) min -= least
  }
  const raw = (max - min) / n,
    p = 10 ** Math.floor(Math.log10(raw)),
    step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((s) => s >= raw * 0.999) ?? raw,
    from = Math.floor(min / step + 1e-9),
    out: number[] = []
  for (let k = 0; k <= n * 3; k++) {
    const v = Number(((from + k) * step).toPrecision(15))
    out.push(v)
    if (k && v >= max - step * 1e-9) break
  }
  return out
}
