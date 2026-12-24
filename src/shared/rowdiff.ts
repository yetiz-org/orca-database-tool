import type { Cell } from './types.ts'

export interface RowPair {
  status: 'only-a' | 'only-b' | 'changed'
  a?: Cell[]
  b?: Cell[]
  /** Columns that differ. */ at?: number[]
}
/** Columns that belong together: by name, and where a join gives a name twice, the first with the first and the second with the second. */
export function pairColumns(a: string[], b: string[]): { pairs: [number, number][]; alone: string[] } {
  const free = new Map<string, number[]>(),
    pairs: [number, number][] = [],
    alone: string[] = []
  b.forEach((n, j) => {
    const k = n.toLowerCase(),
      l = free.get(k)
    if (l) l.push(j)
    else free.set(k, [j])
  })
  a.forEach((n, i) => {
    const j = free.get(n.toLowerCase())?.shift()
    if (j === undefined) alone.push(n)
    else pairs.push([i, j])
  })
  for (const j of [...free.values()].flat().sort((x, y) => x - y)) alone.push(b[j]!)
  return { pairs, alone }
}
/** Two results side by side. With key columns, rows with the same key are compared; without, a row is there or it is not. A row that comes twice counts twice. */
export function diffRows(a: Cell[][], b: Cell[][], key: number[]): RowPair[] {
  const id = (r: Cell[]) => JSON.stringify((key.length ? key.map((i) => r[i] ?? null) : r).map((v) => (v === null ? null : String(v)))),
    left = new Map<string, Cell[][]>(),
    out: RowPair[] = []
  for (const r of a) {
    const k = id(r),
      l = left.get(k)
    if (l) l.push(r)
    else left.set(k, [r])
  }
  for (const r of b) {
    const l = left.get(id(r)),
      m = l?.shift()
    if (!m) {
      out.push({ status: 'only-b', b: r })
      continue
    }
    const at = r.map((v, i) => i).filter((i) => (m[i] === null) !== (r[i] === null) || String(m[i]) !== String(r[i]))
    if (at.length) out.push({ status: 'changed', a: m, b: r, at })
  }
  for (const l of left.values()) for (const r of l) out.push({ status: 'only-a', a: r })
  return out
}
